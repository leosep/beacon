// Static checks that need no dependencies: syntax, imports, JSON, versions, line endings and links.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const run = promisify(execFile)
const skip = new Set(['node_modules', 'vendor', 'map-assets'])
// Local folders next to the project, such as var/ or other checkouts, are not ours to check.
const folders = ['catalog', 'deploy', 'docs', 'install', 'scripts', 'server', 'specs']
const problems = []

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (skip.has(entry.name)) continue
    const file = path.posix.join(dir, entry.name)
    if (entry.isDirectory()) walk(file, out)
    else out.push(file)
  }
  return out
}

const files = [
  ...fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name),
  ...folders.flatMap((folder) => walk(folder)),
]
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const scripts = files.filter((file) => /\.m?js$/.test(file))

const queue = [...scripts]
await Promise.all(Array.from({ length: Math.min(8, os.cpus().length) }, async () => {
  while (queue.length) {
    const file = queue.pop()
    await run(process.execPath, ['--check', path.join(root, file)]).catch((error) => problems.push(`${file}: ${error.stderr.split('\n').slice(0, 5).join(' ')}`))
  }
}))

for (const file of scripts) {
  const text = read(file)
  for (const [, target] of text.matchAll(/(?:^import|^export)[^'"]*?from\s+['"](\.[^'"]+)['"]/gms)) {
    const resolved = path.join(root, path.dirname(file), target)
    if (!fs.existsSync(resolved)) {
      problems.push(`${file}: import ${target} does not exist`)
      continue
    }
    const names = new RegExp(`import\\s*{([^}]*)}\\s*from\\s*['"]${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`, 'g')
    const source = fs.readFileSync(resolved, 'utf8')
    for (const [, list] of text.matchAll(names)) {
      for (const name of list.split(',').map((part) => part.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        if (!new RegExp(`export\\s+(?:async\\s+)?(?:const|let|function\\*?|class)\\s+${name}\\b|export\\s*{[^}]*\\b${name}\\b`).test(source)) problems.push(`${file}: ${target} does not export ${name}`)
      }
    }
  }
  if (file.startsWith('server/src/') && /\bexecSync\b|\bshell:\s*true|\beval\(/.test(text)) problems.push(`${file}: shell strings and eval are not allowed`)
}

for (const file of files.filter((name) => name.endsWith('.json'))) {
  try {
    JSON.parse(read(file))
  } catch (error) {
    problems.push(`${file}: ${error.message}`)
  }
}

const manifest = JSON.parse(read('server/package.json'))
if (manifest.dependencies && Object.keys(manifest.dependencies).length) problems.push('server/package.json: runtime dependencies are not allowed')
for (const file of ['server/package.json', 'package.json', 'release.json']) {
  if (JSON.parse(read(file)).version !== read('VERSION').trim()) problems.push(`${file}: version differs from VERSION`)
}

for (const file of files.filter((name) => name.endsWith('.sh') || name === 'install/beacon')) {
  if (read(file).includes('\r')) problems.push(`${file}: must use LF line endings`)
}

// Documentation links must lead somewhere.
for (const file of files.filter((name) => name.endsWith('.md'))) {
  for (const [, target] of read(file).replace(/```[\s\S]*?```/g, '').matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue
    if (!fs.existsSync(path.join(root, path.dirname(file), target))) problems.push(`${file}: broken link ${target}`)
  }
}

if (problems.length) {
  console.error(`${problems.length} problem(s):\n- ${problems.join('\n- ')}`)
  process.exit(1)
}
console.log(`Checked ${files.length} files (${scripts.length} scripts): no problems.`)
