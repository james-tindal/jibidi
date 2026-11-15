import { test } from 'node:test'
import assert from 'node:assert/strict'
import { publish as release, releaseOptions, selectStage, targetVersion, usage } from './publish.ts'

const publish = (command: string, dependencies: Parameters<typeof release>[1]) =>
  release(command.split(' '), dependencies)
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)

function fixture(overrides: Record<string, string | Error> = {}, accepted = true) {
  const calls: string[] = []
  const prompts: string[] = []
  const reports: string[] = []
  const approved: string[] = []
  const answers: Record<string, string | Error> = {
    'git branch --show-current': 'main',
    'git status --porcelain': '',
    'gh auth status': '',
    'gh release create v1.0.1 --verify-tag --title v1.0.1 --generate-notes --latest': 'https://example.test/releases/v1.0.1',
    'npm whoami': 'publisher',
    'npm view example-package versions --json': '["0.0.0-stage"]',
    'npm --version': '11.20.0',
    'git fetch origin main --tags': '',
    'git ls-tree origin/main -- .github/workflows/publish.yml': '100644 blob workflow .github/workflows/publish.yml',
    'git rev-list --left-right --count origin/main...HEAD': '0 0',
    'npm version 1.0.1 --no-git-tag-version': 'v1.0.1',
    'git add --update': '',
    'git commit --allow-empty -m release 1.0.1': '',
    'git tag -a v1.0.1 -m v1.0.1': '',
    'git rev-parse HEAD': 'release-sha',
    'git push --atomic origin HEAD:refs/heads/main refs/tags/v1.0.1': '',
    'gh run list --workflow publish.yml --branch v1.0.1 --commit release-sha --event push --limit 1 --json databaseId': '[{"databaseId":42}]',
    'gh run view 42 --json status,conclusion,url,jobs': JSON.stringify({ status: 'completed', conclusion: 'success', url: 'https://example.test/run/42', jobs: [] }),
    'npm stage list example-package --json': JSON.stringify([
      { id: 'other-stage', packageName: 'example-package', version: '1.0.0', status: 'staged' },
      { id: 'release-stage', packageName: 'example-package', version: '1.0.1', status: 'staged' },
    ]),
    ...overrides,
  }
  let version = '1.0.0'
  const dependencies = {
    async run(file: string, args: string[]) {
      const command = [file, ...args].join(' ')
      calls.push(command)
      const answer = answers[command]
      if (answer === undefined) throw new Error(`Unexpected command: ${command}`)
      if (answer instanceof Error) throw answer
      if (file === 'npm' && args[0] === 'version') version = args[1]
      return answer
    },
    async confirm(message: string) { prompts.push(message); return accepted },
    report(message: string) { reports.push(message) },
    sleep: async () => {},
    approve(id: string) { calls.push(`approve ${id}`); approved.push(id) },
    async installWorkflow() { calls.push('install workflow') },
    package: async () => ({ name: 'example-package', version }),
  }
  return { calls, prompts, reports, approved, dependencies, answers }
}

test('bumps, pushes atomically, follows the exact workflow, then approves only the matching stage', async () => {
  const f = fixture()
  let polls = 0
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'gh' && args[1] === 'view' && args.includes('--json') && polls++ === 0) {
      return JSON.stringify({ status: 'in_progress', jobs: [{ name: 'stage', steps: [{ name: 'Upload', status: 'in_progress' }] }] })
    }
    return run(file, args)
  }
  await publish('patch', f.dependencies)
  assert.deepEqual(f.approved, ['release-stage'])
  assert.equal(f.reports.includes('stage: Upload'), true)
  assert.equal(f.calls.includes('git push --atomic origin HEAD:refs/heads/main refs/tags/v1.0.1'), true)
  assert.equal(f.calls.indexOf('npm stage list example-package --json') > f.calls.indexOf('gh run view 42 --json status,conclusion,url,jobs'), true)
})

test('creates the GitHub release only after npm approval succeeds', async () => {
  const f = fixture()
  await publish('patch', f.dependencies)
  const create = f.calls.findIndex(call => call.startsWith('gh release create'))
  assert.equal(create > f.calls.indexOf('approve release-stage'), true)
  assert.equal(f.reports.includes('GitHub release: https://example.test/releases/v1.0.1'), true)
  const rejected = fixture()
  rejected.dependencies.approve = () => { throw new Error('2FA failed') }
  await assert.rejects(publish('patch', rejected.dependencies), /2FA failed/)
  assert.equal(rejected.calls.some(call => call.startsWith('gh release')), false)
})

