import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { publish as release, releaseOptions, selectStage, targetVersion, usage } from './publish.ts'

const exec = promisify(execFile)

type Deps = Parameters<typeof release>[1]

const publish = (command: string, dependencies: Deps) =>
  release(command.split(' '), dependencies)

// Ref observation for every version these mock tests can touch. Each returns nothing on origin unless overridden.
function remoteAnswers(branch: string) {
  const answers: Record<string, string> = {}
  for (const version of ['1.0.0', '1.0.1', '2.0.0']) {
    answers[`git ls-remote origin refs/heads/${branch} refs/tags/v${version} refs/tags/v${version}^{}`] = ''
    answers[`git ls-remote origin refs/tags/v${version} refs/tags/v${version}^{}`] = ''
  }
  return answers
}

function fixture(overrides: Record<string, string | Error> = {}, accepted = true, branch = 'main') {
  const calls: string[] = []
  const prompts: string[] = []
  const reports: string[] = []
  const approved: string[] = []
  const answers: Record<string, string | Error> = {
    'git branch --show-current': branch,
    'git status --porcelain': '',
    'gh auth status': '',
    'gh release view v1.0.1 --json url': new Error('release not found'),
    'gh release create v1.0.1 --verify-tag --title v1.0.1 --generate-notes --latest': 'https://example.test/releases/v1.0.1',
    'npm whoami': 'publisher',
    'git remote get-url origin': 'git@github.com:owner/project.git',
    'git config --local --default  --get jibidi.bootstrap': '',
    'npm trust list example-package --json': JSON.stringify({ type: 'github', repository: 'owner/project', file: 'publish.yml', permissions: ['createStagedPackage'] }),
    'npm view example-package versions --json': '["0.0.0-stage"]',
    'npm --version': '11.20.0',
    'git fetch --no-tags origin main': '',
    'git rev-list --left-right --count origin/main...HEAD': '0 0',
    'git ls-tree origin/main -- .github/workflows/publish.yml': '100644 blob workflow .github/workflows/publish.yml',
    'git rev-parse HEAD': 'release-sha',
    'git rev-parse --path-format=absolute --git-path jibidi-pending-relocation.json': join(tmpdir(), 'jibidi-nonexistent-test-pending-relocation.json'),
    'git rev-parse --verify release-sha^{commit}': 'release-sha',
    'git show -s --format=%P%n%B release-sha': 'parent-sha\ninitial',
    'npm version 1.0.1 --no-git-tag-version': 'v1.0.1',
    'git add --update': '',
    'git commit --allow-empty -m v1.0.1': '',
    [`git push --atomic --force-with-lease=refs/heads/${branch}: origin HEAD:refs/heads/${branch}`]: '',
    [`gh workflow run publish.yml --ref ${branch} -f sha=release-sha`]: '',
    [`gh run list --workflow publish.yml --branch ${branch} --commit release-sha --event workflow_dispatch --limit 20 --json databaseId,headSha`]: '[{"databaseId":42,"headSha":"release-sha"}]',
    'gh run view 42 --json status,conclusion,url,jobs': JSON.stringify({ status: 'completed', conclusion: 'success', url: 'https://example.test/run/42', jobs: [] }),
    'npm stage list example-package --json': JSON.stringify([
      { id: 'other-stage', packageName: 'example-package', version: '1.0.0', status: 'staged' },
      { id: 'release-stage', packageName: 'example-package', version: '1.0.1', status: 'staged' },
    ]),
    'git show release-sha:package.json': JSON.stringify({ name: 'example-package', version: '1.0.1' }),
    ...remoteAnswers(branch),
    ...overrides,
  }
  let version = '1.0.0'
  const dependencies: Deps = {
    async run(file: string, args: string[]) {
      const command = [file, ...args].join(' ')
      calls.push(command)
      if (command === 'npm stage list example-package --json' && !calls.some(call => call.startsWith('gh workflow run'))) {
        return JSON.stringify([{ id: 'older', packageName: 'example-package', version: '0.9.0', status: 'staged' }])
      }
      const answer = answers[command]
      if (answer === undefined) throw new Error(`Unexpected command: ${command}`)
      if (answer instanceof Error) throw answer
      if (file === 'npm' && args[0] === 'version') version = args[1]
      return answer
    },
    async confirm(message: string) { prompts.push(message); return accepted },
    async choose(message: string) { throw new Error(`Unexpected choice: ${message}`) },
    report(message: string) { reports.push(message) },
    sleep: async () => {},
    interactiveNpm(args) { assert.fail(`Unexpected interactive npm command: ${args.join(' ')}`) },
    approve(id: string) { calls.push(`approve ${id}`); approved.push(id) },
    async installWorkflow() { calls.push('install workflow') },
    async stageId(runId) { calls.push(`stage artifact ${runId}`); return 'release-stage' },
    package: async () => ({ name: 'example-package', version, repository: 'github:owner/project' }),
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
  assert.ok(f.calls.indexOf('gh workflow run publish.yml --ref main -f sha=release-sha') > f.calls.findIndex(call => call.startsWith('git push')))
  assert.equal(f.calls.includes('git push --atomic --force-with-lease=refs/heads/main: origin HEAD:refs/heads/main'), true)
  assert.ok(f.calls.indexOf('npm stage list example-package --json') < f.calls.findIndex(call => call.startsWith('gh workflow run')))
  assert.ok(f.calls.lastIndexOf('npm stage list example-package --json') > f.calls.indexOf('gh run view 42 --json status,conclusion,url,jobs'))
})

