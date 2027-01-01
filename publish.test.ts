import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { publish, releaseOptions, selectStage, targetVersion, usage } from './publish.ts'
import { prepareRelease, releaseBranch } from './release-commit.ts'
import type { Run } from './release-commit.ts'

const exec = promisify(execFile)
const workflowPath = '.github/workflows/publish.yml'
const workflow = await readFile(new URL(workflowPath, import.meta.url), 'utf8')
const promotion = workflow.slice(workflow.indexOf('git push --atomic')).trim()
type Deps = Parameters<typeof publish>[1]
type Stage = { id: string; packageName: string; version: string; status: string }

test('parses --tag and rejects missing names, duplicate flags, and extra arguments', () => {
  assert.deepEqual(releaseOptions(['current', '--tag', 'beta']), { versionArgs: ['current'], distTag: 'beta' })
  for (const args of [[], ['current', '--tag'], ['current', '--tag', ''], ['current', '--tag', '--tag'], ['patch', '--tag', 'beta', 'extra']]) {
    assert.throws(() => releaseOptions(args), /Usage/)
  }
})

test('resolves exact versions, bumps and prerelease boundaries', () => {
  assert.equal(targetVersion(['1.0.0'], '1.0.0-pre-provenance'), '1.0.0')
  assert.equal(targetVersion(['1.2.3-rc.1+build.2'], '0.0.0'), '1.2.3-rc.1+build.2')
  assert.equal(targetVersion(['current'], '1.2.3'), '1.2.3')
  assert.equal(targetVersion(['current'], '1.0.0-pre-provenance'), '1.0.0-pre-provenance')
  assert.equal(targetVersion(['patch'], '1.2.3-rc.1'), '1.2.3')
  assert.equal(targetVersion(['minor'], '1.2.0-beta'), '1.2.0')
  assert.equal(targetVersion(['major'], '1.0.0-rc.2'), '1.0.0')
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

// Separate working copies for the caller and Actions, with a bare repository as GitHub.
// Only the npm registry and GitHub API are simulated. Execute the workflow's actual promotion command.
async function fixture(t: { after: (cleanup: () => Promise<void>) => void }, installed = true) {
  const root = await mkdtemp(join(tmpdir(), 'jibidi-publish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const runner = join(root, 'runner')
  const remote = join(root, 'origin.git')
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Release Test', GIT_AUTHOR_EMAIL: 'release@example.test',
    GIT_COMMITTER_NAME: 'Release Test', GIT_COMMITTER_EMAIL: 'release@example.test', npm_config_offline: 'true',
  }
  const command = async (cwd: string, file: string, args: string[]) => (await exec(file, args, { cwd, env })).stdout
  const git = async (...args: string[]) => (await command(checkout, 'git', args)).trim()
  const origin = (...args: string[]) => git('--git-dir', remote, ...args)
  const installWorkflow = async () => {
    await mkdir(join(checkout, '.github/workflows'), { recursive: true })
    await writeFile(join(checkout, workflowPath), workflow)
  }
  await mkdir(checkout)
  await git('init', '--bare', '--initial-branch=main', remote)
  await git('init', '--initial-branch=main')
  const name = 'example-package'
  await writeFile(join(checkout, 'package.json'), JSON.stringify({ name, version: '1.2.3' }) + '\n')
  if (installed) await installWorkflow()
  await git('add', '.')
  await git('commit', '-m', 'initial')
  await git('remote', 'add', 'origin', remote)
  await git('push', '-u', 'origin', 'main')
  const initial = await git('rev-parse', 'HEAD')
  const state = {
    versions: ['1.2.3'], stages: [] as Stage[], trusted: true, approvals: [] as string[],
    events: [] as string[], prompts: [] as string[], reports: [] as string[],
    base: '', sha: '', version: '', artifact: 'ci-stage', releases: [] as string[],
    stageFailure: false, promotionFailure: false, approvalFailure: false, rejectFailure: false,
    releaseFailure: false, race: '', runSha: '',
    ready: false, staged: false, promoted: false, stageRuns: 0, prepareRuns: 0,
  }
  const entry = (id: string, version: string): Stage => ({ id, version, packageName: name, status: 'staged' })
  const promote = async () => {
    assert.ok(state.versions.includes(state.version))
    state.events.push('promote')
    if (state.promotionFailure) return
    if (state.race === 'main') {
      const tree = await git('rev-parse', `${state.base}^{tree}`)
      const other = await git('commit-tree', tree, '-p', state.base, '-m', 'concurrent push')
      await git('push', 'origin', `${other}:refs/heads/main`)
    }
    if (state.race === 'tag') await origin('update-ref', `refs/tags/v${state.version}`, initial)
    await exec('bash', ['-ec', promotion], { cwd: runner, env: { ...env, GITHUB_SHA: state.sha, VERSION: state.version } })
    state.promoted = true
  }
  const startStage = async (sha: string, version: string) => {
    assert.equal(sha, await origin('rev-parse', releaseBranch))
    assert.equal(sha, (await command(runner, 'git', ['rev-parse', 'HEAD'])).trim())
    assert.ok(state.trusted)
    state.sha = sha
    state.version = version
    state.stageRuns++
    state.events.push('dispatch stage')
    state.ready = true
    return JSON.stringify({ workflow_run_id: 42 })
  }
  const dispatch = async (args: string[]) => {
    const field = (key: string) => args.find(arg => arg.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''
    const sha = field('inputs[sha]')
    const version = field('inputs[version]')
    assert.equal(args[1], 'repos/{owner}/{repo}/actions/workflows/publish.yml/dispatches')
    if (field('inputs[phase]') === 'promote') {
      assert.equal(field('ref'), releaseBranch)
      assert.equal(sha, await origin('rev-parse', releaseBranch))
      assert.equal(version, state.version)
      await promote()
      return JSON.stringify({ workflow_run_id: 43 })
    }
    if (field('inputs[phase]') === 'stage') {
      assert.equal(field('ref'), releaseBranch)
      return startStage(sha, version)
    }
    assert.equal(field('ref'), 'main')
    assert.equal(sha, await origin('rev-parse', 'main'))
    state.prepareRuns++
    state.events.push('prepare')
    state.base = sha
    if (state.prepareRuns > 1) await rm(runner, { recursive: true })
    await git('clone', remote, runner)
    await command(runner, 'git', ['checkout', '--detach', sha])
    const run: Run = async (file, options) => file === 'gh' ? dispatch(options) : command(runner, file, options)
    await prepareRelease(run, sha, version, 'owner/project', field('inputs[tag]'))
    return JSON.stringify({ workflow_run_id: 41 })
  }
  const run: Run = async (file, args) => {
    const [action, sub, id] = args
    if (file === 'git') {
      if (action === 'remote' && sub === 'get-url') return 'git@github.com:owner/project.git'
      return command(checkout, file, args)
    }
    if (file === 'npm') {
      if (action === 'whoami') return 'publisher'
      if (action === '--version') return '11.21.3'
      if (action === 'view') {
        if (!state.versions.length) throw Object.assign(new Error('missing'), { stdout: '{"error":{"code":"E404"}}' })
        return JSON.stringify(state.versions)
      }
      if (action === 'trust' && sub === 'list') return state.trusted
        ? '{"type":"gitlab"}\n\n{"type":"github","repository":"owner/project","file":"publish.yml","permissions":["createStagedPackage"]}' : ''
      if (action === 'stage' && sub === 'list') return JSON.stringify(state.stages)
      if (action === 'stage' && sub === 'publish') {
        const result = JSON.parse(await command(checkout, 'npm', [...args, '--offline', '--dry-run']))[name]
        assert.equal(result.version, '0.0.0-bootstrap')
        assert.deepEqual(result.files.map((item: { path: string }) => item.path), ['package.json'])
        state.events.push('bootstrap')
        state.versions.push('0.0.0-stage')
        state.stages.push(entry('temporary', result.version))
        return JSON.stringify({ [name]: { stageId: 'temporary' } })
      }
    }
    if (file === 'gh') {
      if (action === 'auth') return ''
      if (action === 'api') return dispatch(args)
      if (action === 'run' && sub === 'list') {
        assert.ok(args.includes(releaseBranch) && args.includes(state.sha) && args.includes('workflow_dispatch'))
        return JSON.stringify([{ databaseId: 99, headSha: 'other' }, { databaseId: 42, headSha: state.sha }])
      }
      if (action === 'run' && sub === 'view') {
        if (args.includes('--log-failed')) return 'failed in CI'
        const preparing = id === '41'
        if (id === '42' && state.ready) {
          state.ready = false
          if (!state.stageFailure) {
            state.events.push('stage')
            state.staged = true
            state.stages.push(entry('ci-stage', state.version))
          }
        }
        return JSON.stringify({
          headBranch: preparing ? 'main' : releaseBranch, headSha: preparing ? state.base : state.runSha || state.sha,
          status: 'completed', conclusion: (preparing || (id === '42' ? state.staged : state.promoted)) ? 'success' : 'failure',
          jobs: [],
          url: `https://example.test/${id}`,
        })
      }
      if (action === 'release' && sub === 'view') {
        if (!state.releases.length) throw new Error('release not found')
        return JSON.stringify({ url: 'https://example.test/release' })
      }
      if (action === 'release' && sub === 'create') {
        assert.ok(state.versions.includes(id.slice(1)))
        if (state.releaseFailure) throw new Error('GitHub unavailable')
        state.events.push('release')
        state.releases.push(args.join(' '))
        return 'https://example.test/release'
      }
    }
    throw new Error(`Unexpected command: ${file} ${args.join(' ')}`)
  }
  const dependencies: Deps = {
    run, installWorkflow,
    async choose(choices) {
      assert.ok(choices.some(choice => choice.action === 'resume'))
      return 'resume'
    },
    captureTrust() { assert.fail('Unexpected interactive trust lookup') },
    package: async () => JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8')),
    async confirm(message) { state.prompts.push(message); return true },
    report(message) { state.reports.push(message) },
    async sleep() {},
    async stageId(id) { assert.equal(id, 42); return state.artifact },
    interactiveNpm(args) {
      if (args[0] === 'trust') {
        assert.deepEqual(args, ['trust', 'github', name, '--repo', 'owner/project', '--file', 'publish.yml', '--allow-stage-publish', '--yes'])
        state.events.push('trust')
        state.trusted = true
        return
      }
      if (args[1] === 'reject' && args[2] === 'ci-stage') {
        assert.ok(!state.versions.includes(state.version))
        state.events.push('reject release')
      } else if (args[1] === 'reject') {
        assert.deepEqual(args, ['stage', 'reject', 'temporary'])
        assert.ok(state.versions.includes(state.version))
        if (state.rejectFailure) throw new Error('rejection interrupted')
        state.events.push('reject bootstrap')
      } else {
        assert.deepEqual(args, ['stage', 'approve', 'ci-stage'])
        assert.equal(state.promoted, false)
        if (state.approvalFailure) throw new Error('approval interrupted')
        state.events.push('approve')
        state.approvals.push(args[2])
        state.versions.push(state.version)
      }
      state.stages = state.stages.filter(stage => stage.id !== args[2])
    },
  }
  const release = (...args: string[]) => publish(args, dependencies)
  return { root, checkout, git, origin, initial, state, entry, dependencies, run, release }
}

for (const [args, expected] of [
  [['major'], '2.0.0'], [['minor'], '1.3.0'], [['patch'], '1.2.4'], [['2.0.1'], '2.0.1'],
  [['current'], '1.2.3'], [['1.3.0-beta', '--tag', 'beta'], '1.3.0-beta'], [['patch', '--tag', 'next'], '1.2.4'],
] as const) {
  test(`real Git: ${args.join(' ')} stages the exact CI commit, promotes it and fast-forwards locally`, async t => {
    const f = await fixture(t)
    f.state.versions = ['1.2.2']
    await f.release(...args)
    const { sha } = f.state
    assert.equal(await f.origin('rev-parse', 'main'), sha)
    assert.equal(await f.origin('rev-parse', `v${expected}`), sha)
    assert.equal(await f.origin('branch', '--list', releaseBranch), '')
    assert.equal(await f.git('rev-parse', 'HEAD'), sha)
    assert.equal(await f.git('rev-parse', 'HEAD^'), f.initial)
    assert.equal(await f.git('status', '--porcelain'), '')
    assert.equal(await f.git('log', '-1', '--format=%s'), `v${expected}`)
    assert.deepEqual(f.state.events, ['prepare', 'dispatch stage', 'stage', 'approve', 'promote', 'release'])
    assert.ok(!f.state.reports.includes('Waiting for the npm registry to reflect the new version…'))
    assert.equal((await f.dependencies.package()).publishConfig?.tag, args.slice(2)[0])
    assert.equal(f.state.releases[0], `release create v${expected} --verify-tag --title v${expected} --generate-notes ${expected.includes('-') ? '--prerelease ' : ''}--latest${args.length > 1 ? '=false' : ''}`)
  })
}

test('bare invocation shows usage without prompting when no release is pending', async t => {
  const f = await fixture(t)
  await f.release()
  assert.equal(f.state.reports.at(-1), usage)
  assert.deepEqual(f.state.prompts, [])
  assert.deepEqual(f.state.events, [])
})

test('bare invocation resumes a pending prerelease without repeating the version or tag', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('2.0.0-beta.1', '--tag', 'beta'), /approval interrupted/)
  f.state.approvalFailure = false
  await f.release()
  assert.equal(f.state.stageRuns, 1)
  assert.equal(f.state.version, '2.0.0-beta.1')
  assert.equal((await f.dependencies.package()).publishConfig?.tag, 'beta')
  assert.deepEqual(f.state.approvals, ['ci-stage'])
})

test('first publication preserves the bootstrap through approval and resumes interrupted cleanup', async t => {
  const f = await fixture(t, false)
  f.state.versions = []
  f.state.trusted = false
  f.state.rejectFailure = true
  await assert.rejects(f.release('major'), /rejection interrupted/)
  assert.deepEqual(f.state.events, ['bootstrap', 'trust', 'prepare', 'dispatch stage', 'stage', 'approve', 'promote'])
  assert.equal(await f.git('log', '-1', '--format=%s'), 'add npm staging workflow')
  assert.equal((await f.dependencies.package()).version, '1.2.3')
  assert.equal(f.state.stages[0].id, 'temporary')
  assert.equal(await f.origin('rev-parse', releaseBranch), f.state.sha)
  f.state.rejectFailure = false
  await f.release('current')
  assert.deepEqual(f.state.events.slice(-2), ['reject bootstrap', 'release'])
  assert.equal(f.state.prepareRuns, 1)
  assert.equal(f.state.stageRuns, 1)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
  assert.equal(await f.git('config', '--local', '--default', '', '--get', 'jibidi.bootstrap'), '')
  assert.equal(await f.git('rev-parse', 'HEAD'), f.state.sha)
})

test('GitHub and cleanup finish before waiting for npm to list the published version', async t => {
  const f = await fixture(t)
  let waits = 0
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'view' && f.state.approvals.length) {
      assert.equal(f.state.releases.length, 1)
      assert.equal(await f.origin('branch', '--list', releaseBranch), '')
      assert.ok(f.state.reports.includes('Release complete: example-package@1.2.4'))
      if (waits < 3) return '["1.2.3"]'
    }
    return f.run(file, args)
  }
  f.dependencies.sleep = async ms => {
    assert.equal(ms, 2000)
    assert.ok(++waits <= 3)
  }
  await f.release('patch')
  assert.equal(waits, 3)
  assert.deepEqual(f.state.reports.slice(-4), [
    'Release complete: example-package@1.2.4',
    'GitHub: https://example.test/release',
    'Waiting for the npm registry to reflect the new version…',
    'Available on npm: https://www.npmjs.com/package/example-package/v/1.2.4',
  ])
})

