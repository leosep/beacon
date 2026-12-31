import fs from 'node:fs'
import path from 'node:path'
import { httpError } from './util.js'

const ORDER = [
  'getting-started',
  'raspberry-pi',
  'apps',
  'library',
  'ai',
  'maps',
  'health',
  'survival',
  'radio',
  'hardware',
  'backup-restore',
  'updates',
  'security',
  'troubleshooting',
  'faq',
  'development',
  'api',
  'third-party',
  'roadmap',
]
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function parseFrontMatter(text) {
  if (!text.startsWith('---\n')) return { meta: {}, body: text }
  const end = text.indexOf('\n---\n', 4)
  if (end < 0) return { meta: {}, body: text }
  const meta = {}
  for (const line of text.slice(4, end).split('\n')) {
    const match = /^([A-Za-z_]+):\s*(.*)$/.exec(line.trim())
    if (match) meta[match[1]] = match[2].replace(/^["']|["']$/g, '')
  }
  return { meta, body: text.slice(end + 5) }
}

function describe(text, meta, slug) {
  const { meta: front, body } = parseFrontMatter(text)
  const merged = { ...front, ...meta }
  let title = merged.title || null
  let description = merged.description || null
  const lines = body.split(/\r?\n/)
  let inCode = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.startsWith('```')) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    if (!title) {
      const heading = /^#\s+(.+)$/.exec(line)
      if (heading) {
        title = heading[1].trim()
        continue
      }
    }
    if (title && !description && line.trim() && !line.startsWith('#') && !line.startsWith('|') && !line.startsWith('-') && !line.startsWith('>')) {
      description = line.trim().replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').slice(0, 180)
    }
  }
  const order = Number.isFinite(Number(merged.order)) && merged.order !== '' ? Number(merged.order) : ORDER.indexOf(slug) >= 0 ? ORDER.indexOf(slug) : 100
  return {
    slug,
    title: title || slug.replace(/-/g, ' '),
    description: description || '',
    group: merged.group || 'Guides',
    order,
  }
}

export function listDocs(docsDir) {
  let files = []
  try {
    files = fs.readdirSync(docsDir)
  } catch {
    return []
  }
  const docs = []
  for (const file of files) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(file)) continue
    const slug = file.slice(0, -3)
    try {
      const text = fs.readFileSync(path.join(docsDir, file), 'utf8')
      docs.push(describe(text, {}, slug))
    } catch {
      // Skip unreadable files.
    }
  }
  docs.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title))
  return docs
}

export function getDoc(docsDir, rawSlug) {
  const slug = String(rawSlug || '').toLowerCase()
  if (!SLUG.test(slug)) throw httpError(400, 'invalid_doc', 'That documentation page name is not valid.')
  const file = path.join(docsDir, `${slug}.md`)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    throw httpError(404, 'doc_not_found', 'That documentation page does not exist.')
  }
  const { body } = parseFrontMatter(text)
  return { ...describe(text, {}, slug), content: body.trim() }
}