test('does not approve a stage that does not match the workflow artifact', async () => {
  const f = fixture()
  f.dependencies.stageId = async () => 'different-stage'
  await assert.rejects(publish('patch', f.dependencies), /does not match workflow 42/)
  assert.deepEqual(f.approved, [])
})

test('does not approve when the workflow artifact is unavailable', async () => {
  const f = fixture()
  f.dependencies.stageId = async () => { throw new Error('artifact unavailable') }
  await assert.rejects(publish('patch', f.dependencies), /artifact unavailable/)
  assert.deepEqual(f.approved, [])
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

test('an existing GitHub release is reported and not created again', async () => {
  const f = fixture({ 'gh release view v1.0.1 --json url': '{"url":"https://example.test/releases/v1.0.1"}' })
  await publish('patch', f.dependencies)
  assert.equal(f.calls.some(call => call.startsWith('gh release create')), false)
  assert.equal(f.reports.includes('GitHub release already exists: https://example.test/releases/v1.0.1'), true)
  assert.deepEqual(f.approved, ['release-stage'])
})

test('a stable release under a custom npm tag does not become the latest GitHub release', async () => {
  const f = fixture({
    'npm pkg set publishConfig.tag=next': '',
    'git show release-sha:package.json': JSON.stringify({ name: 'example-package', version: '1.0.1', publishConfig: { tag: 'next' } }),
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

test('a published version never gets a new upload, tag, or push', async () => {
  for (const versions of ['["1.0.1"]', '"1.0.1"']) {
    const f = fixture({ 'npm view example-package versions --json': versions })
    await assert.rejects(publish('patch', f.dependencies), /already published on npm/)
    assert.deepEqual(f.prompts, [])
    assert.equal(f.calls.some(call => call.startsWith('npm version') || call.startsWith('git push') || call.startsWith('approve')), false)
  }
})

test('real Git: keep the bootstrap until npm confirms the CI release and resume interrupted cleanup', async t => {
  const f = await localRelease(t)
  await f.command('npm', ['pkg', 'delete', 'repository'])
  await f.command('git', ['commit', '-am', 'remove repository metadata'])
  const run = f.dependencies.run
  let created = false
  let trusted = false
  let published = false
  let verified = false
  let rejected = false
  let attempts = 0
  let dispatches = 0
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'view') {
      if (!created) throw Object.assign(new Error('package not found'), { stdout: '{"error":{"code":"E404"}}' })
      if (published) {
        verified = true
        return '["1.2.4"]'
      }
      return '["0.0.0-stage"]'
    }
    if (file === 'npm' && args[0] === 'stage' && args[1] === 'publish') {
      assert.equal(created, false)
      const preview = JSON.parse(await f.command(process.env.npm_execpath ?? 'npm', [...args, '--offline', '--dry-run']))['example-package']
      assert.equal(preview.version, '0.0.0-bootstrap')
      assert.deepEqual(preview.files.map((file: { path: string }) => file.path), ['package.json'])
      created = true
      return JSON.stringify({ 'example-package': { stageId: 'temporary' } })
    }
    if (file === 'npm' && args[0] === 'stage' && args[1] === 'list') {
      const entries = published ? [] : JSON.parse(await run(file, args))
      if (!rejected) entries.push({ id: 'temporary', packageName: 'example-package', version: '0.0.0-bootstrap', status: 'staged' })
      return JSON.stringify(entries)
    }
    if (file === 'npm' && args[0] === 'trust' && !trusted) return ''
    if (file === 'gh' && args[0] === 'workflow') {
      assert.ok(trusted && !rejected)
      dispatches++
    }
    return run(file, args)
  }
  f.dependencies.interactiveNpm = args => {
    if (args[0] === 'trust') {
      assert.ok(created && !trusted)
      assert.deepEqual(args, ['trust', 'github', 'example-package', '--repo', 'owner/project', '--file', 'publish.yml', '--allow-stage-publish', '--yes'])
      trusted = true
      return
    }
    assert.ok(verified)
    assert.deepEqual(f.approved, ['local-release-stage'])
    assert.deepEqual(args, ['stage', 'reject', 'temporary'])
    if (++attempts === 1) throw new Error('2FA interrupted')
    rejected = true
  }
  await assert.rejects(publish('patch', f.dependencies), /not confirmed publication/)
  assert.equal(attempts, 0)
  assert.deepEqual(f.approved, ['local-release-stage'])
  assert.deepEqual((await f.dependencies.package()).repository, { type: 'git', url: 'git+https://github.com/owner/project.git' })
  const sha = await f.command('git', ['rev-parse', 'HEAD'])
  published = true
  await assert.rejects(publish('current', f.dependencies), /2FA interrupted/)
  await publish('current', f.dependencies)
  assert.ok(rejected)
  assert.equal(dispatches, 1)
  assert.equal(await f.command('git', ['rev-parse', 'HEAD']), sha)
  assert.deepEqual(f.approved, ['local-release-stage'])
  assert.equal(await f.command('git', ['config', '--local', '--default', '', '--get', 'jibidi.bootstrap']), '\n')
})

test('local preflight refuses an existing stage for the same version or a malformed listing', async () => {
  for (const [listing, error] of [
    ['[{"id":"other","packageName":"example-package","version":"1.0.1"}]', /already staged/],
    ['{}', /did not return an array/],
    ['[{"version":"1.0.1"}]', /Unexpected stage list entry/],
  ] as const) {
    const f = fixture()
    const run = f.dependencies.run
    f.dependencies.run = async (file, args) => file === 'npm' && args[0] === 'stage' ? listing : run(file, args)
    await assert.rejects(publish('patch', f.dependencies), error)
    assert.ok(!f.calls.some(call => call.startsWith('gh workflow run')))
    assert.deepEqual(f.approved, [])
  }
})

test('reuses matching stage permission among multiple trusted publishers', async () => {
  const f = fixture()
  const key = 'npm trust list example-package --json'
  f.answers[key] = `{"type":"gitlab"}\n\n${f.answers[key]}`
  await publish('patch', f.dependencies)
  assert.deepEqual(f.approved, ['release-stage'])
})

test('does not bootstrap on authentication or network errors', async () => {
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

test('an explicit version also requires mutation confirmation and keeps branch warnings', async () => {
  const f = fixture({}, false)
  await assert.rejects(publish('1.0.1', f.dependencies), /cancelled/)
  assert.deepEqual(f.prompts, ['Publish version 1.0.1?'])
  assert.deepEqual(f.approved, [])
  const branch = fixture({}, false, 'feature')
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
  const f = fixture({ 'git rev-list --left-right --count origin/main...HEAD': '0 2' }, false, 'feature')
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
  const f = fixture({ 'gh run list --workflow publish.yml --branch main --commit release-sha --event workflow_dispatch --limit 20 --json databaseId,headSha': '[]' })
  await assert.rejects(publish('patch', f.dependencies), /already pushed/)
  assert.deepEqual(f.approved, [])
  assert.equal(f.calls.filter(call => call.startsWith('git push')).length, 1)
})

test('a workflow run for another commit of the same branch is never approved', async () => {
  const f = fixture({ 'gh run list --workflow publish.yml --branch main --commit release-sha --event workflow_dispatch --limit 20 --json databaseId,headSha': '[{"databaseId":7,"headSha":"other-sha"}]' })
  await assert.rejects(publish('patch', f.dependencies), /already pushed/)
  assert.deepEqual(f.approved, [])
  assert.equal(f.calls.some(call => call.startsWith('gh run view 7')), false)
})

test('stops immediately when push fails', async () => {
  const f = fixture({ 'git push --atomic --force-with-lease=refs/heads/main: origin HEAD:refs/heads/main': new Error('push rejected') })
  await assert.rejects(publish('patch', f.dependencies), /push rejected/)
  assert.equal(f.calls.some(call => call.startsWith('gh run')), false)
})

// Scripted candidate and unpushed-commit choices. Each pick is an option index or a substring of the option text.
function scriptedChoices(picks: (string | number)[]) {
  const seen: { message: string; options: string[] }[] = []
  const choose: Deps['choose'] = async (message, options) => {
    seen.push({ message, options })
    const pick = picks.shift()
    if (pick === undefined) throw new Error(`Unexpected choice: ${message}`)
    if (typeof pick === 'number') return pick
    const index = options.findIndex(option => option.includes(pick))
    if (index < 0) throw new Error(`No option matches ${pick}: ${options.join(' | ')}`)
    return index
  }
  return { choose, seen }
}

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
  await writeFile(join(checkout, 'package.json'), JSON.stringify({ name: 'example-package', version: '1.2.3', repository: 'github:owner/project' }) + '\n')
  await mkdir(join(checkout, '.github', 'workflows'), { recursive: true })
  await writeFile(join(checkout, '.github', 'workflows', 'publish.yml'), await readFile(new URL('./.github/workflows/publish.yml', import.meta.url)))
  await command('git', ['add', 'package.json', '.github/workflows/publish.yml'])
  await command('git', ['commit', '-m', 'initial'])
  await command('git', ['remote', 'add', 'origin', remote])
  await command('git', ['push', '-u', 'origin', 'main'])
  const initial = (await command('git', ['rev-parse', 'HEAD'])).trim()
  const f = fixture()
  const releases = new Set<string>()
  let dispatched: string | undefined
  const fakeRun = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'git' && args[0] === 'remote' && args[1] === 'get-url') return fakeRun(file, args)
    if (file === 'git' || (file === 'npm' && ['version', 'pkg'].includes(args[0]))) return command(file, args)
    if (file === 'gh' && args[0] === 'release' && args[1] === 'view') {
      if (!releases.has(args[2])) throw new Error('release not found')
      return JSON.stringify({ url: `https://example.test/releases/${args[2]}` })
    }
    if (file === 'gh' && args[0] === 'release' && args[1] === 'create') {
      f.calls.push([file, ...args].join(' '))
      releases.add(args[2])
      return 'https://example.test/release'
    }
    if (file === 'gh' && args[0] === 'workflow') {
      dispatched = (await command('git', ['--git-dir', remote, 'rev-parse', 'main'])).trim()
      assert.deepEqual(args, ['workflow', 'run', 'publish.yml', '--ref', 'main', '-f', `sha=${dispatched}`])
      assert.equal((await command('git', ['--git-dir', remote, 'tag', '--list', `v${(await f.dependencies.package()).version}`])).trim(), '')
      f.calls.push([file, ...args].join(' '))
      return ''
    }
    if (file === 'gh' && args[1] === 'list') {
      assert.equal(args[args.indexOf('--event') + 1], 'workflow_dispatch')
      assert.equal(args[args.indexOf('--branch') + 1], 'main')
      if (args[args.indexOf('--commit') + 1] !== dispatched) return '[]'
      return JSON.stringify([{ databaseId: 42, headSha: dispatched }])
    }
    if (file === 'gh' && args[0] === 'run' && args[1] === 'view' && dispatched) {
      const pkg = await f.dependencies.package()
      await command('git', ['--git-dir', remote, 'update-ref', `refs/tags/v${pkg.version}`, dispatched])
    }
    if (file === 'npm' && args[0] === 'stage') {
      const pkg = await f.dependencies.package()
      if (!dispatched) return '[]'
      return JSON.stringify([{ id: 'local-release-stage', packageName: pkg.name, version: pkg.version, status: 'staged' }])
    }
    return fakeRun(file, args)
  }
  f.dependencies.stageId = async () => 'local-release-stage'
  f.dependencies.package = async () => JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8'))
  f.dependencies.installWorkflow = async () => {
    await mkdir(join(checkout, '.github', 'workflows'), { recursive: true })
    await writeFile(join(checkout, '.github', 'workflows', 'publish.yml'), await readFile(new URL('./.github/workflows/publish.yml', import.meta.url)))
  }
  return { ...f, root, checkout, remote, initial, command, releases }
}

async function commitFile(f: Awaited<ReturnType<typeof localRelease>>, name: string, message: string) {
  await writeFile(join(f.checkout, name), `${message}\n`)
  await f.command('git', ['add', name])
  await f.command('git', ['commit', '-m', message])
  return (await f.command('git', ['rev-parse', 'HEAD'])).trim()
}

for (const [bump, expected] of [['major', '2.0.0'], ['minor', '1.3.0'], ['patch', '1.2.4'], ['1.0.0', '1.0.0'], ['1.2.3', '1.2.3'], ['current', '1.2.3'], ['1.3.0-beta --tag beta', '1.3.0-beta']]) {
  test(`real Git and npm version: ${bump} creates and pushes the matching release commit and tag`, async t => {
    const f = await localRelease(t)
    await publish(bump, f.dependencies)
    assert.equal(f.prompts.at(-1), `Publish version ${expected}?`)
    const head = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
    assert.equal((await f.dependencies.package()).version, expected)
    assert.equal((await f.command('git', ['log', '-1', '--format=%s'])).trim(), `v${expected}`)
    assert.equal((await f.command('git', ['rev-parse', 'HEAD^'])).trim(), f.initial)
    assert.equal((await f.command('git', ['tag', '--list'])).trim(), '')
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

async function pushUnstagedRelease(f: Awaited<ReturnType<typeof localRelease>>) {
  await f.command('npm', ['version', '1.2.4', '--no-git-tag-version'])
  await f.command('git', ['commit', '-am', 'v1.2.4'])
  await f.command('git', ['push', 'origin', 'main'])
  f.dependencies.choose = scriptedChoices(['origin/main', 0]).choose
}

test('real Git: an unpushed release is continued and moved to HEAD with leases, preserving later work', async t => {
  const f = await localRelease(t)
  await f.command('npm', ['install', '--package-lock-only', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'])
  await f.command('git', ['add', 'package-lock.json'])
  await f.command('git', ['commit', '-m', 'add lockfile'])
  await f.command('git', ['push', 'origin', 'main'])
  await pushUnstagedRelease(f)
  const oldRelease = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  await commitFile(f, 'fix.txt', 'fix the build')
  const beforeCount = (await f.command('git', ['rev-list', '--count', 'HEAD'])).trim()
  f.prompts.length = 0
  f.approved.length = 0
  let bumps = 0
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'version') bumps++
    return run(file, args)
  }
  const choices = scriptedChoices(['origin/main', 0])
  f.dependencies.choose = choices.choose
  await publish('patch', f.dependencies)
  const head = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  assert.notEqual(head, oldRelease)
  assert.equal(bumps, 0)
  assert.equal((await f.dependencies.package()).version, '1.2.4')
  assert.equal((await f.command('git', ['log', '-1', '--format=%s'])).trim(), 'v1.2.4')
  assert.equal((await f.command('git', ['log', '-1', '--format=%s', 'HEAD^'])).trim(), 'fix the build')
  assert.equal((await f.command('git', ['rev-list', '--count', 'HEAD'])).trim(), beforeCount)
  assert.equal(JSON.parse(await f.command('git', ['show', 'HEAD^:package.json'])).version, '1.2.3')
  assert.equal(JSON.parse(await f.command('git', ['show', 'HEAD:package-lock.json'])).version, '1.2.4')
  assert.equal(await f.command('git', ['show', 'HEAD^:fix.txt']), 'fix the build\n')
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), head)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'v1.2.4^{commit}'])).trim(), head)
  assert.match(f.prompts[0], /Continue unpublished version 1.2.4 instead of creating version 1.2.5/)
  assert.match(f.prompts[1], /Publish v1.2.4 at the new HEAD\? This will:\n- Rewrite local main: move release commit .* to the top/)
  assert.match(f.prompts[1], /Force-push origin\/main from .* to the new HEAD/)
  assert.equal(choices.seen[0].message.includes('Several commits match v1.2.4'), true)
  assert.equal((await f.command('git', ['status', '--porcelain'])).trim(), '')
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('real Git: a remote race prevents a relocation push before staging', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'git' && args[0] === 'push' && args.some(arg => arg.startsWith('--force-with-lease='))) {
      await f.command('git', ['--git-dir', f.remote, 'update-ref', 'refs/heads/main', f.initial])
    }
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /stale info|rejected/)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), f.initial)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'tag', '--list'])).trim(), '')
})