test('registry errors after approval surface after GitHub completion without approving again', async t => {
  const f = await fixture(t)
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'view' && f.state.approvals.length) throw new Error('registry unavailable')
    return f.run(file, args)
  }
  await assert.rejects(f.release('patch'), /registry unavailable/)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
  assert.equal(await f.origin('rev-parse', 'main'), f.state.sha)
  assert.equal(await f.origin('rev-parse', 'v1.2.4'), f.state.sha)
  assert.equal(f.state.releases.length, 1)
  f.dependencies.run = f.run
  await f.release('current')
  assert.deepEqual(f.state.approvals, ['ci-stage'])
})

for (const outcome of ['staged', 'failed', 'replaced'] as const) {
  test(`npm validation: ${outcome}`, async t => {
    const f = await fixture(t)
    let polls = 0
    f.dependencies.run = async (file, args) => {
      if (file === 'npm' && args[0] === 'stage' && args[1] === 'list' && f.state.staged) {
        const stage = f.entry('ci-stage', '1.2.4')
        if (++polls <= 61) stage.status = 'validating'
        else if (outcome === 'replaced') stage.id = 'replacement'
        else stage.status = outcome
        return JSON.stringify([stage])
      }
      return f.run(file, args)
    }
    f.dependencies.sleep = async ms => {
      if (!polls) return
      assert.equal(ms, 2000)
      assert.ok(f.state.reports.some(message => message.includes('Waiting for npm to validate example-package@1.2.4')))
      assert.deepEqual(f.state.approvals, [])
      assert.ok(polls <= 61)
    }
    if (outcome === 'staged') {
      await f.release('patch')
      assert.deepEqual(f.state.approvals, ['ci-stage'])
    } else {
      await assert.rejects(f.release('patch'), outcome === 'failed' ? /status.*failed/ : /Stage ID changed/)
      assert.deepEqual(f.state.approvals, [])
    }
    assert.equal(polls, 62)
  })
}

