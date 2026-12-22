#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { isAncestor, observeRemote, pushAtomically, relocateRelease, relocationPlan, releaseState } from './release-commit.ts'
import type { Candidate, ReleaseCommit, ReleaseState, Run } from './release-commit.ts'

const exec = promisify(execFile)

type Package = { name: string; version: string; repository?: string | { url?: string }; publishConfig?: { tag?: string } }
type Dependencies = {
  run: Run
  confirm: (message: string) => Promise<boolean>
  choose: (message: string, options: string[]) => Promise<number | undefined>
  report: (message: string) => void
  sleep: (milliseconds: number) => Promise<void>
  interactiveNpm: (args: string[]) => void
  approve: (id: string) => void
  installWorkflow: () => Promise<void>
  stageId: (runId: number) => Promise<string>
  package: () => Promise<Package>
}
type Workflow = {
  status: string
  conclusion: string | null
  url: string
  jobs: { name: string; steps: { name: string; status: string; conclusion: string | null }[] }[]
}
type Published = { sha: string; reconciled: boolean }
type PendingRelocation = { branch: string; version: string; head: string; sha: string; remote: ReleaseState['remote'] }

export const usage = `Usage:
  jibidi current|major|minor|patch|<version> [--tag <name>]`

const short = (sha: string) => sha.slice(0, 7)
const describe = (candidate: Candidate) => `${short(candidate.sha)} (${candidate.labels.join(', ')})`

function versionParts(version: string) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  if (!match || match.slice(1, 4).some(part => !Number.isSafeInteger(Number(part)))
    || match[4]?.split('.').some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) {
    throw new Error(`Invalid version: ${version}\n${usage}`)
  }
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4] !== undefined }
}

export function targetVersion(args: string[], current: string): string {
  if (args.length !== 1) throw new Error(usage)
  const [command] = args
  if (command === 'current') {
    versionParts(current)
    return current
  }
  if (!['major', 'minor', 'patch'].includes(command)) {
    versionParts(command)
    return command
  }
  const { numbers, prerelease } = versionParts(current)
  const index = ['major', 'minor', 'patch'].indexOf(command)
  // npm promotes an existing prerelease at the requested boundary without incrementing it.
  if (!prerelease || (index === 0 && (numbers[1] !== 0 || numbers[2] !== 0))
    || (index === 1 && numbers[2] !== 0)) numbers[index]++
  numbers.fill(0, index + 1)
  const target = numbers.join('.')
  versionParts(target)
  return target
}

export function releaseOptions(args: string[]) {
  if (args.length !== 1 && (args.length !== 3 || args[1] !== '--tag' || !args[2] || args[2].startsWith('-'))) {
    throw new Error(usage)
  }
  return { versionArgs: args.slice(0, 1), distTag: args[2] }
}

async function publishedVersions(run: Run, name: string): Promise<string[]> {
  let output: string
  try {
    output = await run('npm', ['view', name, 'versions', '--json'])
  } catch (error) {
    if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string') {
      let response: { error?: { code?: string } } | undefined
      try {
        response = JSON.parse(error.stdout)
      } catch {
        // A non-JSON command failure is not evidence that the package is unpublished.
        throw error
      }
      if (response?.error?.code === 'E404') return []
    }
    throw error
  }
  const versions: unknown = JSON.parse(output)
  if (typeof versions === 'string') return [versions]
  if (!Array.isArray(versions) || !versions.length || !versions.every(version => typeof version === 'string')) {
    throw new Error(`Unexpected npm versions response for ${name}.`)
  }
  return versions
}