test('real Git: retries a rejected push after relocating a release', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  const oldRemote = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim()
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  let reject = true
  f.dependencies.run = async (file, args) => {
    if (reject && file === 'git' && args[0] === 'push' && args.some(arg => arg.startsWith('--force-with-lease='))) {
      reject = false
      throw new Error('push rejected')
    }
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /push rejected/)
  const relocated = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  assert.notEqual(relocated, oldRemote)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), oldRemote)
  f.dependencies.choose = scriptedChoices(['origin/main', 0]).choose
  await publish('current', f.dependencies)
  const final = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), final)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'v1.2.4^{commit}'])).trim(), final)
})

test('real Git: refuses relocation retry when the remote changes', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  const original = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim()
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'git' && args[0] === 'push' && args.some(arg => arg.startsWith('--force-with-lease='))) throw new Error('push rejected')
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /push rejected/)
  const other = join(f.root, 'other')
  await f.command('git', ['clone', f.remote, other])
  await writeFile(join(other, 'remote.txt'), 'remote change\n')
  await f.command('git', ['-C', other, 'add', 'remote.txt'])
  await f.command('git', ['-C', other, 'commit', '-m', 'remote change'])
  await f.command('git', ['-C', other, 'push', 'origin', 'main'])
  const changed = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim()
  assert.notEqual(changed, original)
  await assert.rejects(publish('current', f.dependencies), /missing .* commits from origin\/main/)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), changed)
})