for (const scenario of ['matching publisher', 'no publishers', 'lost capture'] as const) {
  test(`interactive trust lookup after EOTP: ${scenario}`, async t => {
    const f = await fixture(t)
    f.state.trusted = scenario === 'matching publisher'
    f.dependencies.run = async (file, args) => {
      if (file === 'npm' && args[0] === 'trust') {
        throw Object.assign(new Error('Authentication required'), { stderr: 'npm error code EOTP\n' })
      }
      return f.run(file, args)
    }
    f.dependencies.captureTrust = args => {
      assert.deepEqual(args, ['trust', 'list', 'example-package', '--json'])
      if (scenario === 'lost capture') return ''
      if (scenario === 'no publishers') return '[]'
      return JSON.stringify(['{"type":"gitlab"}', '{"type":"github","repository":"owner/project","file":"publish.yml","permissions":["createStagedPackage"]}'])
    }
    if (scenario === 'lost capture') {
      await assert.rejects(f.release('patch'), /Could not capture npm trust list/)
      assert.deepEqual(f.state.events, [])
    } else {
      await f.release('patch')
      assert.equal(f.state.events.includes('trust'), scenario === 'no publishers')
    }
  })
}

test('a saved bootstrap retries interactive trust without listing publishers or registering twice', async t => {
  const f = await fixture(t)
  f.state.versions = ['0.0.0-stage']
  f.state.trusted = false
  f.state.stages.push(f.entry('temporary', '0.0.0-bootstrap'))
  await f.git('config', '--local', 'jibidi.bootstrap', JSON.stringify({ name: 'example-package', version: '2.0.0', id: 'temporary' }))
  const interactive = f.dependencies.interactiveNpm
  f.dependencies.interactiveNpm = args => {
    assert.equal(args[0], 'trust')
    throw new Error('2FA cancelled')
  }
  f.dependencies.run = async (file, args) => {
    if (file === 'npm' && args[0] === 'trust') assert.fail('Noninteractive trust lookup requires a TTY')
    if (file === 'gh' && args[0] === 'api') throw new Error('dispatch interrupted')
    return f.run(file, args)
  }
  await assert.rejects(f.release('major'), /2FA cancelled/)
  assert.equal(await f.git('config', '--local', '--default', '', '--get', 'jibidi.publisher'), '')
  f.dependencies.interactiveNpm = interactive
  await assert.rejects(f.release('major'), /dispatch interrupted/)
  await assert.rejects(f.release('current'), /dispatch interrupted/)
  assert.deepEqual(f.state.events, ['trust'])
  assert.equal(f.state.stages[0].id, 'temporary')
})