test('GitHub release failure reports npm success and a release-only retry command', async () => {
  const f = fixture({
    'gh release create v1.0.1 --verify-tag --title v1.0.1 --generate-notes --latest': new Error('GitHub unavailable'),
  })
  await assert.rejects(publish('patch', f.dependencies), error => {
    assert.match(String(error), /is published on npm/)
    assert.match(String(error), /GitHub unavailable/)
    assert.match(String(error), /Retry only the GitHub release:\ngh release create v1.0.1/)
    return true
  })
  assert.deepEqual(f.approved, ['release-stage'])
  assert.equal(f.calls.filter(call => call.startsWith('npm version')).length, 1)
})

test('a stable release under a custom npm tag does not become the latest GitHub release', async () => {
  const f = fixture({
    'npm pkg set publishConfig.tag=next': '',
    'gh release create v1.0.1 --verify-tag --title v1.0.1 --generate-notes --latest=false': 'release-url',
  })
  await publish('patch --tag next', f.dependencies)
  assert.equal(f.calls.includes('gh release create v1.0.1 --verify-tag --title v1.0.1 --generate-notes --latest=false'), true)
})

test('requires confirmation of the resolved version before mutation', async () => {
  const f = fixture({}, false)
  await assert.rejects(publish('major', f.dependencies), /cancelled/)
  assert.deepEqual(f.prompts, ['Publish version 2.0.0?'])
  assert.equal(f.calls.some(call => call.startsWith('npm version') || call.startsWith('git push')), false)
})

test('rejects an already published version before confirmation or mutation', async () => {
  for (const versions of ['["1.0.1"]', '"1.0.1"']) {
    const f = fixture({ 'npm view example-package versions --json': versions })
    await assert.rejects(publish('patch', f.dependencies), /already published on npm/)
    assert.deepEqual(f.prompts, [])
    assert.equal(f.calls.some(call => call.startsWith('npm version') || call.startsWith('git push')), false)
  }
})

test('allows first publication only for npm E404, not authentication or network errors', async () => {
  const missing = Object.assign(new Error('package not found'), { stdout: '{"error":{"code":"E404"}}' })
  const first = fixture({ 'npm view example-package versions --json': missing })
  await publish('patch', first.dependencies)
  assert.deepEqual(first.approved, ['release-stage'])
  for (const error of [
    Object.assign(new Error('unauthorized'), { stdout: '{"error":{"code":"E401"}}' }),
    Object.assign(new Error('network failure'), { stdout: '' }),
    new Error('connection refused'),
  ]) {
    const f = fixture({ 'npm view example-package versions --json': error })
    await assert.rejects(publish('patch', f.dependencies), failure => failure === error)
    assert.deepEqual(f.prompts, [])
  }
})

test('rejects an unexpected registry response instead of assuming the version is available', async () => {
  const f = fixture({ 'npm view example-package versions --json': '{"unexpected":true}' })
  await assert.rejects(publish('patch', f.dependencies), /Unexpected npm versions response/)
  assert.deepEqual(f.prompts, [])
})

test('an explicit version skips release confirmation but keeps branch warnings', async () => {
  const f = fixture({}, false)
  await publish('1.0.1', f.dependencies)
  assert.deepEqual(f.prompts, [])
  assert.deepEqual(f.approved, ['release-stage'])
  const branch = fixture({ 'git branch --show-current': 'feature' }, false)
  await assert.rejects(publish('1.0.1', branch.dependencies), /cancelled/)
  assert.match(branch.prompts[0], /feature, not main/)
})

test('parses --tag and rejects missing names, duplicate flags, and extra arguments', () => {
  assert.deepEqual(releaseOptions(['current', '--tag', 'beta']), { versionArgs: ['current'], distTag: 'beta' })
  for (const args of [[], ['current', '--tag'], ['current', '--tag', ''], ['current', '--tag', '--tag'], ['patch', '--tag', 'beta', 'extra']]) {
    assert.throws(() => releaseOptions(args), /Usage/)
  }
})

test('rejects prereleases without --tag before any commands', async () => {
  const f = fixture()
  await assert.rejects(publish('1.1.0-beta', f.dependencies), /requires --tag/)
  assert.deepEqual(f.calls, [])
})

