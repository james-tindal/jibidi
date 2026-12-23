import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { dispatch, prepareRelease, releaseBranch } from './release-commit.ts'
import type { Run } from './release-commit.ts'

const exec = promisify(execFile)

async function checkout(t: { after: (cleanup: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'jibidi-prepare-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'origin.git')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', npm_config_offline: 'true' }
  const run: Run = async (file, args) => (await exec(file, args, { cwd: root, env })).stdout
  const git = async (...args: string[]) => (await run('git', args)).trim()
  await git('init', '--bare', '--initial-branch=main', remote)
  await git('init', '--initial-branch=main')
  await git('remote', 'add', 'origin', remote)
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'example', version: '1.2.3', scripts: { version: 'exit 1' }, publishConfig: { tag: 'beta', access: 'public' } }))
  await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'])
  await git('add', 'package.json', 'package-lock.json')
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-m', 'source')
  await git('push', 'origin', 'main')
  const base = await git('rev-parse', 'HEAD')
  await git('checkout', '--detach', base)
  const origin = (...args: string[]) => git('--git-dir', remote, ...args)
  return { root, run, git, origin, base }
}

test('preparation commits only release metadata and dispatches the exact temporary branch SHA', async t => {
  const f = await checkout(t)
  await writeFile(join(f.root, 'untracked'), 'not release metadata')
  const run: Run = async (file, args) => {
    if (file !== 'gh') return f.run(file, args)
    const sha = await f.origin('rev-parse', releaseBranch)
    assert.equal(await f.origin('rev-parse', 'main'), f.base)
    assert.equal(await f.origin('tag', '--list'), '')
    assert.equal(await f.origin('rev-parse', `${sha}^`), f.base)
    assert.equal(await f.origin('show', '-s', '--format=%s', sha), 'v1.2.4')
    assert.deepEqual((await f.origin('ls-tree', '--name-only', sha)).split('\n'), ['package-lock.json', 'package.json'])
    const pkg = JSON.parse(await f.origin('show', `${sha}:package.json`))
    assert.equal(pkg.version, '1.2.4')
    assert.deepEqual(pkg.publishConfig, { access: 'public' })
    assert.equal(pkg.repository.url, 'git+https://github.com/owner/repo.git')
    const lock = JSON.parse(await f.origin('show', `${sha}:package-lock.json`))
    assert.equal(lock.version, '1.2.4')
    assert.equal(lock.packages[''].version, '1.2.4')
    assert.ok(args.includes(`ref=${releaseBranch}`))
    assert.ok(args.includes('inputs[phase]=stage'))
    assert.ok(args.includes(`inputs[sha]=${sha}`))
    return '{"workflow_run_id":42}'
  }
  assert.equal(await prepareRelease(run, f.base, '1.2.4', 'owner/repo'), 42)
})

test('preparation rejects a stale dispatch before changing the checkout', async t => {
  const f = await checkout(t)
  await assert.rejects(prepareRelease(f.run, 'stale', '1.2.4', 'owner/repo'), /source commit changed/)
  assert.equal(await f.git('rev-parse', 'HEAD'), f.base)
  assert.equal(await f.origin('branch', '--list', releaseBranch), '')
})

test('two preparations cannot replace an existing release branch', async t => {
  const f = await checkout(t)
  await f.git('push', 'origin', `HEAD:refs/heads/${releaseBranch}`)
  const run: Run = async (file, args) => {
    assert.notEqual(file, 'gh')
    return f.run(file, args)
  }
  await assert.rejects(prepareRelease(run, f.base, '2.0.0', 'owner/repo'), /stale info|rejected/)
  assert.equal(await f.origin('rev-parse', releaseBranch), f.base)
  assert.equal(await f.origin('rev-parse', 'main'), f.base)
})

test('a failed dispatch leaves the prepared prerelease available for retry, without tagging', async t => {
  const f = await checkout(t)
  const run: Run = async (file, args) => {
    if (file === 'gh') throw new Error('dispatch failed')
    return f.run(file, args)
  }
  await assert.rejects(prepareRelease(run, f.base, '2.0.0-rc.1', 'owner/repo', 'next'), /dispatch failed/)
  const pkg = JSON.parse(await f.origin('show', `${releaseBranch}:package.json`))
  assert.equal(pkg.version, '2.0.0-rc.1')
  assert.equal(pkg.publishConfig.tag, 'next')
  assert.equal(await f.origin('rev-parse', 'main'), f.base)
  assert.equal(await f.origin('tag', '--list'), '')
})

test('dispatch does not guess the run ID when GitHub returns no ID', async () => {
  await assert.rejects(dispatch(async () => '{}', 'prepare', 'sha', '1.2.3'), /No workflow run ID/)
})
