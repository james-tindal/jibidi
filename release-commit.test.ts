import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { generatedRelease, isAncestor, observeRemote, pushAtomically, relocateRelease, relocationPlan, releaseState } from './release-commit.ts'
import type { Run } from './release-commit.ts'

const exec = promisify(execFile)

async function sandbox(t: { after: (cleanup: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'release-commit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Release Test',
    GIT_AUTHOR_EMAIL: 'release@example.test',
    GIT_COMMITTER_NAME: 'Release Test',
    GIT_COMMITTER_EMAIL: 'release@example.test',
  }
  const remote = join(root, 'remote.git')
  const checkout = join(root, 'checkout')
  await exec('git', ['init', '--bare', '--initial-branch=main', remote], { env })
  await mkdir(checkout)
  const run: Run = async (file, args) => (await exec(file, args, { cwd: checkout, env, maxBuffer: 64 * 1024 * 1024 })).stdout
  await run('git', ['init', '--initial-branch=main'])
  await run('git', ['remote', 'add', 'origin', remote])
  await writeFile(join(checkout, 'package.json'), JSON.stringify({ name: 'example', version: '1.2.3' }) + '\n')
  await run('git', ['add', 'package.json'])
  await run('git', ['commit', '-m', 'initial'])
  await run('git', ['push', '-u', 'origin', 'main'])
  return { root, remote, checkout, run, env }
}

async function commitFile(run: Run, name: string, message = name) {
  await writeFile(join(await run('git', ['rev-parse', '--show-toplevel']).then(out => out.trim()), name), `${name}\n`)
  await run('git', ['add', name])
  await run('git', ['commit', '-m', message])
  return (await run('git', ['rev-parse', 'HEAD'])).trim()
}

async function generateRelease(run: Run, checkout: string, version: string) {
  await writeFile(join(checkout, 'package.json'), JSON.stringify({ name: 'example', version }) + '\n')
  await run('git', ['add', 'package.json'])
  await run('git', ['commit', '-m', `v${version}`])
  await run('git', ['tag', '-a', `v${version}`, '-m', `v${version}`])
  return (await run('git', ['rev-parse', 'HEAD'])).trim()
}

test('rejects an empty release commit whose version disagrees with package.json', async t => {
  const f = await sandbox(t)
  await f.run('git', ['commit', '--allow-empty', '-m', 'v1.2.4'])
  assert.equal(await generatedRelease(f.run, 'HEAD', '1.2.4'), undefined)
})

test('recognizes a version bump but rejects unrelated changes', async t => {
  const f = await sandbox(t)
  const sha = await generateRelease(f.run, f.checkout, '1.2.4')
  assert.deepEqual(await generatedRelease(f.run, 'HEAD', '1.2.4'), {
    sha,
    parent: (await f.run('git', ['rev-parse', 'HEAD^'])).trim(),
    version: '1.2.4',
  })
  await writeFile(join(f.checkout, 'extra.txt'), 'unrelated\n')
  await f.run('git', ['add', 'extra.txt'])
  await f.run('git', ['commit', '--amend', '--no-edit'])
  assert.equal(await generatedRelease(f.run, 'HEAD', '1.2.4'), undefined)
})

test('rejects a commit whose message is not exactly the release message', async t => {
  const f = await sandbox(t)
  await generateRelease(f.run, f.checkout, '1.2.4')
  await f.run('git', ['commit', '--amend', '-m', 'v1.2.4 with notes'])
  assert.equal(await generatedRelease(f.run, 'HEAD', '1.2.4'), undefined)
})

test('does not treat a merge that contains a release as a generated release', async t => {
  const f = await sandbox(t)
  await f.run('git', ['checkout', '-q', '-b', 'side'])
  await commitFile(f.run, 'side.txt')
  await f.run('git', ['checkout', '-q', 'main'])
  await generateRelease(f.run, f.checkout, '1.2.4')
  await f.run('git', ['merge', '--no-ff', '-m', 'v1.2.4', 'side'])
  assert.equal(await generatedRelease(f.run, 'HEAD', '1.2.4'), undefined)
})

test('lists HEAD and the origin tag as one candidate when they name the same commit', async t => {
  const f = await sandbox(t)
  const sha = await generateRelease(f.run, f.checkout, '1.2.4')
  await f.run('git', ['push', 'origin', 'main', 'refs/tags/v1.2.4'])
  const state = await releaseState(f.run, 'main', sha, '1.2.4')
  assert.equal(state.candidates.length, 1)
  assert.deepEqual(state.candidates[0].labels, ['HEAD', 'origin tag v1.2.4'])
  assert.equal(state.candidates[0].release?.sha, sha)
  assert.equal(state.remote.tag?.commit, sha)
})

test('reads the commit of an annotated origin tag, not the tag object', async t => {
  const f = await sandbox(t)
  const sha = await generateRelease(f.run, f.checkout, '1.2.4')
  await f.run('git', ['push', 'origin', 'refs/tags/v1.2.4'])
  const remote = await observeRemote(f.run, 'main', 'v1.2.4')
  assert.equal(remote.tag?.commit, sha)
  assert.notEqual(remote.tag?.object, sha)
  assert.equal(remote.tag?.object, (await f.run('git', ['rev-parse', 'refs/tags/v1.2.4'])).trim())
})

test('ignores a local tag that disagrees with origin', async t => {
  const f = await sandbox(t)
  const released = await generateRelease(f.run, f.checkout, '1.2.4')
  await f.run('git', ['push', 'origin', 'main', 'refs/tags/v1.2.4'])
  const moved = await commitFile(f.run, 'after.txt')
  await f.run('git', ['tag', '--force', '-a', 'v1.2.4', '-m', 'v1.2.4', moved])
  const state = await releaseState(f.run, 'main', moved, '1.2.4')
  assert.equal(state.candidates.length, 2)
  assert.deepEqual(state.candidates[0].labels, ['HEAD'])
  assert.equal(state.candidates[0].release, undefined)
  assert.deepEqual(state.candidates[1].labels, ['origin tag v1.2.4'])
  assert.equal(state.candidates[1].release?.sha, released)
})

test('fetches a release tagged on origin by another clone before reading it', async t => {
  const f = await sandbox(t)
  const other = join(f.root, 'other')
  await exec('git', ['clone', '-q', f.remote, other], { env: f.env })
  const otherRun: Run = async (file, args) => (await exec(file, args, { cwd: other, env: f.env })).stdout
  const sha = await generateRelease(otherRun, other, '1.2.4')
  await otherRun('git', ['push', 'origin', 'main', 'refs/tags/v1.2.4'])
  const state = await releaseState(f.run, 'main', (await f.run('git', ['rev-parse', 'HEAD'])).trim(), '1.2.4')
  const remoteCandidate = state.candidates.find(candidate => candidate.labels.includes('origin tag v1.2.4'))
  assert.equal(remoteCandidate?.sha, sha)
  assert.equal(remoteCandidate?.release?.version, '1.2.4')
})

test('reports ancestry without treating divergence as containment', async t => {
  const f = await sandbox(t)
  const base = (await f.run('git', ['rev-parse', 'HEAD'])).trim()
  const next = await commitFile(f.run, 'next.txt')
  assert.equal(await isAncestor(f.run, base, next), true)
  assert.equal(await isAncestor(f.run, next, base), false)
})

test('relocation plan counts replayed commits and rejects merges and non-ancestors', async t => {
  const f = await sandbox(t)
  const release = await generateRelease(f.run, f.checkout, '1.2.4')
  const after = await commitFile(f.run, 'after.txt')
  const releaseCommit = { sha: release, parent: (await f.run('git', ['rev-parse', `${release}^`])).trim(), version: '1.2.4' }
  assert.equal(await relocationPlan(f.run, releaseCommit, after), 1)
  await f.run('git', ['checkout', '-q', '-b', 'side', releaseCommit.parent])
  await commitFile(f.run, 'side.txt')
  await f.run('git', ['checkout', '-q', 'main'])
  await f.run('git', ['merge', '--no-ff', '-q', '-m', 'merge side', 'side'])
  await assert.rejects(relocationPlan(f.run, releaseCommit, (await f.run('git', ['rev-parse', 'HEAD'])).trim()), /merge commits/)
  await assert.rejects(relocationPlan(f.run, { ...releaseCommit, sha: after }, release), /not an ancestor/)
})

test('relocation moves the release commit to the top and keeps the file tree', async t => {
  const f = await sandbox(t)
  const release = await generateRelease(f.run, f.checkout, '1.2.4')
  await commitFile(f.run, 'first.txt', 'first work')
  const head = await commitFile(f.run, 'second.txt', 'second work')
  const tree = (await f.run('git', ['rev-parse', 'HEAD^{tree}'])).trim()
  const releaseCommit = { sha: release, parent: (await f.run('git', ['rev-parse', `${release}^`])).trim(), version: '1.2.4' }
  const moved = await relocateRelease(f.run, releaseCommit)
  assert.notEqual(moved, head)
  assert.equal((await f.run('git', ['rev-parse', 'HEAD^{tree}'])).trim(), tree)
  assert.equal((await f.run('git', ['log', '--format=%s', '-3'])).trim(), ['v1.2.4', 'second work', 'first work'].join('\n'))
  assert.equal(JSON.parse(await readFile(join(f.checkout, 'package.json'), 'utf8')).version, '1.2.4')
})

test('an atomic push with a stale branch lease moves neither the branch nor the tag', async t => {
  const f = await sandbox(t)
  const observed = (await f.run('git', ['rev-parse', 'HEAD'])).trim()
  const other = join(f.root, 'other')
  await exec('git', ['clone', '-q', f.remote, other], { env: f.env })
  const otherRun: Run = async (file, args) => (await exec(file, args, { cwd: other, env: f.env })).stdout
  await commitFile(otherRun, 'racer.txt')
  await otherRun('git', ['push', 'origin', 'main'])
  const racing = (await otherRun('git', ['rev-parse', 'HEAD'])).trim()
  const next = await commitFile(f.run, 'mine.txt')
  await f.run('git', ['tag', '-a', 'v1.2.4', '-m', 'v1.2.4'])
  await assert.rejects(pushAtomically(f.run, [
    { ref: 'refs/heads/main', source: 'HEAD', observed },
    { ref: 'refs/tags/v1.2.4', source: 'refs/tags/v1.2.4' },
  ]), /stale info|rejected/)
  assert.equal((await f.run('git', ['ls-remote', 'origin', 'refs/heads/main'])).split('\t')[0], racing)
  assert.equal((await f.run('git', ['ls-remote', 'origin', 'refs/tags/v1.2.4'])).trim(), '')
  assert.notEqual(next, racing)
})

test('an empty tag lease refuses to replace an existing origin tag', async t => {
  const f = await sandbox(t)
  await generateRelease(f.run, f.checkout, '1.2.4')
  await f.run('git', ['push', 'origin', 'refs/tags/v1.2.4'])
  const existing = (await f.run('git', ['ls-remote', 'origin', 'refs/tags/v1.2.4'])).split('\t')[0]
  const next = await commitFile(f.run, 'later.txt')
  await f.run('git', ['tag', '--force', '-a', 'v1.2.4', '-m', 'v1.2.4'])
  await assert.rejects(pushAtomically(f.run, [{ ref: 'refs/tags/v1.2.4', source: 'refs/tags/v1.2.4' }]), /stale info|rejected/)
  assert.equal((await f.run('git', ['ls-remote', 'origin', 'refs/tags/v1.2.4'])).split('\t')[0], existing)
  assert.notEqual(next, existing)
})

test('finds an untagged release at the remote branch tip after local work', async t => {
  const f = await sandbox(t)
  const sha = await generateRelease(f.run, f.checkout, '1.2.4')
  await f.run('git', ['push', 'origin', 'main'])
  const head = await commitFile(f.run, 'later.txt')
  const state = await releaseState(f.run, 'main', head, '1.2.4')
  assert.equal(state.candidates[1].release?.sha, sha)
  assert.deepEqual(state.candidates[1].labels, ['origin/main'])
})
