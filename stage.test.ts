import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildManager, managerEnvironment, publishingManager, stage, stagedVersions } from './stage.ts'
import type { Manager } from './stage.ts'

const exec = promisify(execFile)

function fixture(packageManager?: string) {
  const calls: string[] = []
  const installs: Manager[] = []
  const dependencies = {
    package: { name: 'fixture', version: '1.0.0', packageManager },
    root: '/project',
    artifacts: '/artifacts',
    async install(manager: Manager) {
      installs.push(manager)
      return async (args: string[], cwd: string): Promise<string> => {
        calls.push(`${manager.name}@${manager.version} ${args.join(' ')} in ${cwd}`)
        return args[1] === 'list' ? '[]' : args.includes('publish') ? JSON.stringify({ fixture: { stageId: 'stage-1' } }) : ''
      }
    },
    hasFile: async (_path: string) => false,
    tarballs: async () => ['package.tgz'],
    report: (_message: string) => {},
  }
  return { dependencies, calls, installs }
}

test('honors npm and pnpm pins, including Corepack integrity suffixes', () => {
  assert.deepEqual(buildManager({ packageManager: 'npm@10.9.4' }), { name: 'npm', version: '10.9.4' })
  assert.deepEqual(buildManager({ packageManager: 'pnpm@10.20.0+sha512.abcdef' }), { name: 'pnpm', version: '10.20.0' })
  assert.deepEqual(buildManager({}), publishingManager)
  assert.throws(() => buildManager({ packageManager: 'yarn@4.0.0' }), /Unsupported packageManager/)
  assert.throws(() => buildManager({ packageManager: 'pnpm@latest' }), /exact npm or pnpm version/)
})

test('old npm prepares the artifact and recent pnpm stages that tarball without lifecycle scripts', async () => {
  const f = fixture('npm@10.9.4')
  assert.equal(await stage(f.dependencies), 'stage-1')
  assert.deepEqual(f.installs, [{ name: 'npm', version: '10.9.4' }, publishingManager])
  assert.deepEqual(f.calls, [
    'npm@10.9.4 install in /project',
    'npm@10.9.4 pack --pack-destination /artifacts in /project',
    `pnpm@${publishingManager.version} stage list fixture --json in /project`,
    `pnpm@${publishingManager.version} --pm-on-fail=ignore stage publish /artifacts/package.tgz --access public --provenance --ignore-scripts --json --reporter=silent in /project`,
  ])
})

test('uses immutable installs when a corresponding lockfile exists', async () => {
  for (const [manager, lockfile, expected] of [
    ['npm@10.9.4', 'package-lock.json', 'ci'],
    ['npm@10.9.4', 'npm-shrinkwrap.json', 'ci'],
    ['pnpm@10.20.0', 'pnpm-lock.yaml', 'install --frozen-lockfile'],
  ]) {
    const f = fixture(manager)
    f.dependencies.hasFile = async path => path === lockfile
    await stage(f.dependencies)
    assert.equal(f.calls[0], `${manager} ${expected} in /project`)
  }
})

test('without a project pin, reuses the recent pnpm for preparing and staging', async () => {
  const f = fixture()
  await stage(f.dependencies)
  assert.deepEqual(f.installs, [publishingManager])
})

test('install, pack, and artifact-discovery failures prevent upload', async () => {
  for (const failingStep of ['install', 'pack']) {
    const f = fixture('npm@10.9.4')
    const failure = new Error(`${failingStep} failed`)
    f.dependencies.install = async manager => {
      f.installs.push(manager)
      return async args => {
        if (args[0] === failingStep) throw failure
        return ''
      }
    }
    await assert.rejects(stage(f.dependencies), error => error === failure)
    assert.deepEqual(f.installs, [{ name: 'npm', version: '10.9.4' }])
  }
  for (const files of [[], ['first.tgz', 'second.tgz']]) {
    const f = fixture('npm@10.9.4')
    f.dependencies.tarballs = async () => files
    await assert.rejects(stage(f.dependencies), /Expected one packed tarball/)
    assert.deepEqual(f.installs, [{ name: 'npm', version: '10.9.4' }])
  }
})