test('failed staging leaves main and the tag untouched; current retries against the prepared SHA', async t => {
  const f = await fixture(t)
  f.state.stageFailure = true
  await assert.rejects(f.release('patch'), /failed in CI/)
  assert.equal(await f.git('rev-parse', 'HEAD'), f.initial)
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.equal(await f.origin('tag', '--list'), '')
  assert.equal(await f.origin('rev-parse', releaseBranch), f.state.sha)
  f.state.stageFailure = false
  await f.release('current')
  assert.match(f.state.reports.join('\n'), /GitHub Actions did not finish staging successfully/)
  assert.equal(f.state.prepareRuns, 1)
  assert.equal(f.state.stageRuns, 2)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
})

for (const race of ['main', 'tag']) {
  test(`actual workflow push: a competing ${race} update after approval prevents promotion`, async t => {
    const f = await fixture(t)
    f.state.race = race
    await assert.rejects(f.release('patch'), /stale info|rejected|atomic push failed/)
    assert.deepEqual(f.state.approvals, ['ci-stage'])
    assert.equal(await f.origin('rev-parse', releaseBranch), f.state.sha)
    assert.equal(await f.git('rev-parse', 'HEAD'), f.initial)
    if (race === 'main') {
      assert.equal(await f.origin('log', '-1', '--format=%s', 'main'), 'concurrent push')
      assert.equal(await f.origin('tag', '--list'), '')
    } else {
      assert.equal(await f.origin('rev-parse', 'main'), f.initial)
      assert.equal(await f.origin('rev-parse', 'v1.2.4'), f.initial)
    }
  })
}

