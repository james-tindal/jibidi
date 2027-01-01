#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout } from 'node:timers/promises'
import { promisify, styleText } from 'node:util'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { dispatch, releaseBranch } from './release-commit.ts'
import type { Package, Run } from './release-commit.ts'

const exec = promisify(execFile)

type RecoveryAction = 'resume' | 'restart' | 'cancel' | 'exit'
type Choice = { action: RecoveryAction; label: string }

type Dependencies = {
  choose: (choices: Choice[]) => Promise<RecoveryAction>
  run: Run
  confirm: (message: string, defaultYes?: boolean) => Promise<boolean>
  report: (message: string, kind?: 'heading') => void
  sleep: (milliseconds: number) => Promise<void>
  interactiveNpm: (args: string[]) => void
  captureTrust: (args: string[]) => string | null
  installWorkflow: () => Promise<void>
  stageId: (runId: number) => Promise<string>
  package: () => Promise<Package>
}
type Workflow = {
  headSha: string
  headBranch: string
  status: string
  conclusion: string | null
  url: string
  jobs: { name: string; steps: { name: string; status: string }[] }[]
}
type Refs = { main: string; release?: string; tag?: string }

export const usage = `Usage:
  jibidi  (resume an unfinished release)
  jibidi current|major|minor|patch|<version> [--tag <name>]
  jibidi --help`

const short = (sha: string) => sha.slice(0, 7)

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

async function remoteRefs(run: Run, version: string): Promise<Refs> {
  const tag = `refs/tags/v${version}`
  const branch = `refs/heads/${releaseBranch}`
  const output = await run('git', ['ls-remote', 'origin', 'refs/heads/main', branch, tag, `${tag}^{}`])
  const refs = new Map<string, string>()
  for (const line of output.trim().split('\n')) {
    const [sha, ref] = line.split('\t')
    refs.set(ref, sha)
  }
  const main = refs.get('refs/heads/main')
  if (!main) throw new Error('Missing origin/main.')
  return { main, release: refs.get(branch), tag: refs.get(`${tag}^{}`) ?? refs.get(tag) }
}

async function releasePackage(run: Run, sha: string) {
  await run('git', ['fetch', '--no-tags', 'origin', sha])
  const pkg: Package = JSON.parse(await run('git', ['show', `${sha}:package.json`]))
  return pkg
}

async function checkCheckout(run: Run) {
  const branch = (await run('git', ['branch', '--show-current'])).trim()
  if (!branch) throw new Error('Detached HEAD. Switch to main first.')
  if (branch !== 'main') throw new Error('Switch to main before releasing.')
  const changes = (await run('git', ['status', '--porcelain'])).trim()
  if (changes) throw new Error(`Uncommitted changes. Commit or resolve them before releasing:\n${changes}`)
  return (await run('git', ['rev-parse', 'HEAD'])).trim()
}

async function checkWorkflow(run: Run, sha: string) {
  const workflow = await run('git', ['show', `${sha}:.github/workflows/publish.yml`])
  if (!workflow.includes("if: inputs.phase == 'promote'")) {
    throw new Error('Update .github/workflows/publish.yml so it updates main and creates the Git tag only after npm confirms publication.')
  }
}

type Checkout = { head: string; behind: number; ahead: number }

async function prepareSource(dependencies: Dependencies, { head, behind, ahead }: Checkout, main: string) {
  const { run, confirm, report } = dependencies
  const git = (...args: string[]) => run('git', args)
  if (behind) throw new Error(`HEAD is missing ${behind} commits from origin/main. Reconcile the branches before releasing.`)
  if (ahead && !await confirm(`${ahead} commits are not on origin/main. Push them for this release?`)) throw new Error('Release cancelled.')
  if (await checkCheckout(run) !== head) throw new Error('The checkout changed during confirmation. Nothing pushed.')
  const path = '.github/workflows/publish.yml'
  if (!(await git('ls-tree', head, '--', path)).trim()) {
    report('Installing the staging workflow')
    await dependencies.installWorkflow()
    await git('add', '--', path)
    await git('commit', '-m', 'add npm staging workflow', '--', path)
  }
  const source = await checkCheckout(run)
  await checkWorkflow(run, source)
  if (source !== main) {
    report('Pushing release source to origin/main…')
    await git('push', 'origin', `${source}:refs/heads/main`)
  }
  return source
}

async function githubOrigin(run: Run) {
  const origin = (await run('git', ['remote', 'get-url', 'origin'])).trim()
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(origin)
  if (!match) throw new Error('Expected origin to point to a GitHub repository.')
  return match[1]
}

