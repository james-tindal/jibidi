import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseBranch } from './release-commit.ts'

const command = (file: string, args: string[], cwd: string, env = process.env) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ['inherit', 'pipe', 'inherit'] })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk
      process.stdout.write(chunk)
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) resolve(output)
      else reject(new Error(`${file} ${args.join(' ')} failed (${signal ?? code}).`))
    })
  })

export type Manager = { name: 'npm'; version?: string } | { name: 'pnpm'; version: string }
export type Package = { name: string; version: string; packageManager?: string }
export type RunManager = (args: string[], cwd: string) => Promise<string>
type Dependencies = {
  package: Package
  root: string
  artifacts: string
  install: (manager: Manager) => Promise<RunManager>
  hasFile: (path: string) => Promise<boolean>
  tarballs: () => Promise<string[]>
  report: (message: string) => void
}

export const publishingManager: Manager = { name: 'pnpm', version: '12.21.0' }

export function buildManager(pkg: Pick<Package, 'packageManager'>, locks = { npm: false, pnpm: false }): Manager {
  if (pkg.packageManager === undefined) {
    if (locks.npm && locks.pnpm) throw new Error('Found both npm and pnpm lockfiles. Specify packageManager in package.json.')
    return locks.npm ? { name: 'npm' } : publishingManager
  }
  const match = /^(npm|pnpm)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+sha\d+\.[a-fA-F0-9]+)?$/.exec(pkg.packageManager)
  if (!match) throw new Error(`Unsupported packageManager: ${pkg.packageManager}. Expected an exact npm or pnpm version.`)
  return { name: match[1] === 'npm' ? 'npm' : 'pnpm', version: match[2] }
}

export async function stage(dependencies: Dependencies) {
  const { root, artifacts, install, hasFile, tarballs, report } = dependencies
  const locks = {
    npm: await hasFile('package-lock.json') || await hasFile('npm-shrinkwrap.json'),
    pnpm: await hasFile('pnpm-lock.yaml'),
  }
  const manager = buildManager(dependencies.package, locks)
  report(`Preparing with ${manager.version ? `${manager.name}@${manager.version}` : manager.name}`)
  const build = await install(manager)
  if (manager.name === 'npm') await build([locks.npm ? 'ci' : 'install'], root)
  else await build(['install', locks.pnpm ? '--frozen-lockfile' : '--no-frozen-lockfile'], root)
  // The declared manager runs the package's prepack/prepare lifecycle, not the uploader.
  await build(['pack', '--pack-destination', artifacts], root)
  const files = await tarballs()
  if (files.length !== 1) throw new Error(`Expected one packed tarball; found ${files.length}. Nothing staged.`)
  const artifact = resolve(artifacts, files[0])
  const upload = manager.name === publishingManager.name && manager.version === publishingManager.version
    ? build : await install(publishingManager)
  const { name, version } = dependencies.package
  report(`Staging ${artifact} with ${publishingManager.name}@${publishingManager.version}`)
  const output = await upload(['--pm-on-fail=ignore', 'stage', 'publish', artifact, '--publish-branch', releaseBranch, '--access', 'public', '--provenance', '--ignore-scripts', '--json', '--reporter=silent'], root)
  const summary: unknown = JSON.parse(output)
  if (summary === null || typeof summary !== 'object' || !(name in summary)) throw new Error(`Missing publish summary for ${name}.`)
  const entry: unknown = summary[name as keyof typeof summary]
  if (entry === null || typeof entry !== 'object' || !('stageId' in entry) || typeof entry.stageId !== 'string' || !entry.stageId.trim()) {
    throw new Error(`Missing stage ID for ${name}@${version}.`)
  }
  return entry.stageId
}

export function managerEnvironment(binDirectory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDirectory}${delimiter}${process.env.PATH ?? ''}` }
  delete env.npm_config_user_agent
  delete env.npm_execpath
  delete env.npm_command
  return env
}

async function main() {
  const root = process.cwd()
  const workspace = await mkdtemp(join(tmpdir(), 'jibidi-stage-'))
  const artifacts = join(workspace, 'artifacts')
  await mkdir(artifacts)
  try {
    const stageId = await stage({
      package: JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
      root,
      artifacts,
      async install(manager) {
        if (!manager.version) return (args, cwd) => command('npm', args, cwd)
        const prefix = join(workspace, `${manager.name}-${manager.version}`)
        await command('npm', [
          'install', '--prefix', prefix, '--no-save', '--package-lock=false', '--no-audit', '--no-fund',
          `${manager.name}@${manager.version}`,
        ], workspace)
        const directory = join(prefix, 'node_modules', manager.name)
        const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
        const executable = join(directory, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin[manager.name])
        return (args, cwd) => command(executable, args, cwd, managerEnvironment(join(prefix, 'node_modules', '.bin')))
      },
      async hasFile(path) {
        try {
          await access(join(root, path))
          return true
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
          throw error
        }
      },
      tarballs: async () => (await readdir(artifacts)).filter(name => name.endsWith('.tgz')),
      report: console.log,
    })
    if (process.env.JIBIDI_STAGE_ID_PATH) await writeFile(process.env.JIBIDI_STAGE_ID_PATH, stageId)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