for (const manager of ['npm@10.9.4', 'pnpm@10.20.0', undefined]) {
  test(`real ${manager ?? 'default pnpm'} builds once while packing, then stages the unchanged artifact`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'jibidi-pack-test-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const artifacts = join(root, 'artifacts')
    await mkdir(artifacts)
    const manifest = {
      name: 'jibidi-fixture', version: '1.0.0', packageManager: manager,
      files: ['dist'], scripts: { prepack: 'node build.cjs' },
    }
    const original = JSON.stringify(manifest, null, 2) + '\n'
    await writeFile(join(root, 'package.json'), original)
    await writeFile(join(root, 'build.cjs'), `
const fs = require('node:fs')
fs.mkdirSync('dist', { recursive: true })
fs.writeFileSync('dist/manager.txt', process.env.npm_config_user_agent)
fs.writeFileSync('dist/version.txt', require('node:child_process').execFileSync('${buildManager(manifest).name}', ['--version']))
fs.appendFileSync('build-count.txt', 'built\\n')
`)
    const uploads: string[][] = []
    await stage({
      package: manifest,
      root,
      artifacts,
      async install(selected) {
        const fixtureName = selected.name === 'npm' ? 'npm-build-fixture'
          : selected.version === '10.20.0' ? 'pnpm-build-fixture' : 'pnpm-stage-fixture'
        const directory = fileURLToPath(new URL(`./node_modules/${fixtureName}/`, import.meta.url))
        const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
        assert.equal(pkg.version, selected.version)
        const executable = join(directory, pkg.bin[selected.name])
        const bin = join(root, 'tools', `${selected.name}-${selected.version}`)
        await mkdir(bin, { recursive: true })
        await symlink(executable, join(bin, selected.name))
        return async (args, cwd) => {
          if (args[1] === 'list') return '[]'
          if (args.includes('stage')) {
            uploads.push(args)
            const result = await exec(executable, [
              ...args.filter(arg => arg !== '--provenance'), '--dry-run', '--provenance=false',
            ], {
              cwd,
              env: { ...managerEnvironment(bin), CI: 'true', npm_config_offline: 'true' },
            })
            assert.ok(JSON.parse(result.stdout))
            return JSON.stringify({ 'jibidi-fixture': { stageId: 'stage-1' } })
          }
          await exec(executable, args, {
            cwd,
            env: { ...managerEnvironment(bin), CI: 'true', npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false' },
          })
          return ''
        }
      },
      hasFile: async () => false,
      tarballs: async () => (await readdir(artifacts)).filter(name => name.endsWith('.tgz')),
      report: () => {},
    })
    assert.equal(await readFile(join(root, 'build-count.txt'), 'utf8'), 'built\n')
    const builder = buildManager(manifest)
    const result = await exec('tar', ['-xOf', uploads[0][3], 'package/dist/manager.txt'])
    assert.match(result.stdout, new RegExp(`${builder.name}/${builder.version.replaceAll('.', '\\.')}`))
    const nestedVersion = await exec('tar', ['-xOf', uploads[0][3], 'package/dist/version.txt'])
    assert.equal(nestedVersion.stdout.trim(), builder.version)
    assert.equal(await readFile(join(root, 'package.json'), 'utf8'), original)
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].includes('--ignore-scripts'), true)
    assert.equal(uploads[0].includes('--provenance'), true)
  })
}

test('refuses to upload when the exact version is already staged, because its source commit cannot be checked', async () => {
  const f = fixture('npm@10.9.4')
  const install = f.dependencies.install
  f.dependencies.install = async manager => {
    const run = await install(manager)
    return async (args, cwd) => {
      if (args[1] === 'list') {
        f.calls.push(`${manager.name}@${manager.version} ${args.join(' ')} in ${cwd}`)
        return JSON.stringify([{ id: 'stage-1', version: '1.0.0' }, { id: 'stage-2', version: '0.9.0' }])
      }
      return run(args, cwd)
    }
  }
  await assert.rejects(stage(f.dependencies), /fixture@1.0.0 is already staged \(stage-1\)\. Nothing uploaded/)
  assert.equal(f.calls.some(call => call.includes('stage publish')), false)
})

test('uploads when only other versions are staged', async () => {
  const f = fixture('npm@10.9.4')
  const install = f.dependencies.install
  f.dependencies.install = async manager => {
    const run = await install(manager)
    return async (args, cwd) => (args[1] === 'list' ? JSON.stringify([{ id: 'stage-2', version: '0.9.0' }]) : run(args, cwd))
  }
  await stage(f.dependencies)
  assert.equal(f.calls.some(call => call.includes('stage publish')), true)
})

test('rejects a publish response without a stage ID', async () => {
  const f = fixture()
  const install = f.dependencies.install
  f.dependencies.install = async manager => {
    const run = await install(manager)
    return async (args, cwd) => args.includes('publish') ? JSON.stringify({ fixture: {} }) : run(args, cwd)
  }
  await assert.rejects(stage(f.dependencies), /Missing stage ID/)
})

test('a malformed stage listing prevents upload', () => {
  assert.throws(() => stagedVersions('{}'), /did not return an array/)
  assert.throws(() => stagedVersions('[{"version":"1.0.0"}]'), /Unexpected stage list entry/)
  assert.deepEqual(stagedVersions('[{"id":"a","version":"1.0.0"}]'), [{ id: 'a', version: '1.0.0' }])
})