// npm needs both terminals for 2FA. Mirror only publisher output, not buffered
// browser authentication URLs. The final flush distinguishes [] from a lost pipe.
const trustListener = `
  import { writeSync } from 'node:fs'
  const records = []
  process.on('output', (kind, data) => {
    if (kind === 'standard' && data !== undefined) records.push(data)
    if (kind === 'flush' && data?.json) writeSync(3, JSON.stringify(records))
  })
`

async function hasPublisher({ run, captureTrust }: Dependencies, name: string, repo: string) {
  const args = ['trust', 'list', name, '--json']
  let output: string
  try {
    output = (await run('npm', args)).trim()
  } catch (error) {
    if (!(error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
      && /^npm error code EOTP$/m.test(error.stderr))) throw error
    const captured = captureTrust(args)
    if (!captured) throw new Error('Could not capture npm trust list. Trust configuration unchanged.')
    const records: unknown = JSON.parse(captured)
    if (!Array.isArray(records) || !records.every(record => typeof record === 'string' && record.trim().startsWith('{'))) {
      throw new Error('Unexpected npm trust list output. Trust configuration unchanged.')
    }
    output = records.join('\n')
  }
  // npm prints separate pretty-printed objects, not an array, for multiple publishers.
  const publishers: { type: string; repository: string; file: string; environment?: string; permissions?: string[] }[] =
    output ? JSON.parse(`[${output.replace(/}\s*\n\s*{/g, '},{')}]`).flat() : []
  return publishers.some(p => p.type === 'github' && p.repository === repo && p.file === 'publish.yml'
    && !p.environment && p.permissions?.includes('createStagedPackage'))
}

async function ensureTrust(name: string, dependencies: Dependencies, bootstrap?: Bootstrap) {
  const { run, interactiveNpm } = dependencies
  const repo = await githubOrigin(run)
  const publisher = JSON.stringify({ name, repo, file: 'publish.yml' })
  const saved = (await run('git', ['config', '--local', '--default', '', '--get', 'jibidi.publisher'])).trim()
  if (saved === publisher) return
  if (!bootstrap) dependencies.report(`Checking trusted publishers for ${name} on npm…`)
  // A new package has no prior publisher. Listing trust can itself require interactive 2FA.
  if (bootstrap || !await hasPublisher(dependencies, name, repo)) {
    dependencies.report('Configuring trusted publishing…')
    interactiveNpm(['trust', 'github', name, '--repo', repo, '--file', 'publish.yml', '--allow-stage-publish', '--yes'])
  }
  await run('git', ['config', '--local', 'jibidi.publisher', publisher])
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

function matchingStage(stages: unknown, name: string, version: string) {
  if (!Array.isArray(stages)) throw new Error('npm stage list did not return an array.')
  const matches = stages.filter(stage => stage !== null && typeof stage === 'object'
    && stage.packageName === name && stage.version === version)
  if (matches.length !== 1) throw new Error(`Expected exactly one staged ${name}@${version}; found ${matches.length}. No approval attempted.`)
  const { id, status } = matches[0]
  if (typeof id !== 'string' || !id) throw new Error(`Invalid stage ID for ${name}@${version}. No approval attempted.`)
  return { id, status }
}

export function selectStage(stages: unknown, name: string, version: string): string {
  const { id, status } = matchingStage(stages, name, version)
  if (status !== 'staged') throw new Error(`Unexpected stage status for ${name}@${version}: ${status}. No approval attempted.`)
  return id
}

async function waitForValidation(stages: unknown, name: string, version: string, { run, report, sleep }: Dependencies) {
  const { id, status } = matchingStage(stages, name, version)
  if (status === 'validating') {
    report(`Waiting for npm to validate ${name}@${version}…`)
    do {
      await sleep(2000)
      stages = await listStages(run, name)
      const stage = matchingStage(stages, name, version)
      if (stage.id !== id) throw new Error(`Stage ID changed for ${name}@${version}. No approval attempted.`)
      if (stage.status !== 'validating') break
    } while (true)
  }
  return selectStage(stages, name, version)
}

const bootstrapVersion = '0.0.0-bootstrap'
type Bootstrap = { name: string; version: string; id: string }

async function savedBootstrap(run: Run): Promise<Bootstrap | undefined> {
  const saved = (await run('git', ['config', '--local', '--default', '', '--get', 'jibidi.bootstrap'])).trim()
  return saved ? JSON.parse(saved) : undefined
}

async function registerPackage(name: string, version: string, dependencies: Dependencies): Promise<Bootstrap> {
  const { run, report } = dependencies
  if (version === bootstrapVersion) throw new Error(`${bootstrapVersion} is reserved for registering new packages.`)
  report(`Registering ${name} on npm…`)
  const directory = await mkdtemp(join(tmpdir(), 'jibidi-bootstrap-'))
  try {
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: bootstrapVersion }))
    const result = JSON.parse(await run('npm', ['stage', 'publish', directory, '--tag', 'bootstrap', '--access', 'public', '--ignore-scripts', '--provenance=false', '--json']))
    const id = (result[name] ?? result).stageId
    if (typeof id !== 'string' || !id.trim()) throw new Error(`Missing bootstrap stage ID. Inspect npm stage list ${name} before retrying.`)
    report(`Temporary npm stage: ${id}. Do not approve it.`)
    const bootstrap = { name, version, id }
    await run('git', ['config', '--local', 'jibidi.bootstrap', JSON.stringify(bootstrap)])
    return bootstrap
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function cleanupBootstrap(bootstrap: Bootstrap, dependencies: Dependencies) {
  const { run, interactiveNpm, report } = dependencies
  const { name, version, id } = bootstrap
  report(`Checking for the temporary npm stage for ${name}…`)
  const stage = (await listStages(run, name)).find(entry => entry.id === id)
  if (stage) {
    if (stage.version !== bootstrapVersion) throw new Error(`Unexpected version for bootstrap stage ${id}. Nothing rejected.`)
    report(`${name}@${version} is published. Rejecting only ${bootstrapVersion} (${id}). Complete npm's 2FA prompt.`)
    interactiveNpm(['stage', 'reject', id])
    report('Confirming removal of the temporary npm stage…')
    if ((await listStages(run, name)).some(entry => entry.id === id)) throw new Error(`Bootstrap stage ${id} is still present. Retry cleanup with jibidi ${version}.`)
  }
  await run('git', ['config', '--local', '--unset', 'jibidi.bootstrap'])
}