test('real Git: completes local relocation after an interrupted successful push', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  let interrupted = false
  f.dependencies.run = async (file, args) => {
    if (!interrupted && file === 'git' && args[0] === 'update-ref' && args[1] === 'refs/heads/main') {
      interrupted = true
      throw new Error('interrupted local update')
    }
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /interrupted local update/)
  const remote = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim()
  assert.notEqual((await f.command('git', ['rev-parse', 'HEAD'])).trim(), remote)
  await publish('current', f.dependencies)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), remote)
  assert.equal((await f.command('git', ['tag', '--list'])).trim(), '')
})

test('real Git: resumes a prepared release interrupted before the push', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  let interrupted = false
  let unavailable = false
  f.dependencies.run = async (file, args) => {
    if (!interrupted && file === 'git' && args[0] === 'push' && args.includes('--atomic')) {
      interrupted = true
      unavailable = true
      throw new Error('interrupted push')
    }
    if (unavailable && file === 'git' && args[0] === 'ls-remote') {
      unavailable = false
      throw new Error('remote unavailable')
    }
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /remote unavailable/)
  await publish('current', f.dependencies)
  const remote = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim()
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), remote)
  assert.equal((await f.command('git', ['tag', '--list'])).trim(), '')
})

test('real Git: refuses a prepared push when HEAD changes during confirmation', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  let interrupted = false
  let unavailable = false
  f.dependencies.run = async (file, args) => {
    if (!interrupted && file === 'git' && args[0] === 'push' && args.includes('--atomic')) {
      interrupted = true
      unavailable = true
      throw new Error('interrupted push')
    }
    if (unavailable && file === 'git' && args[0] === 'ls-remote') {
      unavailable = false
      throw new Error('remote unavailable')
    }
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /remote unavailable/)
  const remote = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim()
  f.dependencies.confirm = async () => {
    await commitFile(f, 'later.txt', 'more work')
    return true
  }
  await assert.rejects(publish('current', f.dependencies), /changed during confirmation/)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), remote)
})