export async function publish(args: string[], dependencies: Dependencies) {
  const { versionArgs, distTag } = releaseOptions(args)
  const current = await dependencies.package()
  let target = targetVersion(versionArgs, current.version)
  if (versionParts(target).prerelease && !distTag) {
    throw new Error(`Prerelease ${target} requires --tag <name>.\n${usage}`)
  }
  const { run, confirm } = dependencies
  const git = (...args: string[]) => run('git', args)
  const branch = (await git('branch', '--show-current')).trim()
  if (!branch) throw new Error('Detached HEAD. Switch to the release branch first.')
  const changes = (await git('status', '--porcelain')).trim()
  if (changes) throw new Error(`Uncommitted changes. Commit or resolve them before releasing:\n${changes}`)
  await run('gh', ['auth', 'status'])
  await run('npm', ['whoami'])
  const npmVersion = (await run('npm', ['--version'])).trim().split('.').map(Number)
  if (npmVersion[0] < 11 || (npmVersion[0] === 11 && npmVersion[1] < 15)) {
    throw new Error('Staged publishing requires npm 11.15.0 or later. Run npm install --global npm@latest.')
  }
  const versions = await publishedVersions(run, current.name)
  const pending = await readPendingRelocation(run)
  if (pending) {
    if (target !== pending.version) {
      if (!['major', 'minor', 'patch'].includes(versionArgs[0])) throw new Error(`Release ${pending.version} is pending. Resume it before publishing ${target}.`)
      if (!await confirm(`Continue pending version ${pending.version} instead of creating version ${target}?`)) throw new Error('Release cancelled. Nothing changed.')
    }
    await finishRelocation(pending, dependencies)
    if (versions.includes(pending.version)) return finishPublished(current.name, pending.version, dependencies)
    return publishStaged(current.name, pending.version, pending.branch, { sha: pending.sha, reconciled: true }, dependencies, versions.length === 0)
  }
  // A published version is never uploaded, retagged, or republished. Only its missing GitHub release is finished.
  if (versions.includes(target)) return finishPublished(current.name, target, dependencies)
  await git('fetch', '--no-tags', 'origin', 'main')
  const [behind, ahead] = (await git('rev-list', '--left-right', '--count', 'origin/main...HEAD')).trim().split(/\s+/).map(Number)
  const head = (await git('rev-parse', 'HEAD')).trim()
  if (behind) throw new Error(`HEAD is missing ${behind} commits from origin/main. Reconcile the branches before releasing.`)
  if (!versions.includes(current.version) && ['major', 'minor', 'patch'].includes(versionArgs[0])) {
    const pending = await releaseState(run, branch, head, current.version)
    if (pending.candidates.some(candidate => candidate.release)) {
      if (!await confirm(`Continue unpublished version ${current.version} instead of creating version ${target}?`)) {
        throw new Error('Release cancelled. Use an explicit version to start a different release.')
      }
      target = current.version
    }
  }
  if (versionParts(target).prerelease && !distTag) {
    throw new Error(`Prerelease ${target} requires --tag <name>.\n${usage}`)
  }
  const state = await releaseState(run, branch, head, target)
  const pendingRelease = state.remote.tag !== undefined || state.candidates.some(candidate => candidate.release)
  const result = pendingRelease
    ? await reconcile(state, head, target, distTag, dependencies)
    : await fresh({ state, head, current, target, ahead, distTag }, dependencies)
  await publishStaged(current.name, target, branch, result, dependencies, versions.length === 0)
}

const pendingPath = async (run: Run) => (await run('git', ['rev-parse', '--path-format=absolute', '--git-path', 'jibidi-pending-relocation.json'])).trim()