async function waitForWorkflow(id: number, branch: string, sha: string, { run, report, sleep }: Dependencies, phase = branch === 'main' ? 'Release preparation' : 'Staging') {
  for (;;) {
    const workflow: Workflow = JSON.parse(await run('gh', ['run', 'view', String(id), '--json', 'headSha,headBranch,status,conclusion,url,jobs']))
    if (workflow.headSha !== sha || workflow.headBranch !== branch) throw new Error(`Run ${id} does not identify ${branch} at ${short(sha)}.`)
    if (workflow.status === 'completed') {
      report(`${phase}: ${workflow.conclusion} — ${workflow.url}`)
      return workflow
    } else {
      const active = workflow.jobs.flatMap(job => job.steps.filter(step => step.status === 'in_progress').map(step => `${job.name}: ${step.name}`))
      report(active.join(' | ') || `${phase}: ${workflow.status.replaceAll('_', ' ')} on GitHub Actions…`)
    }
    await sleep(2000)
  }
}

async function requireSuccess(run: Run, id: number, workflow: Workflow) {
  if (workflow.conclusion === 'success') return
  const logs = await run('gh', ['run', 'view', String(id), '--log-failed'])
  throw new Error(`Release workflow did not succeed. ${workflow.url}\n${logs}`)
}

async function stagingRun(sha: string, justPrepared: boolean, dependencies: Dependencies) {
  for (let poll = 0; poll < 30; poll++) {
    const runs: { databaseId: number; headSha: string }[] = JSON.parse(await dependencies.run('gh', [
      'run', 'list', '--workflow', 'publish.yml', '--branch', releaseBranch, '--commit', sha,
      '--event', 'workflow_dispatch', '--json', 'databaseId,headSha',
    ]))
    const id = runs.find(candidate => candidate.headSha === sha)?.databaseId
    if (id || !justPrepared) return id
    await dependencies.sleep(2000)
  }
  throw new Error(`No staging run appeared for ${short(sha)}. Check GitHub Actions and retry with jibidi current.`)
}

async function verifyPending(run: Run, version: string, sha: string) {
  const refs = await remoteRefs(run, version)
  if (refs.release !== sha) throw new Error(`The release branch no longer identifies ${short(sha)}.`)
  if (refs.tag) throw new Error(`Origin tag v${version} already exists.`)
  const parents = (await run('git', ['show', '-s', '--format=%P', sha])).trim()
  if (parents !== refs.main) throw new Error('origin/main changed since release preparation. Updating main would overwrite other work.')
}

async function verifyPromotion(run: Run, version: string, sha: string) {
  const refs = await remoteRefs(run, version)
  if (refs.release !== sha || refs.tag !== sha) throw new Error(`The release branch and v${version} must both identify ${short(sha)}.`)
  await run('git', ['fetch', '--no-tags', 'origin', 'main'])
  await run('git', ['merge-base', '--is-ancestor', sha, refs.main])
}

class ApprovalFailed extends Error {}