test('real Git: repeating patch asks to resume the pending release', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  let interrupted = false
  f.dependencies.run = async (file, args) => {
    if (!interrupted && file === 'git' && args[0] === 'update-ref' && args[1] === 'refs/heads/main') {
      interrupted = true
      throw new Error('interrupted local update')
    }
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /interrupted local update/)
  f.prompts.length = 0
  await publish('patch', f.dependencies)
  assert.match(f.prompts[0], /Continue.*1\.2\.4.*1\.2\.5/)
  const remote = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim()
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), remote)
})

test('real Git: a pending release is not resumed when a different version is requested', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  await commitFile(f, 'fix.txt', 'fix the build')
  const run = f.dependencies.run
  let interrupted = false
  f.dependencies.run = async (file, args) => {
    if (!interrupted && file === 'git' && args[0] === 'update-ref' && args[1] === 'refs/heads/main') {
      interrupted = true
      throw new Error('interrupted local update')
    }
    return run(file, args)
  }
  await assert.rejects(publish('current', f.dependencies), /interrupted local update/)
  const before = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  await assert.rejects(publish('2.0.0', f.dependencies), /1\.2\.4.*pending/i)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), before)
})

test('real Git: retrying current reuses an empty release commit at HEAD', async t => {
  const f = await localRelease(t)
  await f.command('git', ['commit', '--allow-empty', '-m', 'v1.2.3'])
  await f.command('git', ['push', 'origin', 'main'])
  const sha = await f.command('git', ['rev-parse', 'HEAD'])
  await publish('current', f.dependencies)
  assert.equal(await f.command('git', ['rev-parse', 'HEAD']), sha)
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'v1.2.3']), sha)
})