test('published release recovery rebases local work only with consent and keeps it out of the tag', async t => {
  const f = await fixture(t)
  f.state.promotionFailure = true
  await assert.rejects(f.release('patch'), /failed in CI/)
  f.state.promotionFailure = false
  for (const file of ['first', 'second']) {
    await writeFile(join(f.checkout, file), file)
    await f.git('add', file)
    await f.git('commit', '-m', file)
  }
  const local = await f.git('rev-parse', 'HEAD')
  f.dependencies.confirm = async message => assert.fail(`Unexpected confirmation: ${message}`)
  f.dependencies.choose = async choices => {
    assert.equal(choices[0].label, 'Finish the release and rebase your 2 local commits')
    return 'exit'
  }
  await f.release()
  assert.equal(await f.git('rev-parse', 'HEAD'), local)
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.equal(await f.origin('tag', '--list'), '')
  assert.equal(await f.origin('rev-parse', releaseBranch), f.state.sha)
  f.dependencies.choose = async () => 'resume'
  await f.release()
  assert.equal(await f.git('rev-parse', 'HEAD^^'), f.state.sha)
  assert.equal(await f.git('log', '-2', '--format=%s'), 'second\nfirst')
  assert.equal(await f.git('diff', '--name-only', local, 'HEAD'), 'package.json')
  assert.equal(await f.origin('rev-parse', 'main'), f.state.sha)
  assert.equal(await f.origin('rev-parse', 'v1.2.4'), f.state.sha)
  assert.equal(await f.origin('branch', '--list', releaseBranch), '')
  assert.deepEqual(f.state.approvals, ['ci-stage'])
  assert.equal(f.state.releases.length, 1)
})

test('a rebase conflict stops recovery before GitHub changes and can be aborted', async t => {
  const f = await fixture(t)
  f.state.promotionFailure = true
  await assert.rejects(f.release('patch'), /failed in CI/)
  f.state.promotionFailure = false
  await writeFile(join(f.checkout, 'package.json'), JSON.stringify({ name: 'example-package', version: '1.2.3', description: 'local edit' }))
  await f.git('commit', '-am', 'local metadata')
  const local = await f.git('rev-parse', 'HEAD')
  await assert.rejects(f.release(), /could not apply|CONFLICT/i)
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.equal(await f.origin('tag', '--list'), '')
  assert.equal(await f.origin('rev-parse', releaseBranch), f.state.sha)
  await f.git('rebase', '--abort')
  assert.equal(await f.git('rev-parse', 'HEAD'), local)
})