async function stageAndApprove(name: string, version: string, sha: string, justPrepared: boolean, dependencies: Dependencies) {
  const { run, report, confirm, interactiveNpm } = dependencies
  report(`Staging ${name}@${version}`, 'heading')
  report(`Looking for the staging workflow at ${short(sha)}…`)
  let id = await stagingRun(sha, justPrepared, dependencies)
  const previous = id ? await waitForWorkflow(id, releaseBranch, sha, dependencies) : undefined
  report(`Checking npm for a staged ${name}@${version}…`)
  const stages = await listStages(run, name)
  const existing = stages.some(stage => stage.version === version)
  let stageId: string
  if (existing) {
    stageId = await waitForValidation(stages, name, version, dependencies)
    report('Checking the npm stage ID against the GitHub Actions artifact…')
    if (!id || !previous || (await dependencies.stageId(id)).trim() !== stageId) {
      throw new Error(`No matching workflow artifact for ${name}@${version} (${stageId}). No approval attempted.`)
    }
    await requireSuccess(run, id, previous)
  } else {
    if (justPrepared && id && previous) {
      await requireSuccess(run, id, previous)
      throw new Error(`No staged ${name}@${version} found after workflow ${id}. No approval attempted.`)
    }
    if (!await confirm(`Stage ${name}@${version} again from ${short(sha)}?`)) throw new Error('Release cancelled.')
    await ensureTrust(name, dependencies)
    report(`Starting the staging workflow for ${name}@${version}…`)
    id = await dispatch(run, 'stage', sha, version)
    await requireSuccess(run, id, await waitForWorkflow(id, releaseBranch, sha, dependencies))
    report(`Checking npm for a staged ${name}@${version}…`)
    stageId = await waitForValidation(await listStages(run, name), name, version, dependencies)
    report('Checking the npm stage ID against the GitHub Actions artifact…')
    if ((await dependencies.stageId(id)).trim() !== stageId) throw new Error(`Stage ID for ${name}@${version} does not match workflow ${id}. No approval attempted.`)
  }
  report('Publishing to npm', 'heading')
  for (;;) {
    report(`Checking that ${short(sha)} can advance origin/main and create v${version}…`)
    await verifyPending(run, version, sha)
    report(`Approving ${name}@${version} (${stageId}). Complete npm's 2FA prompt.`)
    try {
      interactiveNpm(['stage', 'approve', stageId])
    } catch (error) {
      if (!(error instanceof ApprovalFailed)) throw error
      report(`${error.message} Checking publication and stage status on npm…`)
      if ((await publishedVersions(run, name)).includes(version)) {
        report(`Published ${name}@${version}.`)
        return
      }
      if (selectStage(await listStages(run, name), name, version) !== stageId) {
        throw new Error(`The npm stage for ${name}@${version} changed. Approval not retried.`)
      }
      report(`npm approval did not complete. Authentication may have timed out.\n${name}@${version} is staged but not published.`)
      if (!await confirm('Retry approval now?', true)) {
        throw new Error(`To resume later, run the same publish command and choose “Publish the staged package”.`)
      }
      continue
    }
    report(`Published ${name}@${version}.`)
    return
  }
}

const commits = (count: number) => `${count} commit${count === 1 ? '' : 's'}`