test('resolves exact versions and rejects invalid arguments with usage', () => {
  assert.equal(targetVersion(['1.0.0'], '1.0.0-pre-provenance'), '1.0.0')
  assert.equal(targetVersion(['1.2.3-rc.1+build.2'], '0.0.0'), '1.2.3-rc.1+build.2')
  assert.equal(targetVersion(['current'], '1.2.3'), '1.2.3')
  assert.equal(targetVersion(['current'], '1.0.0-pre-provenance'), '1.0.0-pre-provenance')
  for (const args of [[], ['exact', '1.0.0'], ['patch', 'extra'], ['1.0'], ['01.0.0'], ['1.0.0-01'], ['unknown']]) {
    assert.throws(() => targetVersion(args, '1.0.0'), error => error instanceof Error && error.message.includes(usage))
  }
})

test('rejects ambiguous, missing, malformed, or non-staged entries', () => {
  const stage = { id: 'right-id', packageName: 'example-package', version: '1.0.1', status: 'staged' }
  assert.equal(selectStage([{ ...stage, packageName: 'other' }, stage], 'example-package', '1.0.1'), 'right-id')
  for (const input of [{}, [], [stage, stage], [{ ...stage, id: null }], [{ ...stage, status: 'validating' }]]) {
    assert.throws(() => selectStage(input, 'example-package', '1.0.1'))
  }
})

test('does not approve when the successful workflow has no matching stage', async () => {
  const f = fixture({ 'npm stage list example-package --json': '[]' })
  await assert.rejects(publish('patch', f.dependencies), /found 0/)
  assert.deepEqual(f.approved, [])
})

test('rejects dirty worktrees before authentication or mutation', async () => {
  const f = fixture({ 'git status --porcelain': ' M package.json' })
  await assert.rejects(publish('patch', f.dependencies), /Uncommitted changes/)
  assert.deepEqual(f.calls, ['git branch --show-current', 'git status --porcelain'])
})

test('rejects detached HEAD', async () => {
  const f = fixture({ 'git branch --show-current': '' })
  await assert.rejects(publish('patch', f.dependencies), /Detached HEAD/)
})

test('rejects missing upstream commits without bumping', async () => {
  const f = fixture({ 'git rev-list --left-right --count origin/main...HEAD': '2 3' })
  await assert.rejects(publish('patch', f.dependencies), /missing 2 commits/)
  assert.equal(f.calls.some(call => call.startsWith('npm version')), false)
})

test('asks before releasing another branch or including unpushed commits', async () => {
  const f = fixture({ 'git branch --show-current': 'feature', 'git rev-list --left-right --count origin/main...HEAD': '0 2' }, false)
  await assert.rejects(publish('patch', f.dependencies), /cancelled/)
  assert.match(f.prompts[0], /feature, not main/)
  assert.equal(f.calls.some(call => call.startsWith('npm version')), false)
  const ahead = fixture({ 'git rev-list --left-right --count origin/main...HEAD': '0 2' }, false)
  await assert.rejects(publish('patch', ahead.dependencies), /cancelled/)
  assert.match(ahead.prompts[0], /2 commits/)
})

test('rejects unsupported npm before changing the release', async () => {
  const f = fixture({ 'npm --version': '11.14.0' })
  await assert.rejects(publish('patch', f.dependencies), /11.15.0/)
  assert.equal(f.calls.some(call => call.startsWith('npm version')), false)
})

test('does not approve after workflow failure and includes diagnostics', async () => {
  const f = fixture({
    'gh run view 42 --json status,conclusion,url,jobs': JSON.stringify({ status: 'completed', conclusion: 'failure', url: 'run-url', jobs: [] }),
    'gh run view 42 --log-failed': 'staging rejected',
  })
  await assert.rejects(publish('patch', f.dependencies), /staging rejected/)
  assert.deepEqual(f.approved, [])
})

test('times out workflow discovery without approving or pushing again', async () => {
  const f = fixture({ 'gh run list --workflow publish.yml --branch v1.0.1 --commit release-sha --event push --limit 1 --json databaseId': '[]' })
  await assert.rejects(publish('patch', f.dependencies), /already pushed/)
  assert.deepEqual(f.approved, [])
  assert.equal(f.calls.filter(call => call.startsWith('git push')).length, 1)
})

test('stops immediately when push fails', async () => {
  const f = fixture({ 'git push --atomic origin HEAD:refs/heads/main refs/tags/v1.0.1': new Error('push rejected') })
  await assert.rejects(publish('patch', f.dependencies), /push rejected/)
  assert.equal(f.calls.some(call => call.startsWith('gh run')), false)
})