test('failed promotion retries after publication without restaging or approving again', async t => {
  const f = await fixture(t)
  f.state.promotionFailure = true
  await assert.rejects(f.release('patch'), /failed in CI/)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.equal(await f.origin('tag', '--list'), '')
  f.state.promotionFailure = false
  await f.release('patch')
  assert.deepEqual(f.state.events.slice(-3), ['promote', 'promote', 'release'])
  assert.equal(await f.origin('rev-parse', 'main'), f.state.sha)
  assert.equal(f.state.stageRuns, 1)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
})

test('interrupted approval resumes without changing history, staging again or repeating the bump', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  assert.equal(await f.origin('tag', '--list'), '')
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.equal(await f.git('rev-parse', 'HEAD'), f.initial)
  await assert.rejects(f.release('3.0.0'), /pending release/)
  f.state.approvalFailure = false
  await f.release('patch')
  assert.equal(f.state.prepareRuns, 1)
  assert.equal(f.state.stageRuns, 1)
  assert.equal(await f.git('rev-parse', 'HEAD'), f.state.sha)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
})

test('a rejected stage can be staged again from the same commit before tagging', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  const prepared = await f.origin('rev-parse', releaseBranch)
  assert.equal(await f.origin('tag', '--list'), '')
  f.state.stages = []
  f.state.approvalFailure = false
  await f.release('current')
  assert.equal(f.state.stageRuns, 2)
  assert.equal(await f.origin('rev-parse', 'v1.2.4'), prepared)
})

test('recovery restarts from updated source when main has moved since staging', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  const old = f.state.sha
  await f.git('commit', '--allow-empty', '-m', 'remote fix')
  await f.git('push', 'origin', 'main')
  await writeFile(join(f.checkout, 'fix'), 'local fix')
  await f.git('add', 'fix')
  await f.git('commit', '-m', 'local fix')
  const fixed = await f.git('rev-parse', 'HEAD')
  f.dependencies.choose = async choices => {
    assert.deepEqual(choices.map(choice => choice.action), ['restart', 'cancel', 'exit'])
    const explanation = f.state.reports.join('\n')
    assert.match(explanation, /staged package excludes 2 commits from local main/)
    assert.match(explanation, /staged package excludes 1 commit from origin\/main/)
    assert.match(explanation, /Local main is 1 commit ahead of origin\/main/)
    return 'restart'
  }
  f.dependencies.confirm = async prompt => {
    if (prompt.includes('Proceed?')) {
      assert.deepEqual(f.state.reports.slice(-3), [
        'Cancel the current release and start a new one?',
        'The staged package will be discarded.',
        'A new release of example-package@1.2.4 will use your local main.',
      ])
    }
    return true
  }
  f.state.approvalFailure = false
  await f.release('patch')
  assert.equal(await f.origin('show', 'v1.2.4:fix'), 'local fix')
  assert.equal(await f.origin('rev-parse', 'main^'), fixed)
  assert.equal(JSON.parse(await f.origin('show', 'main^:package.json')).version, '1.2.3')
  assert.notEqual(f.state.sha, old)
  assert.deepEqual(f.state.events.slice(-7), ['reject release', 'prepare', 'dispatch stage', 'stage', 'approve', 'promote', 'release'])
})

test('recovery explains unpushed commits once before asking whether to publish or start over', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  await f.git('commit', '--allow-empty', '-m', 'unpublished change')
  f.dependencies.choose = async choices => {
    assert.deepEqual(choices.map(choice => choice.action), ['resume', 'restart', 'cancel', 'exit'])
    const explanation = f.state.reports.join('\n')
    assert.match(explanation, /Unfinished release: example-package@1\.2\.4\nAwaiting approval on npm\./)
    assert.match(explanation, /staged package matches origin\/main but excludes\s+1 commit from your local main/)
    assert.equal(explanation.match(/1 commit/g)?.length, 1)
    assert.deepEqual(explanation.match(/git log .*/g), ['git log --oneline origin/main..HEAD'])
    assert.equal(choices[0].label, 'Publish the staged package and rebase your 1 local commit')
    assert.equal(choices[1].label, 'Cancel this release and start a new one from local main')
    assert.doesNotMatch(explanation, /unpublished change/)
    return 'exit'
  }
  await f.release('patch')
})

test('recovery counts both sides of divergent source histories without counting the version bump', async t => {
  const f = await fixture(t)
  await f.git('commit', '--allow-empty', '-m', 'staged only')
  await f.git('push', 'origin', 'main')
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  await f.git('checkout', '-B', 'main', f.initial)
  await f.git('commit', '--allow-empty', '-m', 'replacement')
  await f.git('commit', '--allow-empty', '-m', 'second replacement')
  await f.git('push', '--force-with-lease', 'origin', 'main')
  f.dependencies.choose = async choices => {
    assert.deepEqual(choices.map(choice => choice.action), ['restart', 'cancel', 'exit'])
    const explanation = f.state.reports.join('\n')
    assert.match(explanation, /staged package includes 1 commit missing from both local main and origin\/main/)
    assert.match(explanation, /staged package excludes 2 commits from both local main and origin\/main/)
    assert.match(explanation, /git log --left-right --oneline [a-f0-9]+\.\.\.HEAD/)
    return 'exit'
  }
  await f.release('patch')
})