async function recoverRelease(dependencies: Dependencies, refs: Refs, { head, behind, ahead }: Checkout, pkg: Package, published: boolean, rebase: boolean, bootstrap?: Bootstrap) {
  const { run, report, confirm, choose, interactiveNpm } = dependencies
  const { name, version } = pkg
  const sha = refs.release
  if (!sha) throw new Error('Missing pending release branch.')
  const git = (...args: string[]) => run('git', args)
  const parent = (await git('show', '-s', '--format=%P', sha)).trim()
  if (!parent || parent.includes(' ')) throw new Error('Expected a release commit with one parent.')
  const onMain = (await git('merge-base', sha, refs.main)).trim() === sha
  // Compare source histories, not the generated version bump. A checkout waiting
  // for cleanup may not contain that commit even when origin/main does.
  const compare = async (tip: string, includesRelease: boolean) => {
    const base = includesRelease ? sha : parent
    const [onlySource, onlyBranch] = (await git('rev-list', '--left-right', '--count', `${base}...${tip}`)).trim().split(/\s+/).map(Number)
    return { base, onlySource, onlyBranch }
  }
  const remote = await compare(refs.main, onMain)
  const local = head === refs.main ? remote : await compare(head, onMain && (!behind || (await git('merge-base', sha, head)).trim() === sha))
  const stages = (await listStages(run, name)).filter(stage => stage.version === version)
  const stage = stages.length ? matchingStage(stages, name, version) : undefined
  const releaseUrl = await githubReleaseUrl(run, `v${version}`)
  const release = `${name}@${version}`
  report(`Unfinished release: ${release}`, 'heading')
  const summary: string[] = []
  if (published) {
    summary.push('This version is already published on npm. It will not be published again.')
    if (!onMain) summary.push(`GitHub still needs to update main and create the tag v${version}.`)
    summary.push(`The temporary release branch still needs to be removed.${releaseUrl ? '' : ' The GitHub release has not been created yet.'}`)
  } else if (!stage) {
    summary.push('The release is prepared, but no package is awaiting approval on npm.')
  } else if (stage.status === 'validating') {
    summary.push(`npm is checking ${release}. It cannot be published until validation finishes.`)
  } else if (stage.status === 'staged') {
    summary.push('Awaiting approval on npm.')
  } else {
    summary.push(`${release} is not published. npm reports “${stage.status}” instead of a package ready for approval.`)
  }
  const source = published ? 'published package' : stage ? 'staged package' : 'prepared release'
  const inspection: string[] = []
  summary.push('')
  const describe = (comparison: typeof remote, branch: string, ref: string) => {
    const { base, onlySource, onlyBranch } = comparison
    if (!onlySource && !onlyBranch) {
      summary.push(`The ${source} matches ${branch}.`)
      return
    }
    if (onlySource) summary.push(`The ${source} includes ${commits(onlySource)} missing from ${branch}.`)
    if (onlyBranch) summary.push(`The ${source} excludes ${commits(onlyBranch)} from ${branch}.`)
    if (onlySource && onlyBranch) {
      inspection.push(`Inspect differences (< ${source}, > ${branch}):`, `  git log --left-right --oneline ${short(base)}...${ref}`)
    } else {
      const range = onlyBranch ? `${short(base)}..${ref}` : `${ref}..${short(base)}`
      inspection.push(`Inspect changes relative to ${branch}:`, `  git log --oneline ${range}`)
    }
  }
  if (head === refs.main) {
    describe(local, 'both local main and origin/main', 'HEAD')
  } else if (parent === refs.main && ahead) {
    summary.push(`The ${source} matches origin/main but excludes`, `${commits(ahead)} from your local main.`)
    inspection.push('Inspect changes:', '  git log --oneline origin/main..HEAD')
  } else if (head === parent && !onMain) {
    summary.push(`The ${source} matches local main but excludes ${commits(behind)} from origin/main.`)
    inspection.push('Inspect changes:', '  git log --oneline HEAD..origin/main')
  } else {
    describe(local, 'local main', 'HEAD')
    describe(remote, 'origin/main', 'origin/main')
    summary.push(`Local main is ${ahead ? `${commits(ahead)} ahead of` : `${commits(behind)} behind`} origin/main.`)
    inspection.push('Inspect local and remote changes:', '  git log --left-right --oneline origin/main...HEAD')
  }
  if (!published && parent !== refs.main) summary.push('The release was prepared from a different commit than the current origin/main. This attempt cannot be published as it stands.')
  if (bootstrap) summary.push('The temporary npm registration package is separate and will not be published.')
  if (inspection.length) summary.push('', ...inspection)
  report(summary.join('\n'))
  if (onMain ? !published || refs.tag !== sha : refs.tag) throw new Error('The release branch, main and tag do not match the npm release state. No changes made.')
  if (!published && releaseUrl) throw new Error('A GitHub release already exists for this unpublished version. No changes made.')
  const choices: Choice[] = []
  const rebaseLabel = rebase ? ` and rebase your ${ahead} local commit${ahead === 1 ? '' : 's'}` : ''
  if (published) {
    if (!onMain && parent !== refs.main) throw new Error('The package is already published on npm. Updating main to the release commit would overwrite newer work.')
    const label = onMain ? 'Finish cleanup without republishing' : `Update main, create the tag v${version} and finish cleanup without republishing`
    choices.push({ action: 'resume', label: rebase ? `Finish the release${rebaseLabel}` : label })
  } else {
    const id = await stagingRun(sha, false, dependencies)
    if (id) {
      const workflow: Workflow = JSON.parse(await run('gh', ['run', 'view', String(id), '--json', 'headSha,headBranch,status,conclusion,url']))
      if (workflow.status !== 'completed') report(`GitHub Actions has not finished staging the package. Check progress: ${workflow.url}`)
      else if (workflow.conclusion !== 'success') report(`GitHub Actions did not finish staging successfully (${workflow.conclusion}). See the failed steps: ${workflow.url}`)
      if (workflow.headSha !== sha || workflow.headBranch !== releaseBranch || workflow.status !== 'completed') {
        throw new Error('Cannot change a pending release without a completed workflow for this commit.')
      }
    }
    if (stage && (!id || (await dependencies.stageId(id)).trim() !== stage.id)) {
      throw new Error(`No matching workflow artifact for ${name}@${version} (${stage.id}). No changes made.`)
    }
    if (parent === refs.main && (!stage || ['validating', 'staged'].includes(stage.status))) {
      const label = !stage ? 'Build and stage the prepared source for approval' : stage.status === 'validating' ? 'Wait for npm validation, then publish the staged package' : 'Publish the staged package'
      choices.push({ action: 'resume', label: label + rebaseLabel })
    }
    if (!stage || stage.status === 'staged') {
      if (!behind && (remote.onlyBranch || ahead)) {
        choices.push({ action: 'restart', label: 'Cancel this release and start a new one from local main' })
      }
      choices.push({ action: 'cancel', label: 'Cancel this release' })
    }
  }
  choices.push({ action: 'exit', label: 'Exit without making changes' })
  const action = await choose(choices)
  if (!choices.some(choice => choice.action === action)) throw new Error('Invalid recovery choice.')
  if (action === 'exit' || action === 'resume') return action
  report(action === 'restart' ? 'Cancel the current release and start a new one?' : `Cancel the release of ${release}?`, 'heading')
  report(stage ? 'The staged package will be discarded.' : 'The prepared release will be discarded.')
  if (action === 'restart') report(`A new release of ${release} will use your local main.`)
  if (!await confirm('Proceed?')) return 'exit'
  if (await checkCheckout(run) !== head || (await publishedVersions(run, name)).includes(version)) throw new Error('The checkout or publication changed. Stopping recovery.')
  const latest = await remoteRefs(run, version)
  if (latest.main !== refs.main || latest.release !== sha || latest.tag !== refs.tag || await githubReleaseUrl(run, `v${version}`)) {
    throw new Error('GitHub changed during confirmation. Stopping recovery.')
  }
  const current = (await listStages(run, name)).filter(item => item.version === version)
  if (stage ? selectStage(current, name, version) !== stage.id : current.length) throw new Error('The npm stage changed. Stopping recovery.')
  if (stage) {
    report(`Rejecting ${name}@${version}. Complete npm’s 2FA prompt.`)
    interactiveNpm(['stage', 'reject', stage.id])
    if ((await listStages(run, name)).some(item => item.version === version)) throw new Error('npm still lists the stage. Git refs left intact.')
  }
  const branch = `refs/heads/${releaseBranch}`
  report(`Deleting the temporary ${releaseBranch} branch from origin…`)
  await git('push', `--force-with-lease=${branch}:${sha}`, 'origin', `:${branch}`)
  report(`Cancelled ${name}@${version}.`)
  return action
}