async function localRelease(t: { after: (cleanup: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'publish-integration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const remote = join(root, 'remote.git')
  await mkdir(checkout)
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Release Test',
    GIT_AUTHOR_EMAIL: 'release@example.test',
    GIT_COMMITTER_NAME: 'Release Test',
    GIT_COMMITTER_EMAIL: 'release@example.test',
    npm_config_git_tag_version: 'true',
    npm_config_sign_git_tag: 'false',
    npm_config_commit_hooks: 'false',
  }
  const command = async (file: string, args: string[]) =>
    (await exec(file, args, { cwd: checkout, env })).stdout
  await command('git', ['init', '--bare', '--initial-branch=main', remote])
  await command('git', ['init', '--initial-branch=main'])
  await writeFile(join(checkout, 'package.json'), JSON.stringify({ name: 'example-package', version: '1.2.3' }) + '\n')
  await mkdir(join(checkout, '.github', 'workflows'), { recursive: true })
  await writeFile(join(checkout, '.github', 'workflows', 'publish.yml'), await readFile(new URL('./publish.yml', import.meta.url)))
  await command('git', ['add', 'package.json', '.github/workflows/publish.yml'])
  await command('git', ['commit', '-m', 'initial'])
  await command('git', ['remote', 'add', 'origin', remote])
  await command('git', ['push', '-u', 'origin', 'main'])
  const initial = (await command('git', ['rev-parse', 'HEAD'])).trim()
  const f = fixture()
  const fakeRun = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'git' || (file === 'npm' && ['version', 'pkg'].includes(args[0]))) return command(file, args)
    if (file === 'gh' && args[0] === 'release') {
      f.calls.push([file, ...args].join(' '))
      return 'https://example.test/release'
    }
    if (file === 'gh' && args[1] === 'list') {
      const sha = (await command('git', ['rev-parse', 'HEAD'])).trim()
      const pkg = await f.dependencies.package()
      assert.equal(args[args.indexOf('--commit') + 1], sha)
      assert.equal(args[args.indexOf('--branch') + 1], `v${pkg.version}`)
      return '[{"databaseId":42}]'
    }
    if (file === 'npm' && args[0] === 'stage') {
      const pkg = await f.dependencies.package()
      return JSON.stringify([{ id: 'local-release-stage', packageName: pkg.name, version: pkg.version, status: 'staged' }])
    }
    return fakeRun(file, args)
  }
  f.dependencies.package = async () => JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8'))
  f.dependencies.installWorkflow = async () => {
    await mkdir(join(checkout, '.github', 'workflows'), { recursive: true })
    await writeFile(join(checkout, '.github', 'workflows', 'publish.yml'), await readFile(new URL('./publish.yml', import.meta.url)))
  }
  return { ...f, root, checkout, remote, initial, command }
}

for (const [bump, expected] of [['major', '2.0.0'], ['minor', '1.3.0'], ['patch', '1.2.4'], ['1.0.0', '1.0.0'], ['1.2.3', '1.2.3'], ['current', '1.2.3'], ['1.3.0-beta --tag beta', '1.3.0-beta']]) {
  test(`real Git and npm version: ${bump} creates and pushes the matching release commit and tag`, async t => {
    const f = await localRelease(t)
    await publish(bump, f.dependencies)
    if (['current', 'major', 'minor', 'patch'].includes(bump)) {
      assert.equal(f.prompts.at(-1), `Publish version ${expected}?`)
    } else {
      assert.equal(f.prompts.some(prompt => prompt.startsWith('Publish version ')), false)
    }
    const head = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
    assert.equal((await f.dependencies.package()).version, expected)
    assert.equal((await f.command('git', ['log', '-1', '--format=%s'])).trim(), `release ${expected}`)
    assert.equal((await f.command('git', ['rev-parse', 'HEAD^'])).trim(), f.initial)
    assert.equal((await f.command('git', ['rev-parse', `v${expected}^{commit}`])).trim(), head)
    assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/heads/main'])).trim(), head)
    assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', `v${expected}^{commit}`])).trim(), head)
    assert.equal((await f.command('git', ['status', '--porcelain'])).trim(), '')
    const committed = JSON.parse(await f.command('git', ['--git-dir', f.remote, 'show', `v${expected}:package.json`]))
    assert.equal(committed.publishConfig?.tag, bump.includes('--tag') ? 'beta' : undefined)
    assert.deepEqual(f.approved, ['local-release-stage'])
    const releaseCall = f.calls.find(call => call.startsWith('gh release create'))
    assert.equal(releaseCall, `gh release create v${expected} --verify-tag --title v${expected} --generate-notes ${expected.includes('-') ? '--prerelease --latest=false' : '--latest'}`)
  })
}

