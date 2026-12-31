// Run every test file. Node versions disagree about folders and patterns after --test, so name the files.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const files = readdirSync(new URL('../server/test/', import.meta.url)).filter((name) => name.endsWith('.test.js')).map((name) => `server/test/${name}`)
const { status } = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { cwd: root, stdio: 'inherit' })
process.exit(status ?? 1)
