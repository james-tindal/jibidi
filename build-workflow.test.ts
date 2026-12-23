import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

test('generates the project workflow from the self-release workflow', async t => {
  const root = await mkdtemp(join(tmpdir(), 'jibidi-workflow-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.github', 'workflows'), { recursive: true })
  await mkdir(join(root, 'dist'))
  const source = await readFile(new URL('./.github/workflows/publish.yml', import.meta.url), 'utf8')
  await writeFile(join(root, '.github', 'workflows', 'publish.yml'), source)
  const script = new URL('./build-workflow.ts', import.meta.url).pathname
  await exec(process.execPath, [script], { cwd: root })
  const generated = await readFile(join(root, 'dist', 'publish.yml'), 'utf8')
  assert.match(generated, /run: npm install --prefix "\$RUNNER_TEMP\/jibidi" jibidi/)
  assert.doesNotMatch(generated, /pnpm install|pnpm run build/)
  const changed = source.replace('          pnpm install --frozen-lockfile\n          pnpm run build', '          echo changed')
  await writeFile(join(root, '.github', 'workflows', 'publish.yml'), changed)
  await exec(process.execPath, [script], { cwd: root })
  assert.equal(await readFile(join(root, 'dist', 'publish.yml'), 'utf8'), generated)
  await writeFile(join(root, '.github', 'workflows', 'publish.yml'), 'unexpected workflow')
  await assert.rejects(exec(process.execPath, [script], { cwd: root }), /Expected exactly one Install jibidi step/)
})