export async function publish(args: string[], dependencies: Dependencies) {
  const { run, confirm, report } = dependencies
  const requested = args.length ? releaseOptions(args) : undefined
  const distTag = requested?.distTag
  const current = await dependencies.package()
  const { name } = current
  let version = requested ? targetVersion(requested.versionArgs, current.version) : current.version
  if (requested && versionParts(version).prerelease && !distTag) throw new Error(`Prerelease ${version} requires --tag <name>.\n${usage}`)
  report('Checking release prerequisites…', 'heading')
  report('Comparing local main with origin/main')
  const head = await checkCheckout(run)
  let refs = await remoteRefs(run, version)
  await run('git', ['fetch', '--no-tags', 'origin', 'main'])
  const [behind, ahead] = (await run('git', ['rev-list', '--left-right', '--count', `${refs.main}...${head}`])).trim().split(/\s+/).map(Number)
  if (behind && ahead) {
    throw new Error(`Local main and origin/main have diverged.\n\n  Local only:   ${commits(ahead)}\n  Remote only:  ${commits(behind)}\n\nInspect differences (< origin/main, > local main): git log --left-right --oneline origin/main...HEAD\nResolve the divergence before publishing.\nNo changes made.`)
  }
  const checkout = { head, behind, ahead }
  report('Checking GitHub and npm authentication')
  await run('gh', ['auth', 'status'])
  await run('npm', ['whoami'])
  report('Checking npm version')
  const [major, minor] = (await run('npm', ['--version'])).trim().split('.').map(Number)
  if (major < 11 || (major === 11 && minor < 15)) throw new Error('Staged publishing requires npm 11.15.0 or later.')
  report('Looking for unfinished releases')
  const versions = await publishedVersions(run, name)
  let bootstrap = await savedBootstrap(run)
  const pending = refs.release ? await releasePackage(run, refs.release) : undefined
  const pendingVersion = pending?.version ?? bootstrap?.version
  if (!requested && !pendingVersion) {
    if (!refs.tag || !versions.includes(version) || await githubReleaseUrl(run, `v${version}`)) {
      report(usage)
      return
    }
    report(`Unfinished release: ${name}@${version}`, 'heading')
    report(`The package is published on npm and the Git tag v${version} exists. Only the GitHub release page is missing.`)
    const action = await dependencies.choose([
      { action: 'resume', label: `Finish by adding the GitHub release page for v${version}` },
      { action: 'exit', label: 'Exit without making changes' },
    ])
    if (action !== 'resume') return
  }
  if (pendingVersion && pendingVersion !== version) {
    if (requested && !['current', 'major', 'minor', 'patch'].includes(requested.versionArgs[0])) {
      throw new Error(`Finish the pending release ${pendingVersion} first.`)
    }
    if (requested) report(`Requested ${version}, but ${name}@${pendingVersion} is unfinished.`)
    version = pendingVersion
    const updated = await remoteRefs(run, version)
    if (updated.release !== refs.release || updated.main !== refs.main) throw new Error('Remote branches changed during preflight. Retry the release.')
    refs = updated
  }
  if (bootstrap && (bootstrap.name !== name || bootstrap.version !== version)) throw new Error(`Finish bootstrapping ${bootstrap.name}@${bootstrap.version} first.`)
  if (pending && (pending.name !== name || (distTag && distTag !== pending.publishConfig?.tag))) throw new Error('The release branch does not match the requested package or npm tag.')
  if ((requested || pendingVersion) && versionParts(version).prerelease && !distTag && !pending?.publishConfig?.tag) throw new Error(`Prerelease ${version} requires --tag <name>.\n${usage}`)
  const published = versions.includes(version)
  let sha = refs.release
  let source = head
  const rebase = !!sha && !refs.tag && ahead > 0 && (await run('git', ['merge-base', sha, head])).trim() !== sha
  if (pending) {
    const action = await recoverRelease(dependencies, refs, checkout, pending, published, rebase, bootstrap)
    if (action === 'exit' || action === 'cancel') return
    if (action === 'restart') {
      const tag = pending.publishConfig?.tag
      return publish(tag ? [version, '--tag', tag] : [version], dependencies)
    }
  } else if (bootstrap) {
    report(`Registration for ${name}@${version} is pending. The temporary stage will not be published.`)
  }
  if (sha && !refs.tag) await checkWorkflow(run, sha)
  if (published) {
    if (sha && refs.tag && sha !== refs.tag) throw new Error('The published tag does not match the pending release. Nothing changed.')
    sha ??= refs.tag
    if (!sha) throw new Error(`${name}@${version} is already published on npm, but v${version} is not on origin. Nothing changed.`)
    const pkg = pending ?? await releasePackage(run, sha)
    if (pkg.name !== name || pkg.version !== version) throw new Error(`v${version} does not identify ${name}@${version}. Nothing changed.`)
  } else {
    if (refs.tag) throw new Error(`Origin tag v${version} already identifies ${short(refs.tag)}. Nothing changed.`)
    if (!sha) {
      if (!await confirm(`Publish ${name}@${version} to npm?`)) throw new Error('Release cancelled.')
      report(`Preparing ${name}@${version}`, 'heading')
      source = await prepareSource(dependencies, checkout, refs.main)
      if (versions.length === 0 && !bootstrap) bootstrap = await registerPackage(name, version, dependencies)
      report(`Checking for conflicting npm stages for ${name}@${version}…`)
      if ((await listStages(run, name)).some(stage => stage.version === version)) throw new Error(`${name}@${version} is already staged. No upload attempted.`)
      await ensureTrust(name, dependencies, bootstrap)
      report(`Starting release preparation for ${name}@${version} on GitHub Actions…`)
      const id = await dispatch(run, 'prepare', source, version, distTag)
      await requireSuccess(run, id, await waitForWorkflow(id, 'main', source, dependencies))
      report(`Verifying the prepared release commit for ${name}@${version}…`)
      sha = (await remoteRefs(run, version)).release
      if (!sha) throw new Error(`Preparation did not create ${releaseBranch}.`)
      const pkg = await releasePackage(run, sha)
      const parents = (await run('git', ['show', '-s', '--format=%P', sha])).trim()
      if (parents !== source || pkg.name !== name || pkg.version !== version || pkg.publishConfig?.tag !== distTag) {
        throw new Error('Prepared release does not match the requested source, package, version or tag. No approval attempted.')
      }
    }
    await stageAndApprove(name, version, sha, !refs.release, dependencies)
  }
  if (!refs.tag) {
    await verifyPending(run, version, sha)
    if (rebase) {
      if (await checkCheckout(run) !== head) throw new Error('The checkout changed. Nothing rebased.')
      report(`Rebasing local commits onto ${short(sha)}…`)
      await run('git', ['rebase', '--onto', sha, refs.main])
      source = await checkCheckout(run)
    }
    report('Updating GitHub', 'heading')
    report(`Asking GitHub Actions to update main and create the tag v${version}…`)
    const id = await dispatch(run, 'promote', sha, version)
    await requireSuccess(run, id, await waitForWorkflow(id, releaseBranch, sha, dependencies, `Updating main and creating v${version}`))
  }
  if (!published || refs.release) {
    report('Cleaning up the release', 'heading')
    report('Checking main and the Git tag…')
    await verifyPromotion(run, version, sha)
    if (bootstrap) await cleanupBootstrap(bootstrap, dependencies)
    if (await checkCheckout(run) !== source) throw new Error('The checkout changed. Release published; retry cleanup with jibidi current.')
    report('Fast-forwarding local main to origin/main…')
    await run('git', ['merge', '--ff-only', 'origin/main'])
    const ref = `refs/heads/${releaseBranch}`
    report(`Deleting the temporary ${releaseBranch} branch from origin…`)
    await run('git', ['push', `--force-with-lease=${ref}:${sha}`, 'origin', `:${ref}`])
  }
  const url = await ensureGithubRelease(dependencies, name, version, sha, published && !pending && !!requested)
  report(`Release complete: ${name}@${version}`, 'heading')
  report(`GitHub: ${url}`)
  if (!published && !(await publishedVersions(run, name)).includes(version)) {
    report('Waiting for the npm registry to reflect the new version…')
    do {
      await dependencies.sleep(2000)
    } while (!(await publishedVersions(run, name)).includes(version))
  }
  report(`Available on npm: https://www.npmjs.com/package/${name}/v/${version}`)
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

async function ensureGithubRelease(dependencies: Dependencies, name: string, version: string, sha: string, confirmFirst: boolean) {
  const { run, confirm, report } = dependencies
  const tag = `v${version}`
  report(`GitHub release ${tag}`, 'heading')
  report('Checking for an existing GitHub release…')
  const existing = await githubReleaseUrl(run, tag)
  if (existing) return existing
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
    return url.trim()
  } catch (error) {
    throw new Error(`${name}@${version} is published on npm, but GitHub release creation failed: ${error instanceof Error ? error.message : String(error)}\nRetry only the GitHub release:\ngh ${releaseArgs.join(' ')}`, { cause: error })
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
    console.log(usage)
    return
  }
  if (args.length) targetVersion(releaseOptions(args).versionArgs, '0.0.0')
  const root = (await exec('git', ['rev-parse', '--show-toplevel'])).stdout.trim()
  process.chdir(root)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let previous = ''
  let afterHeading = false
  function runInteractiveNpm(args: string[], preload?: string) {
    terminal.pause()
    console.log(`\n${styleText('green', 'npm authentication')}\n`)
    const result = spawnSync('npm', args, {
      stdio: preload ? ['inherit', 'inherit', 'inherit', 'pipe'] : 'inherit',
      env: preload ? { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${preload}` } : process.env,
      encoding: 'utf8',
    })
    console.log()
    terminal.resume()
    if (result.error) throw result.error
    return result
  }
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
      async choose(choices) {
        afterHeading = false
        console.log('\nWhat would you like to do?\n')
        choices.forEach(({ label }, index) => console.log(`  ${index + 1}. ${label}`))
        for (;;) {
          const answer = (await terminal.question('\nChoose a number (Enter to exit): ')).trim()
          if (!answer) return 'exit'
          const choice = choices.find((_, index) => String(index + 1) === answer)
          if (choice) return choice.action
        }
      },
      async confirm(message, defaultYes = false) {
        afterHeading = false
        const answer = (await terminal.question(`\n${message} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).trim()
        return answer === '' ? defaultYes : /^(y|yes)$/i.test(answer)
      },
      report(message, kind) {
        if (message === previous) return
        if (afterHeading || (kind === 'heading' && previous)) console.log()
        afterHeading = kind === 'heading'
        if (afterHeading) console.log(message)
        else console.log(message.split('\n').map(line => line ? `  ${line}` : '').join('\n'))
        previous = message
      },
      sleep: setTimeout,
      async installWorkflow() {
        await mkdir('.github/workflows', { recursive: true })
        await writeFile('.github/workflows/publish.yml', await readFile(new URL('./publish.yml', import.meta.url)))
      },
      package: async () => JSON.parse(await readFile('package.json', 'utf8')),
      captureTrust(args) {
        const result = runInteractiveNpm(args, `--import=data:text/javascript,${encodeURIComponent(trustListener)}`)
        if (result.status !== 0) throw new Error(`npm trust list failed (${result.signal ?? result.status}).`)
        return result.output[3]
      },
      interactiveNpm(args) {
        const result = runInteractiveNpm(args)
        if (result.status && args[0] === 'stage' && args[1] === 'approve') {
          throw new ApprovalFailed(`npm stage approve exited with status ${result.status}.`)
        }
        if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed (${result.signal ?? result.status}). Retry with jibidi current.`)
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