test('real Git: retrying current moves the empty release commit above a fix', async t => {
  const f = await localRelease(t)
  await f.command('git', ['commit', '--allow-empty', '-m', 'v1.2.3'])
  await f.command('git', ['push', 'origin', 'main'])
  await commitFile(f, 'fix.txt', 'fix the build')
  f.dependencies.choose = scriptedChoices(['origin/main', 0]).choose
  await publish('current', f.dependencies)
  assert.equal(await f.command('git', ['log', '--format=%s', '-3']), 'v1.2.3\nfix the build\ninitial\n')
  assert.equal(await f.command('git', ['diff', 'HEAD^', 'HEAD']), '')
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'v1.2.3']), await f.command('git', ['rev-parse', 'HEAD']))
})

test('real Git: a failed dispatch leaves the release commit untagged and retryable', async t => {
  const f = await localRelease(t)
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'gh' && args[0] === 'workflow') throw new Error('dispatch failed')
    return run(file, args)
  }
  await assert.rejects(publish('patch', f.dependencies), /dispatch failed/)
  const sha = await f.command('git', ['rev-parse', 'HEAD'])
  assert.equal(await f.command('git', ['tag', '--list']), '')
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'tag', '--list']), '')
  f.dependencies.run = run
  await publish('current', f.dependencies)
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'v1.2.4']), sha)
})

test('real Git: an unchanged release commit reruns its failed action after confirmation, without another version commit', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const before = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  const run = f.dependencies.run
  let rerun = false
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'stage' && !rerun) return '[]'
    if (file === 'gh' && args[0] === 'run' && args[1] === 'view' && args.includes('--json') && !rerun) {
      return JSON.stringify({ status: 'completed', conclusion: 'failure', url: 'failed-run', jobs: [] })
    }
    if (file === 'gh' && args[0] === 'api') return rerun ? '2' : '1'
    if (file === 'gh' && args[0] === 'run' && args[1] === 'rerun') { rerun = true; return '' }
    return run(file, args)
  }
  f.prompts.length = 0
  await publish('current', f.dependencies)
  assert.equal(rerun, true)
  assert.equal(f.calls.filter(call => call.startsWith('gh workflow run')).length, 1)
  assert.match(f.prompts[0], /Rerun failed publish action 42 for v1.2.4 at /)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), before)
  assert.equal((await f.dependencies.package()).version, '1.2.4')
})

test('real Git: retry checks npm once after the matching workflow finishes', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  f.approved.length = 0
  const run = f.dependencies.run
  let polls = 0
  let lookups = 0
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'stage') {
      assert.equal(polls, 2)
      lookups++
    }
    if (file === 'gh' && args[0] === 'run' && args[1] === 'view' && ++polls === 1) {
      return JSON.stringify({ status: 'in_progress', jobs: [] })
    }
    if (file === 'gh' && args[0] === 'workflow') assert.fail('Existing run already staged the package')
    return run(file, args)
  }
  await publish('current', f.dependencies)
  assert.equal(lookups, 1)
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('real Git: after rejection, dispatches once and waits for a new run before approval', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const sha = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  const run = f.dependencies.run
  f.approved.length = 0
  let dispatches = 0
  let polls = 0
  let staged = false
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'stage') {
      return JSON.stringify(staged ? [{ packageName: 'example-package', version: '1.2.4', status: 'staged', id: 'replacement' }] : [])
    }
    if (file === 'gh' && args[0] === 'workflow') {
      assert.deepEqual(args, ['workflow', 'run', 'publish.yml', '--ref', 'main', '-f', `sha=${sha}`])
      dispatches++
      return ''
    }
    if (file === 'gh' && args[0] === 'run' && args[1] === 'list') {
      const ids = dispatches && ++polls > 1 ? [43, 42, 41] : [42, 41]
      return JSON.stringify(ids.map(databaseId => ({ databaseId, headSha: sha })))
    }
    if (file === 'gh' && args[0] === 'run' && args[1] === 'view') {
      assert.equal(args[2], dispatches ? '43' : '42')
      staged = args[2] === '43'
      return JSON.stringify({ status: 'completed', conclusion: 'success', url: 'run-url', jobs: [] })
    }
    return run(file, args)
  }
  f.dependencies.stageId = async id => {
    assert.equal(id, 43)
    return 'replacement'
  }
  await publish('current', f.dependencies)
  assert.equal(dispatches, 1)
  assert.deepEqual(f.approved, ['replacement'])
})