test('real Git: installs a missing remote workflow in a separate commit in the release push', async t => {
  const f = await localRelease(t)
  await f.command('git', ['rm', '.github/workflows/publish.yml'])
  await f.command('git', ['commit', '-m', 'remove workflow for installation test'])
  await f.command('git', ['push', 'origin', 'main'])
  const before = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  await publish('patch', f.dependencies)
  assert.equal((await f.command('git', ['log', '-1', '--format=%s', 'HEAD^'])).trim(), 'add npm staging workflow')
  assert.equal((await f.command('git', ['rev-parse', 'HEAD^^'])).trim(), before)
  assert.equal((await f.command('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD^'])).trim(), '.github/workflows/publish.yml')
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'show', 'main:.github/workflows/publish.yml'])), await readFile(new URL('./publish.yml', import.meta.url), 'utf8'))
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), (await f.command('git', ['rev-parse', 'HEAD'])).trim())
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('does not reinstall a workflow already committed locally when absent remotely', async () => {
  const f = fixture({
    'git ls-tree origin/main -- .github/workflows/publish.yml': '',
    'git ls-tree HEAD -- .github/workflows/publish.yml': '100644 blob local-workflow .github/workflows/publish.yml',
  })
  await publish('patch', f.dependencies)
  assert.equal(f.calls.includes('install workflow'), false)
})

test('real npm: a stable release without --tag clears a previous tag in the release commit', async t => {
  const f = await localRelease(t)
  await f.command('npm', ['pkg', 'set', 'publishConfig.tag=beta', 'publishConfig.access=public'])
  await f.command('git', ['add', 'package.json'])
  await f.command('git', ['commit', '-m', 'configure beta tag'])
  await f.command('git', ['push', 'origin', 'main'])
  await publish('patch', f.dependencies)
  const committed = JSON.parse(await f.command('git', ['--git-dir', f.remote, 'show', 'v1.2.4:package.json']))
  assert.equal(committed.publishConfig.tag, undefined)
  assert.equal(committed.publishConfig.access, 'public')
  assert.equal((await f.command('git', ['status', '--porcelain'])).trim(), '')
})

test('real Git: rejecting the tag leaves both remote refs unchanged during an atomic push', async t => {
  const f = await localRelease(t)
  await writeFile(join(f.remote, 'hooks', 'update'), '#!/bin/sh\ncase "$1" in refs/tags/*) echo "tag rejected by test" >&2; exit 1;; esac\n', { mode: 0o755 })
  await assert.rejects(publish('patch', f.dependencies), /tag rejected by test/)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/heads/main'])).trim(), f.initial)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'tag', '--list'])).trim(), '')
  assert.equal((await f.dependencies.package()).version, '1.2.4')
  assert.equal((await f.command('git', ['rev-parse', 'v1.2.4^{commit}'])).trim(), (await f.command('git', ['rev-parse', 'HEAD'])).trim())
  assert.deepEqual(f.approved, [])
  assert.equal(f.calls.some(call => call.startsWith('gh run')), false)
})

test('packed npm bin runs through its installed symlink and uses the caller repository', async t => {
  const f = await localRelease(t)
  const source = fileURLToPath(new URL('.', import.meta.url))
  const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
  await exec('npm', ['pack', '--pack-destination', f.root], { cwd: source })
  const consumer = join(f.root, 'consumer')
  await exec('npm', ['install', '--prefix', consumer, '--ignore-scripts', '--offline', '--no-audit', '--no-fund', join(f.root, `${pkg.name}-${pkg.version}.tgz`)])
  const bin = join(consumer, 'node_modules', '.bin', 'jibidi')
  const help = await exec(bin, ['--help'], { cwd: consumer })
  assert.equal(help.stdout.trim(), usage)
  const nested = join(f.checkout, 'nested')
  await mkdir(nested)
  await writeFile(join(f.checkout, 'uncommitted.txt'), 'work in progress\n')
  await assert.rejects(exec(bin, ['publish', 'current'], { cwd: nested }), /Uncommitted changes/)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), f.initial)
})

test('real Git: dirty checkout is rejected without changing local or remote history', async t => {
  const f = await localRelease(t)
  await writeFile(join(f.checkout, 'uncommitted.txt'), 'work in progress\n')
  await assert.rejects(publish('patch', f.dependencies), /Uncommitted changes/)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), f.initial)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/heads/main'])).trim(), f.initial)
  assert.equal((await f.dependencies.package()).version, '1.2.3')
  assert.deepEqual(f.approved, [])
})
