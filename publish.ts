#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

const exec = promisify(execFile)

type Run = (file: string, args: string[]) => Promise<string>
type Dependencies = {
  run: Run
  confirm: (message: string) => Promise<boolean>
  report: (message: string) => void
  sleep: (milliseconds: number) => Promise<void>
  approve: (id: string) => void
  installWorkflow: () => Promise<void>
  package: () => Promise<{ name: string; version: string; publishConfig?: { tag?: string } }>
}
type Workflow = {
  status: string
  conclusion: string | null
  url: string
  jobs: { name: string; steps: { name: string; status: string; conclusion: string | null }[] }[]
}

export const usage = `Usage:
  jibidi publish current|major|minor|patch|<version> [--tag <name>]`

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
  if (!Array.isArray(versions) || !versions.every(version => typeof version === 'string')) {
    throw new Error(`Unexpected npm versions response for ${name}.`)
  }
  return versions
}

export async function publish(args: string[], dependencies: Dependencies) {
  const { versionArgs, distTag } = releaseOptions(args)
  const current = await dependencies.package()
  const target = targetVersion(versionArgs, current.version)
  if (versionParts(target).prerelease && !distTag) {
    throw new Error(`Prerelease ${target} requires --tag <name>.\n${usage}`)
  }
  const { run, confirm, report, sleep, approve } = dependencies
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
  await git('fetch', 'origin', 'main', '--tags')
  const [behind, ahead] = (await git('rev-list', '--left-right', '--count', 'origin/main...HEAD')).trim().split(/\s+/).map(Number)
  if (behind) throw new Error(`HEAD is missing ${behind} commits from origin/main. Reconcile the branches before releasing.`)
  const versions = await publishedVersions(run, current.name)
  if (versions.includes(target)) throw new Error(`${current.name}@${target} is already published on npm.`)
  if (branch !== 'main' && !await confirm(`You are on ${branch}, not main. Publish this branch to origin/${branch}?`)) {
    throw new Error('Release cancelled.')
  }
  if (ahead && !await confirm(`${ahead} commits are not on origin/main. Include them in this release?`)) {
    throw new Error('Release cancelled.')
  }
  if (['current', 'major', 'minor', 'patch'].includes(versionArgs[0])
    && !await confirm(`Publish version ${target}?`)) throw new Error('Release cancelled.')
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
  report(`Preparing ${target}`)
  await run('npm', ['version', target, '--no-git-tag-version', ...(target === current.version ? ['--allow-same-version'] : [])])
  if (distTag !== undefined) {
    await run('npm', ['pkg', 'set', `publishConfig.tag=${distTag}`])
  } else if (current.publishConfig?.tag !== undefined) {
    await run('npm', ['pkg', 'delete', 'publishConfig.tag'])
  }
  await git('add', '--update')
  await git('commit', '--allow-empty', '-m', `release ${target}`)
  const { name, version } = await dependencies.package()
  const tag = `v${version}`
  await git('tag', '-a', tag, '-m', tag)
  const sha = (await git('rev-parse', 'HEAD')).trim()
  report(`Pushing ${tag}`)
  await git('push', '--atomic', 'origin', `HEAD:refs/heads/${branch}`, `refs/tags/${tag}`)
  report(`Waiting for publish.yml at ${tag}`)
  let id: number | undefined
  for (let attempt = 0; attempt < 30; attempt++) {
    const runs: { databaseId: number }[] = JSON.parse(await run('gh', [
      'run', 'list', '--workflow', 'publish.yml', '--branch', tag, '--commit', sha,
      '--event', 'push', '--limit', '1', '--json', 'databaseId',
    ]))
    if (runs.length) {
      id = runs[0].databaseId
      break
    }
    await sleep(2000)
  }
  if (id === undefined) throw new Error(`No workflow appeared for ${tag} within 60 seconds. The commit and tag are already pushed.`)
  for (;;) {
    const workflow: Workflow = JSON.parse(await run('gh', ['run', 'view', String(id), '--json', 'status,conclusion,url,jobs']))
    if (workflow.status === 'completed') {
      report(`${workflow.conclusion}: ${workflow.url}`)
      if (workflow.conclusion !== 'success') {
        const logs = await run('gh', ['run', 'view', String(id), '--log-failed'])
        throw new Error(`Staging workflow did not succeed. No approval attempted.\n${logs}`)
      }
      break
    }
    const active = workflow.jobs.flatMap(job => job.steps
      .filter(step => step.status === 'in_progress')
      .map(step => `${job.name}: ${step.name}`))
    report(active.join(' | ') || workflow.status)
    await sleep(3000)
  }
  report(`Looking up staged ${name}@${version}`)
  const stages = JSON.parse(await run('npm', ['stage', 'list', name, '--json']))
  const stageId = selectStage(stages, name, version)
  report(`Approving ${name}@${version} (${stageId}). Complete npm's 2FA prompt.`)
  approve(stageId)
  report(`Published ${name}@${version}`)
  const prerelease = versionParts(version).prerelease
  const releaseArgs = [
    'release', 'create', tag, '--verify-tag', '--title', tag, '--generate-notes',
    ...(prerelease ? ['--prerelease'] : []),
    !prerelease && (distTag ?? 'latest') === 'latest' ? '--latest' : '--latest=false',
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
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage)
    return
  }
  // Validate argument shape before reading the package or contacting external services.
  if (args.shift() !== 'publish') throw new Error(usage)
  targetVersion(releaseOptions(args).versionArgs, '0.0.0')
  const root = (await exec('git', ['rev-parse', '--show-toplevel'])).stdout.trim()
  process.chdir(root)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let previous = ''
  try {
    await publish(args, {
      run: async (file, args) => (await exec(file, args, { maxBuffer: 64 * 1024 * 1024 })).stdout,
      confirm: async message => /^(y|yes)$/i.test((await terminal.question(`${message} [y/N] `)).trim()),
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