test('real Git: retries only the failed tag job for a verified npm stage', async t => {
  const f = await localRelease(t)
  const run = f.dependencies.run
  let rerun = false
  f.dependencies.run = async (file, args) => {
    if (file === 'gh' && args[1] === 'list' && args.includes('--status')) return '[]'
    if (file === 'gh' && args[1] === 'view' && !rerun) {
      if (args.includes('--log-failed')) return 'tag push rejected'
      return JSON.stringify({ status: 'completed', conclusion: 'failure', url: 'failed-run', jobs: [
        { name: 'tag', steps: [{ name: 'Tag staged release', status: 'completed', conclusion: 'failure' }] },
      ] })
    }
    if (file === 'gh' && args[0] === 'api') return rerun ? '2' : '1'
    if (file === 'gh' && args[1] === 'rerun') {
      assert.deepEqual(args, ['run', 'rerun', '42', '--failed'])
      rerun = true
      return ''
    }
    return run(file, args)
  }
  await assert.rejects(publish('patch', f.dependencies), /tag push rejected/)
  const stageId = f.dependencies.stageId
  f.dependencies.stageId = async () => 'another-stage'
  await assert.rejects(publish('current', f.dependencies), /No workflow .* identifies staged/)
  assert.equal(rerun, false)
  assert.deepEqual(f.approved, [])
  f.dependencies.stageId = stageId
  await publish('current', f.dependencies)
  assert.equal(rerun, true)
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('real Git: resumes an existing stage from its matching workflow artifact', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const sha = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'gh' && args[0] === 'run' && args[1] === 'list' && args.includes('--status')) {
      return JSON.stringify([{ databaseId: 43, headSha: sha }, { databaseId: 42, headSha: sha }])
    }
    return run(file, args)
  }
  f.dependencies.stageId = async id => id === 42 ? 'local-release-stage' : 'another-stage'
  f.approved.length = 0
  await publish('current', f.dependencies)
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('real Git: refuses an existing stage without a matching workflow artifact', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'gh' && args[0] === 'run' && args[1] === 'list' && args.includes('--status')) return '[]'
    return run(file, args)
  }
  f.approved.length = 0
  await assert.rejects(publish('current', f.dependencies), /No workflow .* identifies staged/)
  assert.deepEqual(f.approved, [])
})

test('real Git: declining relocation leaves history untagged and unchanged', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  await commitFile(f, 'fix.txt', 'fix the build')
  const head = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  f.dependencies.confirm = async () => false
  await assert.rejects(publish('current', f.dependencies), /cancelled/)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), head)
  assert.equal(await f.command('git', ['tag', '--list']), '')
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'tag', '--list']), '')
})

test('real Git: cancelling the candidate choice changes nothing', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const tag = await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/tags/v1.2.4'])
  await commitFile(f, 'fix.txt', 'fix the build')
  const head = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  f.prompts.length = 0
  f.dependencies.choose = async () => undefined
  await assert.rejects(publish('current', f.dependencies), /cancelled/)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), head)
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/tags/v1.2.4']), tag)
  assert.equal(f.prompts.length, 0)
})

test('real Git: a local tag that disagrees with origin is ignored and left untouched', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const released = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  const unpushed = await commitFile(f, 'fix.txt', 'fix the build')
  await f.command('git', ['tag', '--force', '-a', 'v1.2.4', '-m', 'v1.2.4'])
  f.prompts.length = 0
  f.approved.length = 0
  const choices = scriptedChoices(['origin tag', 'without pushing'])
  f.dependencies.choose = choices.choose
  await publish('current', f.dependencies)
  assert.equal((await f.command('git', ['rev-parse', 'refs/tags/v1.2.4^{commit}'])).trim(), unpushed)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/tags/v1.2.4^{commit}'])).trim(), released)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), released)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), unpushed)
  assert.deepEqual(f.prompts, [])
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('real Git: an existing tagged commit is published without pushing unrelated commits', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const released = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  const unpushed = await commitFile(f, 'fix.txt', 'fix the build')
  f.prompts.length = 0
  f.approved.length = 0
  const run = f.dependencies.run
  const pushes: string[] = []
  f.dependencies.run = async (file, args) => {
    if (file === 'git' && args[0] === 'push') pushes.push(args.join(' '))
    return run(file, args)
  }
  f.dependencies.choose = scriptedChoices(['origin tag', 'without pushing']).choose
  await publish('current', f.dependencies)
  assert.deepEqual(pushes, [])
  assert.deepEqual(f.prompts, [])
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), released)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), unpushed)
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('real Git: dispatches the untagged release without pushing unrelated commits', async t => {
  const f = await localRelease(t)
  await pushUnstagedRelease(f)
  const released = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  const unpushed = await commitFile(f, 'fix.txt', 'fix the build')
  f.prompts.length = 0
  f.approved.length = 0
  f.dependencies.choose = scriptedChoices(['origin/main', 'without pushing']).choose
  await publish('current', f.dependencies)
  assert.equal(await f.command('git', ['tag', '--list']), '')
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/tags/v1.2.4^{commit}'])).trim(), released)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main'])).trim(), released)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), unpushed)
  assert.deepEqual(f.approved, ['local-release-stage'])
})

test('real Git: a published version only finishes its missing GitHub release without moving tags or uploading', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const tag = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/tags/v1.2.4'])).trim()
  f.releases.clear()
  f.answers['npm view example-package versions --json'] = JSON.stringify(['1.2.3', '1.2.4'])
  f.prompts.length = 0
  f.approved.length = 0
  const start = f.calls.length
  await publish('current', f.dependencies)
  const after = f.calls.slice(start)
  assert.match(f.prompts[0], /Create GitHub release v1.2.4 at .*No npm upload and no tag change/)
  assert.equal(after.some(call => call.startsWith('npm version') || call.startsWith('git push') || call.startsWith('approve')), false)
  assert.equal(after.some(call => call.startsWith('gh release create v1.2.4')), true)
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/tags/v1.2.4'])).trim(), tag)
  assert.deepEqual(f.approved, [])
  f.prompts.length = 0
  const second = f.calls.length
  await publish('current', f.dependencies)
  assert.deepEqual(f.prompts, [])
  assert.equal(f.reports.includes('GitHub release already exists: https://example.test/releases/v1.2.4'), true)
  assert.equal(f.calls.slice(second).some(call => call.startsWith('gh release create')), false)
})