async function readPendingRelocation(run: Run): Promise<PendingRelocation | undefined> {
  try {
    return JSON.parse(await readFile(await pendingPath(run), 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function finishRelocation(pending: PendingRelocation, dependencies: Dependencies) {
  const { run } = dependencies
  const git = (...args: string[]) => run('git', args)
  const remote = await observeRemote(run, pending.branch, `v${pending.version}`)
  if (remote.branch !== pending.sha) {
    if (JSON.stringify(remote) !== JSON.stringify(pending.remote)) {
      throw new Error('The remote release does not match the pending relocation. No local refs changed.')
    }
    if ((await git('branch', '--show-current')).trim() !== pending.branch || (await git('rev-parse', 'HEAD')).trim() !== pending.head || (await git('status', '--porcelain')).trim()) {
      throw new Error('The checkout changed before the release push. Nothing pushed.')
    }
    if (!await dependencies.confirm(`Retry the prepared release push for v${pending.version}?`)) throw new Error('Release cancelled. Nothing changed.')
    if ((await git('branch', '--show-current')).trim() !== pending.branch || (await git('rev-parse', 'HEAD')).trim() !== pending.head || (await git('status', '--porcelain')).trim()) {
      throw new Error('The checkout changed during confirmation. Nothing pushed.')
    }
    await pushAtomically(run, [
      { ref: `refs/heads/${pending.branch}`, source: pending.sha, observed: remote.branch },
    ])
  }
  if ((await git('branch', '--show-current')).trim() !== pending.branch) throw new Error('The pending release belongs to another branch.')
  const head = (await git('rev-parse', 'HEAD')).trim()
  if (head !== pending.head && head !== pending.sha) throw new Error('The local branch changed after the release push. No local refs changed.')
  if ((await git('status', '--porcelain')).trim()) throw new Error('The checkout changed after the release push. No local refs changed.')
  if (head === pending.head) await git('update-ref', `refs/heads/${pending.branch}`, pending.sha, pending.head)
  await rm(await pendingPath(run))
}

async function reconcile(state: ReleaseState, head: string, target: string, distTag: string | undefined, dependencies: Dependencies): Promise<Published> {
  const { run, confirm, choose, report } = dependencies
  const git = (...args: string[]) => run('git', args)
  const current = await dependencies.package()
  if (current.version !== target) throw new Error(`package.json contains ${current.version}, not ${target}. Nothing changed.`)
  if (distTag !== undefined && distTag !== current.publishConfig?.tag) {
    throw new Error('The requested npm tag differs from the existing release commit. Nothing changed.')
  }
  const { tag } = state
  // Only generated version-bump commits can be published. Other candidates are shown so that mismatches are visible.
  const selectable = state.candidates.filter(candidate => candidate.release)
  if (selectable.length === 0) throw new Error(`Tag ${tag} does not identify a generated version-bump commit. Nothing changed.`)
  let source = selectable[0]
  if (state.candidates.length > 1) {
    const excluded = state.candidates.filter(candidate => !candidate.release).map(candidate => `\nNot selectable: ${describe(candidate)} is not a generated release.`)
    const index = await choose(`Several commits match ${tag}. Which commit should be published?${excluded.join('')}`, selectable.map(describe))
    if (index === undefined) throw new Error('Release cancelled. Nothing changed.')
    source = selectable[index]
  }
  const pushed = state.remote.branch !== undefined && await isAncestor(run, head, state.remote.branch)
  let relocation: ReleaseCommit | undefined
  let replayed = 0
  if (source.sha !== head && !pushed) {
    const unpushed = (await git('rev-list', '--count', `${state.remote.branch ?? 'origin/main'}..HEAD`)).trim()
    const choice = await choose(`HEAD has ${unpushed} unpushed commits. How should ${tag} be published?`, [
      `Push the unpushed commits and publish HEAD (moves release commit ${short(source.sha)} to HEAD)`,
      `Publish ${short(source.sha)} without pushing the unpushed commits`,
    ])
    if (choice === 0) {
      if (!source.release) throw new Error(`Commit ${short(source.sha)} is not a generated release. Nothing changed.`)
      relocation = source.release
      replayed = await relocationPlan(run, relocation, head)
    } else if (choice !== 1) {
      throw new Error('Release cancelled. Nothing changed.')
    }
  }
  const existingCommit = source.sha !== head && relocation === undefined
  if (existingCommit && (state.remote.branch === undefined || !await isAncestor(run, source.sha, state.remote.branch))) {
    throw new Error(`${short(source.sha)} is not on origin/${state.branch}. Publishing it alone would push unrelated commits. Nothing changed.`)
  }
  if (!existingCommit && relocation === undefined && state.remote.branch !== undefined && !await isAncestor(run, state.remote.branch, head)) {
    throw new Error(`origin/${state.branch} has commits that HEAD does not contain. Reconcile the branches before releasing. Nothing changed.`)
  }
  const finalSha = existingCommit ? source.sha : head
  const finalName = relocation ? 'the new HEAD' : short(finalSha)
  const moves = relocation !== undefined
  const pushBranch = moves || (!existingCommit && state.remote.branch !== head)
  if (state.remote.tag && (moves || state.remote.tag.commit !== finalSha)) {
    throw new Error(`Origin tag ${tag} already identifies ${short(state.remote.tag.commit)}. Nothing changed.`)
  }
  const mutations: string[] = []
  if (relocation) mutations.push(`Rewrite local ${state.branch}: move release commit ${short(relocation.sha)} to the top and replay ${replayed} commits with new hashes`)
  if (pushBranch) {
    mutations.push(state.remote.branch === undefined
      ? `Create origin/${state.branch} at ${finalName}`
      : `${moves ? 'Force-push' : 'Push'} origin/${state.branch} from ${short(state.remote.branch)} to ${finalName}, guarded by its observed value`)
  }
  if (mutations.length > 0 && !await confirm(`Publish ${tag} at ${finalName}? This will:\n${mutations.map(mutation => `- ${mutation}`).join('\n')}`)) {
    throw new Error('Release cancelled. Nothing changed.')
  }
  if ((await git('rev-parse', 'HEAD')).trim() !== head || (await git('status', '--porcelain')).trim()) {
    throw new Error('The repository changed during confirmation. Nothing rewritten, tagged, or pushed.')
  }
  if (relocation) {
    if (state.remote.branch && !await isAncestor(run, state.remote.branch, head)) {
      throw new Error(`origin/${state.branch} has commits that HEAD does not contain. Reconcile the branches before releasing. Nothing changed.`)
    }
    return relocateAndPush(state, head, relocation, dependencies)
  }
  if (pushBranch) {
    report(`Pushing ${state.branch}`)
    await pushAtomically(run, [{ ref: `refs/heads/${state.branch}`, source: finalSha, observed: state.remote.branch }])
  }
  return { sha: finalSha, reconciled: true }
}

async function relocateAndPush(state: ReleaseState, head: string, release: ReleaseCommit, dependencies: Dependencies): Promise<Published> {
  const { run, report } = dependencies
  const git = (...args: string[]) => run('git', args)
  const directory = await mkdtemp(join(tmpdir(), 'jibidi-release-'))
  let added = false
  try {
    await git('worktree', 'add', '--detach', directory, head)
    added = true
    const temporaryRun: Run = (file, args) => file === 'git' ? run('git', ['-C', directory, ...args]) : run(file, args)
    const sha = await relocateRelease(temporaryRun, release)
    if ((await git('rev-parse', 'HEAD')).trim() !== head || (await git('status', '--porcelain')).trim()) {
      throw new Error('The repository changed during preparation. Nothing pushed.')
    }
    const pending: PendingRelocation = { branch: state.branch, version: release.version, head, sha, remote: state.remote }
    await writeFile(await pendingPath(run), JSON.stringify(pending), { flag: 'wx' })
    report(`Pushing ${state.branch}`)
    try {
      await pushAtomically(run, [{ ref: `refs/heads/${state.branch}`, source: sha, observed: state.remote.branch }])
    } catch (error) {
      const remote = await observeRemote(run, state.branch, state.tag)
      if (JSON.stringify(remote) === JSON.stringify(state.remote)) await rm(await pendingPath(run))
      throw error
    }
    await finishRelocation(pending, dependencies)
    return { sha, reconciled: true }
  } finally {
    if (added) await git('worktree', 'remove', '--force', directory)
    await rm(directory, { recursive: true, force: true })
  }
}

async function fresh(
  { state, head, current, target, ahead, distTag }: { state: ReleaseState; head: string; current: Package; target: string; ahead: number; distTag: string | undefined },
  dependencies: Dependencies,
): Promise<Published> {
  const { run, confirm, report } = dependencies
  const git = (...args: string[]) => run('git', args)
  if (state.remote.branch !== undefined && !await isAncestor(run, state.remote.branch, head)) {
    throw new Error(`origin/${state.branch} has commits that HEAD does not contain. Reconcile the branches before releasing. Nothing changed.`)
  }
  if (state.branch !== 'main' && !await confirm(`You are on ${state.branch}, not main. Publish this branch to origin/${state.branch}?`)) {
    throw new Error('Release cancelled.')
  }
  if (ahead && !await confirm(`${ahead} commits are not on origin/main. Include them in this release?`)) {
    throw new Error('Release cancelled.')
  }
  if (!await confirm(`Publish version ${target}?`)) throw new Error('Release cancelled.')
  const workflowPath = '.github/workflows/publish.yml'
  const remoteWorkflow = (await git('ls-tree', 'origin/main', '--', workflowPath)).trim()
  if (!remoteWorkflow) {
    const localWorkflow = (await git('ls-tree', 'HEAD', '--', workflowPath)).trim()
    if (!localWorkflow) {
      report('Installing the staging workflow')
      await dependencies.installWorkflow()
      await git('add', '--', workflowPath)
      await git('commit', '-m', 'add npm staging workflow')
    } else {
      report('The staging workflow is committed locally and will be included in the release push')
    }
  }
  if (!current.repository || (typeof current.repository === 'object' && !current.repository.url)) {
    const repo = await githubOrigin(run)
    await run('npm', ['pkg', 'set', 'repository.type=git', `repository.url=git+https://github.com/${repo}.git`])
    // Keep the version commit independently recognisable on retries.
    await git('commit', '-m', 'add GitHub repository for npm provenance', '--', 'package.json')
  }
  report(`Preparing ${target}`)
  await run('npm', ['version', target, '--no-git-tag-version', ...(target === current.version ? ['--allow-same-version'] : [])])
  if (distTag !== undefined) {
    await run('npm', ['pkg', 'set', `publishConfig.tag=${distTag}`])
  } else if (current.publishConfig?.tag !== undefined) {
    await run('npm', ['pkg', 'delete', 'publishConfig.tag'])
  }
  await git('add', '--update')
  await git('commit', '--allow-empty', '-m', `v${target}`)
  const sha = (await git('rev-parse', 'HEAD')).trim()
  report(`Pushing ${state.branch}`)
  await pushAtomically(run, [
    { ref: `refs/heads/${state.branch}`, source: 'HEAD', observed: state.remote.branch },
  ])
  return { sha, reconciled: false }
}

async function finishPublished(name: string, version: string, dependencies: Dependencies) {
  const { run } = dependencies
  const tag = `v${version}`
  const remote = await observeRemote(run, undefined, tag)
  if (!remote.tag) {
    throw new Error(`${name}@${version} is already published on npm, but ${tag} is not on origin. Published versions are not tagged or retagged. Nothing changed.`)
  }
  const sha = remote.tag.commit
  const pkg: Package = JSON.parse(await run('git', ['show', `${sha}:package.json`]))
  if (pkg.version !== version) {
    throw new Error(`${tag} points to ${short(sha)}, whose package.json version is ${pkg.version}, not ${version}. Nothing changed.`)
  }
  await cleanupBootstrap(name, version, dependencies)
  await ensureGithubRelease(dependencies, name, version, sha, true)
}

async function githubOrigin(run: Run) {
  const origin = (await run('git', ['remote', 'get-url', 'origin'])).trim()
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(origin)
  if (!match) throw new Error('Expected origin to point to a GitHub repository.')
  return match[1]
}

async function ensureTrust(name: string, dependencies: Dependencies) {
  const { run, confirm, interactiveNpm } = dependencies
  const repo = await githubOrigin(run)
  const output = (await run('npm', ['trust', 'list', name, '--json'])).trim()
  // npm prints separate pretty-printed objects, not an array, for multiple publishers.
  const publishers = output ? JSON.parse(`[${output.replace(/}\s*\n\s*{/g, '},{')}]`).flat() : []
  if (publishers.some((p: { type: string; repository: string; file: string; environment?: string; permissions?: string[] }) =>
    p.type === 'github' && p.repository === repo && p.file === 'publish.yml' && !p.environment && p.permissions?.includes('createStagedPackage'))) return
  if (!await confirm(`Allow ${repo} (.github/workflows/publish.yml) to stage ${name} on npm?`)) throw new Error('Release cancelled.')
  interactiveNpm(['trust', 'github', name, '--repo', repo, '--file', 'publish.yml', '--allow-stage-publish', '--yes'])
}

async function listStages(run: Run, name: string) {
  const stages = JSON.parse(await run('npm', ['stage', 'list', name, '--json']))
  if (!Array.isArray(stages)) throw new Error('npm stage list did not return an array.')
  for (const stage of stages) {
    if (typeof stage?.id !== 'string' || !stage.id || typeof stage.version !== 'string' || typeof stage.packageName !== 'string') {
      throw new Error('Unexpected stage list entry. No approval attempted.')
    }
  }
  return stages.filter(stage => stage.packageName === name)
}

const bootstrapVersion = '0.0.0-bootstrap'

async function savedBootstrap(run: Run): Promise<{ name: string; version: string; id: string } | undefined> {
  const saved = (await run('git', ['config', '--local', '--default', '', '--get', 'jibidi.bootstrap'])).trim()
  return saved ? JSON.parse(saved) : undefined
}

async function cleanupBootstrap(name: string, version: string, dependencies: Dependencies) {
  const { run, interactiveNpm, report } = dependencies
  const bootstrap = await savedBootstrap(run)
  if (!bootstrap || bootstrap.name !== name || bootstrap.version !== version) return
  if (!(await publishedVersions(run, name)).includes(version)) {
    throw new Error(`npm has not confirmed publication of ${name}@${version}. Bootstrap left intact. Retry with jibidi ${version}.`)
  }
  const stage = (await listStages(run, name)).find(entry => entry.id === bootstrap.id)
  if (stage) {
    if (stage.version !== bootstrapVersion) throw new Error(`Unexpected version for bootstrap stage ${bootstrap.id}. Nothing rejected.`)
    report(`${name}@${version} is published. Rejecting only ${bootstrapVersion} (${bootstrap.id}). Complete npm's 2FA prompt.`)
    interactiveNpm(['stage', 'reject', bootstrap.id])
    if ((await listStages(run, name)).some(entry => entry.id === bootstrap.id)) {
      throw new Error(`Bootstrap stage ${bootstrap.id} is still present. Retry cleanup with jibidi ${version}.`)
    }
  }
  await run('git', ['config', '--local', '--unset', 'jibidi.bootstrap'])
}

async function prepareStages(name: string, version: string, missing: boolean, dependencies: Dependencies) {
  const { run, confirm, report } = dependencies
  const bootstrap = await savedBootstrap(run)
  if (bootstrap && (bootstrap.name !== name || bootstrap.version !== version)) {
    throw new Error(`Finish bootstrapping ${bootstrap.name}@${bootstrap.version} before releasing ${name}@${version}.`)
  }
  if (missing && !bootstrap) {
    if (version === bootstrapVersion) throw new Error(`${bootstrapVersion} is reserved for registering new packages.`)
    if (!await confirm(`Register ${name} on npm with a public 0.0.0-stage placeholder? Only ${bootstrapVersion} will be staged locally. GitHub Actions will stage ${version} with provenance.`)) {
      throw new Error('Release cancelled.')
    }
    const directory = await mkdtemp(join(tmpdir(), 'jibidi-bootstrap-'))
    try {
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: bootstrapVersion }))
      const result = JSON.parse(await run('npm', ['stage', 'publish', directory, '--tag', 'bootstrap', '--access', 'public', '--ignore-scripts', '--provenance=false', '--json']))
      const id = (result[name] ?? result).stageId
      if (typeof id !== 'string' || !id.trim()) throw new Error(`Missing bootstrap stage ID. Inspect npm stage list ${name} before retrying.`)
      report(`Temporary npm stage: ${id}. Do not approve it.`)
      await run('git', ['config', '--local', 'jibidi.bootstrap', JSON.stringify({ name, version, id })])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  const matches = (await listStages(run, name)).filter(stage => stage.version === version)
  if (!matches.length) await ensureTrust(name, dependencies)
  return matches
}

async function publishStaged(name: string, version: string, branch: string, published: Published, dependencies: Dependencies, missing: boolean) {
  const { run, report, sleep, approve } = dependencies
  const tag = `v${version}`
  const { sha } = published
  const previous = published.reconciled ? await workflowRuns(run, branch, sha) : []
  let id = previous[0]
  const prior = id === undefined ? undefined : await waitForWorkflow(id, dependencies)
  let retryTag = false
  const existing = await prepareStages(name, version, missing, dependencies)
  if (existing.length) {
    if (!published.reconciled) throw new Error(`${name}@${version} is already staged. No upload attempted.`)
    {
      const stageId = selectStage(existing, name, version)
      const runs: { databaseId: number; headSha: string }[] = JSON.parse(await run('gh', [
        'run', 'list', '--workflow', 'publish.yml', '--branch', branch, '--commit', sha,
        '--event', 'workflow_dispatch', '--status', 'success', '--limit', '1000', '--json', 'databaseId,headSha',
      ]))
      for (const candidate of runs) {
        if (candidate.headSha !== sha) continue
        if ((await dependencies.stageId(candidate.databaseId)).trim() !== stageId) continue
        report(`Approving ${name}@${version} (${stageId}). Complete npm's 2FA prompt.`)
        approve(stageId)
        await cleanupBootstrap(name, version, dependencies)
        report(`Published ${name}@${version}`)
        await ensureGithubRelease(dependencies, name, version, sha, false)
        return
      }
      retryTag = prior?.conclusion === 'failure' && prior.jobs.some(job =>
        job.name === 'tag' && job.steps.some(step => step.name === 'Tag staged release' && step.conclusion === 'failure')
      ) && (await dependencies.stageId(id)).trim() === stageId
      if (!retryTag) throw new Error(`No workflow at ${short(sha)} identifies staged ${name}@${version} (${stageId}). No approval attempted.`)
    }
  }
  if (!prior || prior.conclusion === 'success') {
    id = await dispatchWorkflow(run, sleep, report, branch, sha, previous)
  } else {
    const action = retryTag ? 'tag job' : 'publish action'
    if (!await dependencies.confirm(`Rerun failed ${action} ${id} for ${tag} at ${short(sha)}?`)) {
      throw new Error('Release cancelled. Nothing changed.')
    }
    const previousAttempt = Number((await run('gh', ['api', `repos/{owner}/{repo}/actions/runs/${id}`, '--jq', '.run_attempt'])).trim())
    await run('gh', ['run', 'rerun', String(id), ...(retryTag ? ['--failed'] : [])])
    let started = false
    for (let attempt = 0; attempt < 30; attempt++) {
      const nextAttempt = Number((await run('gh', ['api', `repos/{owner}/{repo}/actions/runs/${id}`, '--jq', '.run_attempt'])).trim())
      if (nextAttempt > previousAttempt) {
        started = true
        break
      }
      await sleep(2000)
    }
    if (!started) throw new Error(`The rerun of ${id} did not start within 60 seconds. Check ${prior.url}.`)
  }
  const workflow = await waitForWorkflow(id, dependencies)
  if (workflow.conclusion !== 'success') {
    const logs = await run('gh', ['run', 'view', String(id), '--log-failed'])
    throw new Error(`Staging workflow did not succeed. No approval attempted.\n${logs}`)
  }
  report(`Looking up staged ${name}@${version}`)
  const stageId = selectStage(await listStages(run, name), name, version)
  const workflowStageId = (await dependencies.stageId(id)).trim()
  if (!workflowStageId || workflowStageId !== stageId) {
    throw new Error(`Stage ID for ${name}@${version} does not match workflow ${id}. No approval attempted.`)
  }
  report(`Approving ${name}@${version} (${stageId}). Complete npm's 2FA prompt.`)
  approve(stageId)
  await cleanupBootstrap(name, version, dependencies)
  report(`Published ${name}@${version}`)
  await ensureGithubRelease(dependencies, name, version, sha, false)
}

async function waitForWorkflow(id: number, { run, report, sleep }: Dependencies) {
  for (;;) {
    const workflow: Workflow = JSON.parse(await run('gh', ['run', 'view', String(id), '--json', 'status,conclusion,url,jobs']))
    if (workflow.status === 'completed') {
      report(`${workflow.conclusion}: ${workflow.url}`)
      return workflow
    }
    const active = workflow.jobs.flatMap(job => job.steps
      .filter(step => step.status === 'in_progress')
      .map(step => `${job.name}: ${step.name}`))
    report(active.join(' | ') || workflow.status)
    await sleep(3000)
  }
}

async function workflowRuns(run: Run, branch: string, sha: string) {
  const runs: { databaseId: number; headSha: string }[] = JSON.parse(await run('gh', [
    'run', 'list', '--workflow', 'publish.yml', '--branch', branch, '--commit', sha,
    '--event', 'workflow_dispatch', '--limit', '20', '--json', 'databaseId,headSha',
  ]))
  return runs.filter(candidate => candidate.headSha === sha).map(candidate => candidate.databaseId)
}

async function dispatchWorkflow(run: Run, sleep: Dependencies['sleep'], report: Dependencies['report'], branch: string, sha: string, previous: number[]) {
  report(`Starting publish.yml at ${short(sha)}`)
  await run('gh', ['workflow', 'run', 'publish.yml', '--ref', branch, '-f', `sha=${sha}`])
  for (let attempt = 0; attempt < 30; attempt++) {
    const id = (await workflowRuns(run, branch, sha)).find(candidate => !previous.includes(candidate))
    if (id !== undefined) return id
    await sleep(2000)
  }
  throw new Error(`No workflow appeared for ${branch} at ${short(sha)} within 60 seconds. The commit is already pushed.`)
}

async function githubReleaseUrl(run: Run, tag: string): Promise<string | undefined> {
  try {
    const release: { url: string } = JSON.parse(await run('gh', ['release', 'view', tag, '--json', 'url']))
    return release.url
  } catch (error) {
    if (error instanceof Error && /release not found/i.test(error.message)) return undefined
    throw error
  }
}

// Idempotent: an existing GitHub release is reported and left unchanged.
async function ensureGithubRelease(dependencies: Dependencies, name: string, version: string, sha: string, confirmFirst: boolean) {
  const { run, confirm, report } = dependencies
  const tag = `v${version}`
  const existing = await githubReleaseUrl(run, tag)
  if (existing) {
    report(`GitHub release already exists: ${existing}`)
    return
  }
  if (confirmFirst && !await confirm(`${name}@${version} is already published on npm. Create GitHub release ${tag} at ${short(sha)}? No npm upload and no tag change.`)) {
    throw new Error('Release cancelled. Nothing changed.')
  }
  const pkg: Package = JSON.parse(await run('git', ['show', `${sha}:package.json`]))
  const npmTag = pkg.publishConfig?.tag ?? 'latest'
  const prerelease = versionParts(version).prerelease
  const releaseArgs = [
    'release', 'create', tag, '--verify-tag', '--title', tag, '--generate-notes',
    ...(prerelease ? ['--prerelease'] : []),
    !prerelease && npmTag === 'latest' ? '--latest' : '--latest=false',
  ]
  report(`Creating GitHub release ${tag}`)
  try {
    const url = await run('gh', releaseArgs)
    report(`GitHub release: ${url.trim()}`)
  } catch (error) {
    throw new Error(`${name}@${version} is published on npm, but GitHub release creation failed: ${error instanceof Error ? error.message : String(error)}\nRetry only the GitHub release:\ngh ${releaseArgs.join(' ')}`, { cause: error })
  }
}

export function selectStage(stages: unknown, name: string, version: string): string {
  if (!Array.isArray(stages)) throw new Error('npm stage list did not return an array.')
  const matches = stages.filter(stage => stage !== null && typeof stage === 'object'
    && stage.packageName === name && stage.version === version)
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one staged ${name}@${version}; found ${matches.length}. No approval attempted.`)
  }
  const { id, status } = matches[0]
  if (typeof id !== 'string' || !id || status !== 'staged') {
    throw new Error(`Invalid or non-staged entry for ${name}@${version}. No approval attempted.`)
  }
  return id
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 0 || (args.length === 1 && ['-h', '--help'].includes(args[0]))) {
    console.log(usage)
    return
  }
  // Validate argument shape before reading the package or contacting external services.
  targetVersion(releaseOptions(args).versionArgs, '0.0.0')
  const root = (await exec('git', ['rev-parse', '--show-toplevel'])).stdout.trim()
  process.chdir(root)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let previous = ''
  try {
    await publish(args, {
      run: async (file, args) => (await exec(file, args, { maxBuffer: 64 * 1024 * 1024 })).stdout,
      async stageId(runId) {
        const directory = await mkdtemp(join(tmpdir(), 'jibidi-stage-id-'))
        try {
          await exec('gh', ['run', 'download', String(runId), '--name', 'jibidi-stage-id', '--dir', directory])
          return await readFile(join(directory, 'jibidi-stage-id'), 'utf8')
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      },
      confirm: async message => /^(y|yes)$/i.test((await terminal.question(`${message} [y/N] `)).trim()),
      async choose(message, options) {
        console.log(message)
        options.forEach((option, index) => console.log(`  ${index + 1}. ${option}`))
        const answer = (await terminal.question('Choose a number, or press Enter to cancel: ')).trim()
        const index = Number(answer) - 1
        return Number.isInteger(index) && index >= 0 && index < options.length ? index : undefined
      },
      report(message) {
        if (message === previous) return
        previous = message
        console.log(message)
      },
      sleep: setTimeout,
      async installWorkflow() {
        await mkdir('.github/workflows', { recursive: true })
        await writeFile('.github/workflows/publish.yml', await readFile(new URL('./publish.yml', import.meta.url)))
      },
      package: async () => JSON.parse(await readFile('package.json', 'utf8')),
      interactiveNpm(args) {
        terminal.pause()
        const result = spawnSync('npm', args, { stdio: 'inherit' })
        terminal.resume()
        if (result.error) throw result.error
        if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed (${result.signal ?? result.status}).`)
      },
      approve(id) {
        terminal.close()
        const result = spawnSync('npm', ['stage', 'approve', id], { stdio: 'inherit' })
        if (result.error) throw result.error
        if (result.status !== 0) throw new Error(`npm approval failed (${result.signal ?? result.status}). Retry with npm stage approve ${id}.`)
      },
    })
  } finally {
    terminal.close()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