test('validation recovery explains the wait rather than promising immediate approval', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  f.state.stages[0].status = 'validating'
  f.dependencies.choose = async choices => {
    assert.match(f.state.reports.join('\n'), /npm is checking example-package@1.2.4/)
    assert.match(choices[0].label, /Wait for npm validation/)
    return 'exit'
  }
  await f.release('patch')
})

test('exit and declined cancellation leave the pending stage and release branch intact', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  f.dependencies.choose = async choices => {
    assert.deepEqual(choices.map(choice => choice.action), ['resume', 'cancel', 'exit'])
    assert.match(f.state.reports.join('\n'), /staged package matches both local main and origin\/main/)
    assert.doesNotMatch(f.state.reports.join('\n'), /git log/)
    return 'exit'
  }
  await f.release('patch')
  f.dependencies.choose = async () => 'cancel'
  f.dependencies.confirm = async () => false
  await f.release('patch')
  assert.equal(await f.origin('rev-parse', releaseBranch), f.state.sha)
  assert.equal(f.state.stages[0].id, 'ci-stage')
  f.dependencies.confirm = async () => true
  await f.release('patch')
  assert.equal(await f.origin('branch', '--list', releaseBranch), '')
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.deepEqual(f.state.stages, [])
})

test('cancellation stops if npm publishes while the user is deciding', async t => {
  const f = await fixture(t)
  f.state.approvalFailure = true
  await assert.rejects(f.release('patch'), /approval interrupted/)
  f.dependencies.choose = async () => 'cancel'
  f.dependencies.confirm = async () => { f.state.versions.push(f.state.version); return true }
  await assert.rejects(f.release('patch'), /publication changed/)
  assert.equal(await f.origin('rev-parse', releaseBranch), f.state.sha)
  assert.equal(f.state.stages[0].id, 'ci-stage')
})

test('a published release only offers completion or exit', async t => {
  const f = await fixture(t)
  f.state.promotionFailure = true
  await assert.rejects(f.release('patch'), /failed in CI/)
  f.dependencies.choose = async choices => {
    assert.deepEqual(choices.map(choice => choice.action), ['resume', 'exit'])
    assert.match(f.state.reports.join('\n'), /already published on npm/)
    assert.match(f.state.reports.join('\n'), /GitHub still needs to update main and create the tag v1\.2\.4/)
    return 'exit'
  }
  await f.release('patch')
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
})

test('a run for the wrong commit is never approved', async t => {
  const f = await fixture(t)
  f.state.runSha = 'wrong'
  await assert.rejects(f.release('patch'), /does not identify/)
  assert.deepEqual(f.state.approvals, [])
})

test('missing artifact and mismatched stage ID both prevent approval', async t => {
  const f = await fixture(t)
  const download = f.dependencies.stageId
  f.dependencies.stageId = async () => { throw new Error('artifact unavailable') }
  await assert.rejects(f.release('patch'), /artifact unavailable/)
  f.dependencies.stageId = download
  f.state.artifact = 'different'
  await assert.rejects(f.release('current'), /No matching workflow artifact/)
  assert.deepEqual(f.state.approvals, [])
})

test('refuses approval if the remote tag changed after staging', async t => {
  const f = await fixture(t)
  f.dependencies.stageId = async () => {
    await f.origin('update-ref', 'refs/tags/v1.2.4', f.initial)
    return 'ci-stage'
  }
  await assert.rejects(f.release('patch'), /Origin tag v1.2.4 already exists/)
  assert.deepEqual(f.state.approvals, [])
})

test('bare invocation can finish the missing GitHub release page after branch cleanup', async t => {
  const f = await fixture(t)
  f.state.releaseFailure = true
  await assert.rejects(f.release('patch'), /GitHub release creation failed/)
  assert.equal(await f.origin('branch', '--list', releaseBranch), '')
  const refs = await f.origin('show-ref')
  const events = [...f.state.events]
  f.state.releaseFailure = false
  f.dependencies.confirm = async message => assert.fail(`Unexpected confirmation: ${message}`)
  f.dependencies.choose = async choices => {
    assert.match(f.state.reports.at(-1), /Only the GitHub release page is missing/)
    assert.deepEqual(choices.map(choice => choice.action), ['resume', 'exit'])
    return 'exit'
  }
  await f.release()
  assert.deepEqual(f.state.events, events)
  f.dependencies.choose = async () => 'resume'
  await f.release()
  assert.deepEqual(f.state.events, [...events, 'release'])
  assert.equal(await f.origin('show-ref'), refs)
  f.dependencies.choose = async () => assert.fail('Release is already complete')
  await f.release()
  assert.equal(f.state.reports.at(-1), usage)
})

