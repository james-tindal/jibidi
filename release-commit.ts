import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export type Run = (file: string, args: string[]) => Promise<string>
export type Package = { name: string; version: string; repository?: string | { url?: string }; publishConfig?: { tag?: string } }
export const releaseBranch = 'jibidi/release'

export async function dispatch(run: Run, phase: 'prepare' | 'stage' | 'promote', sha: string, version: string, tag?: string) {
  const branch = phase === 'prepare' ? 'main' : releaseBranch
  const result = await run('gh', [
    'api', 'repos/{owner}/{repo}/actions/workflows/publish.yml/dispatches',
    '-H', 'X-GitHub-Api-Version: 2026-03-10', '-f', `ref=${branch}`,
    '-f', `inputs[phase]=${phase}`, '-f', `inputs[sha]=${sha}`, '-f', `inputs[version]=${version}`,
    ...(tag ? ['-f', `inputs[tag]=${tag}`] : []),
  ])
  const id = JSON.parse(result).workflow_run_id
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`No workflow run ID returned for ${phase}. Check GitHub Actions before retrying.`)
  return id as number
}

// Run only in the preparation workflow. Never update main or a release tag here.
export async function prepareRelease(run: Run, base: string, version: string, repo: string, tag?: string) {
  const git = (...args: string[]) => run('git', args)
  if ((await git('rev-parse', 'HEAD')).trim() !== base) throw new Error('The source commit changed before preparation.')
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) throw new Error('Expected an exact release version.')
  const pkg: Package = JSON.parse(await git('show', 'HEAD:package.json'))
  await run('npm', ['version', version, '--allow-same-version', '--no-git-tag-version', '--ignore-scripts'])
  if (!pkg.repository || (typeof pkg.repository === 'object' && !pkg.repository.url)) {
    await run('npm', ['pkg', 'set', 'repository.type=git', `repository.url=git+https://github.com/${repo}.git`])
  }
  if (tag) await run('npm', ['pkg', 'set', `publishConfig.tag=${tag}`])
  else if (pkg.publishConfig?.tag !== undefined) await run('npm', ['pkg', 'delete', 'publishConfig.tag'])
  const files = await git('ls-files', '--', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json')
  await git('add', '--update', '--', ...files.trim().split('\n'))
  await git('-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit', '--allow-empty', '-m', `v${version}`)
  const sha = (await git('rev-parse', 'HEAD')).trim()
  const ref = `refs/heads/${releaseBranch}`
  await git('push', `--force-with-lease=${ref}:`, 'origin', `${sha}:${ref}`)
  return dispatch(run, 'stage', sha, version, tag)
}

async function main() {
  const { GITHUB_REPOSITORY, GITHUB_SHA, RELEASE_VERSION, DIST_TAG } = process.env
  if (!GITHUB_REPOSITORY || !GITHUB_SHA || !RELEASE_VERSION) throw new Error('Missing release workflow inputs.')
  const exec = promisify(execFile)
  const run: Run = async (file, args) => (await exec(file, args)).stdout
  const id = await prepareRelease(run, GITHUB_SHA, RELEASE_VERSION, GITHUB_REPOSITORY, DIST_TAG)
  console.log(`Dispatched staging run ${id}`)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