test('real Git: a published version whose tag is missing on origin stops without retagging', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  await f.command('git', ['push', 'origin', ':refs/tags/v1.2.4'])
  f.answers['npm view example-package versions --json'] = JSON.stringify(['1.2.4'])
  f.releases.clear()
  await assert.rejects(publish('current', f.dependencies), /is not on origin/)
  assert.equal(await f.command('git', ['tag', '--list']), '')
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'tag', '--list'])).trim(), '')
  assert.equal(f.releases.has('v1.2.4'), false)
})

test('real Git: a release-looking commit with unrelated changes is not moved', async t => {
  const f = await localRelease(t)
  await publish('patch', f.dependencies)
  const previousBranch = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  const previousTag = (await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'refs/tags/v1.2.4'])).trim()
  await writeFile(join(f.checkout, 'unrelated.txt'), 'not generated\n')
  await f.command('git', ['add', 'unrelated.txt'])
  await f.command('git', ['commit', '--amend', '--no-edit'])
  await f.command('git', ['tag', '--force', '-a', 'v1.2.4', '-m', 'v1.2.4'])
  await f.command('git', ['push', '--atomic', `--force-with-lease=refs/heads/main:${previousBranch}`, `--force-with-lease=refs/tags/v1.2.4:${previousTag}`, 'origin', 'HEAD:refs/heads/main', 'refs/tags/v1.2.4'])
  const before = (await f.command('git', ['rev-parse', 'HEAD'])).trim()
  await assert.rejects(publish('current', f.dependencies), /does not identify a generated/)
  assert.equal((await f.command('git', ['rev-parse', 'HEAD'])).trim(), before)
})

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
  assert.equal((await f.command('git', ['--git-dir', f.remote, 'show', 'main:.github/workflows/publish.yml'])), await readFile(new URL('./.github/workflows/publish.yml', import.meta.url), 'utf8'))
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

test('real Git: failed staging leaves the pushed release untagged', async t => {
  const f = await localRelease(t)
  const run = f.dependencies.run
  f.dependencies.run = async (file, args) => {
    if (file === 'gh' && args[0] === 'run' && args[1] === 'view') {
      if (args.includes('--log-failed')) return 'stage failed'
      return JSON.stringify({ status: 'completed', conclusion: 'failure', url: 'failed-run', jobs: [] })
    }
    return run(file, args)
  }
  await assert.rejects(publish('patch', f.dependencies), /stage failed/)
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'rev-parse', 'main']), await f.command('git', ['rev-parse', 'HEAD']))
  assert.equal(await f.command('git', ['--git-dir', f.remote, 'tag', '--list']), '')
  assert.equal(await f.command('git', ['tag', '--list']), '')
  assert.deepEqual(f.approved, [])
})

test('packed npm bin runs through its installed symlink and uses the caller repository', async t => {
  const f = await localRelease(t)
  const root = fileURLToPath(new URL('.', import.meta.url))
  const source = join(f.root, 'source')
  const excluded = new Set(['.git', 'dist', 'node_modules'].map(name => join(root, name)))
  await cp(root, source, { recursive: true, filter: path => !excluded.has(path) })
  await symlink(join(root, 'node_modules'), join(source, 'node_modules'), 'junction')
  const { stdout } = await exec('npm', ['pack', '--offline', '--json', '--pack-destination', f.root], { cwd: source })
  const [packed] = JSON.parse(stdout)
  assert.deepEqual(packed.files.map((file: { path: string }) => file.path).sort(), [
    'README.md', 'dist/publish.js', 'dist/publish.yml', 'dist/release-commit.js', 'dist/stage.js', 'package.json',
  ])
  const tarball = join(f.root, packed.filename)
  const consumer = join(f.root, 'consumer')
  await exec('npm', ['install', '--prefix', consumer, '--ignore-scripts', '--offline', '--no-audit', '--no-fund', tarball])
  await exec(process.execPath, ['--input-type=module', '-e', "import 'jibidi/dist/stage.js'"], { cwd: consumer })
  await exec('npm', ['publish', '--dry-run', '--offline', tarball], { cwd: consumer })
  const bin = join(consumer, 'node_modules', '.bin', 'jibidi')
  for (const args of [[], ['-h'], ['--help']]) {
    const help = await exec(bin, args, { cwd: consumer })
    assert.equal(help.stdout.trim(), usage)
    assert.equal(help.stderr, '')
  }
  for (const args of [['bad'], ['patch', '--tag'], ['--help', 'patch']]) {
    await assert.rejects(exec(bin, args, { cwd: consumer }), { code: 1, stderr: new RegExp('Usage:') })
  }
  const nested = join(f.checkout, 'nested')
  await mkdir(nested)
  await writeFile(join(f.checkout, 'uncommitted.txt'), 'work in progress\n')
  await assert.rejects(exec(bin, ['current'], { cwd: nested }), /Uncommitted changes/)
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