test('published release recovery never re-stages or recreates a missing tag', async t => {
  const f = await fixture(t)
  f.state.releaseFailure = true
  await assert.rejects(f.release('patch'), /Retry only the GitHub release:\ngh release create v1.2.4/)
  f.state.releaseFailure = false
  f.dependencies.confirm = async () => false
  await assert.rejects(f.release('current'), /Release cancelled/)
  assert.equal(f.state.releases.length, 0)
  f.dependencies.confirm = async () => true
  await f.release('current')
  await f.release('current')
  assert.equal(f.state.releases.length, 1)
  await f.origin('update-ref', '-d', 'refs/tags/v1.2.4')
  await assert.rejects(f.release('current'), /already published.*not on origin/)
  assert.equal(f.state.stageRuns, 1)
  assert.deepEqual(f.state.approvals, ['ci-stage'])
})

test('local preflight refuses an existing stage, malformed listing, and an unrelated remote tag', async t => {
  const f = await fixture(t)
  f.state.stages.push(f.entry('unknown', '1.2.4'))
  await assert.rejects(f.release('patch'), /already staged/)
  for (const listing of ['{}', '[{"version":"1.2.4"}]']) {
    f.dependencies.run = async (file, args) => file === 'npm' && args[0] === 'stage' ? listing : f.run(file, args)
    await assert.rejects(f.release('patch'), /stage list/)
  }
  await f.origin('update-ref', 'refs/tags/v1.2.4', f.initial)
  await assert.rejects(f.release('patch'), /already identifies/)
  assert.deepEqual(f.state.events, [])
})

test('does not bootstrap on authentication, network or malformed registry responses', async t => {
  const f = await fixture(t)
  for (const failure of [Object.assign(new Error('unauthorized'), { stdout: '{"error":{"code":"E401"}}' }), Object.assign(new Error('network'), { stdout: '' }), new Error('offline')]) {
    f.dependencies.run = async (file, args) => {
      if (file === 'npm' && args[0] === 'view') throw failure
      return f.run(file, args)
    }
    await assert.rejects(f.release('patch'), error => error === failure)
  }
  f.dependencies.run = async (file, args) => file === 'npm' && args[0] === 'view' ? '{}' : f.run(file, args)
  await assert.rejects(f.release('patch'), /Unexpected npm versions response/)
  assert.deepEqual(f.state.events, [])
})

test('validation and cancellation leave both repositories unchanged', async t => {
  const f = await fixture(t)
  await assert.rejects(f.release('1.3.0-beta'), /requires --tag/)
  f.dependencies.run = async (file, args) => file === 'npm' && args[0] === '--version' ? '11.14.0' : f.run(file, args)
  await assert.rejects(f.release('patch'), /npm 11.15/)
  f.dependencies.run = f.run
  f.dependencies.confirm = async () => false
  await assert.rejects(f.release('patch'), /cancelled/)
  await f.git('checkout', '--detach')
  await assert.rejects(f.release('patch'), /Detached HEAD/)
  await f.git('checkout', '-b', 'feature')
  await assert.rejects(f.release('patch'), /Switch to main/)
  await f.git('checkout', 'main')
  await writeFile(join(f.checkout, 'dirty'), 'unfinished')
  await assert.rejects(f.release('patch'), /Uncommitted changes/)
  assert.equal(await f.git('rev-parse', 'HEAD'), f.initial)
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.deepEqual(f.state.events, [])
})

test('unpushed source work requires separate confirmation before preparation', async t => {
  const f = await fixture(t)
  await f.git('commit', '--allow-empty', '-m', 'work')
  f.dependencies.confirm = async message => !message.includes('not on origin/main')
  await assert.rejects(f.release('patch'), /cancelled/)
  assert.equal(await f.origin('rev-parse', 'main'), f.initial)
  assert.deepEqual(f.state.events, [])
})

test('packed npm bin runs through its installed symlink and uses the caller repository', async t => {
  const f = await fixture(t)
  const root = fileURLToPath(new URL('.', import.meta.url))
  const source = join(f.root, 'source')
  const excluded = new Set(['.git', 'dist', 'node_modules', 'test-fixtures/node_modules'].map(name => join(root, name)))
  await cp(root, source, { recursive: true, filter: path => !excluded.has(path) })
  for (const path of ['node_modules', 'test-fixtures/node_modules']) {
    await symlink(join(root, path), join(source, path), 'junction')
  }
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
  for (const args of [['-h'], ['--help']]) {
    const help = await exec(bin, args, { cwd: consumer })
    assert.equal(help.stdout.trim(), usage)
    assert.equal(help.stderr, '')
  }
  for (const args of [['bad'], ['patch', '--tag'], ['--help', 'patch']]) {
    await assert.rejects(exec(bin, args, { cwd: consumer }), { code: 1, stderr: /Usage:/ })
  }
  const nested = join(f.checkout, 'nested')
  await mkdir(nested)
  await writeFile(join(f.checkout, 'uncommitted.txt'), 'work in progress\n')
  await assert.rejects(exec(bin, [], { cwd: nested }), /Uncommitted changes/)
  await assert.rejects(exec(bin, ['current'], { cwd: nested }), /Uncommitted changes/)
  assert.equal(await f.git('rev-parse', 'HEAD'), f.initial)
})
