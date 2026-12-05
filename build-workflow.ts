import { readFile, writeFile } from 'node:fs/promises'

const workflow = await readFile('.github/workflows/publish.yml', 'utf8')
const step = /^([ \t]*)- name: Install jibidi\s*\n(?:(?!\1- |\S)[^\n]*(?:\n|$))*/gm
const matches = [...workflow.matchAll(step)]
if (matches.length !== 1) throw new Error('Expected exactly one Install jibidi step in the publish workflow.')
const install = `      - name: Install jibidi\n        run: npm install --prefix "$RUNNER_TEMP/jibidi" jibidi\n\n`
await writeFile('dist/publish.yml', workflow.replace(step, install))
