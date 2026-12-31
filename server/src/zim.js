import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  httpError,
  nowIso,
  uid,
  safeFilename,
  resolveInside,
  ensureDir,
  writeFileAtomic,
  fetchWithTimeout,
  decodeEntities,
  stripHtml,
  truncate,
  formatBytes,
  assertFreeSpace,
  assertPublicHttpUrl,
} from './util.js'

const ZIM_MAGIC = 0x044d495a // "ZIM\x04" stored little-endian
const ZIM_HEADER_BYTES = 80
const MAX_ZIM_BYTES = 200 * 1024 * 1024 * 1024
const MAX_REDIRECTS = 6
const MAX_ATTEMPTS = 5
const STALL_MS = 90_000
const STALE_PART_MS = 14 * 24 * 60 * 60_000

function isAllowedZimHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  return host === 'kiwix.org' || host.endsWith('.kiwix.org')
}

/** Errors that another attempt cannot fix. */
function permanent(message) {
  return Object.assign(new Error(message), { permanent: true })
}

export function isAllowedZimUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') return false
    if (!isAllowedZimHost(url.hostname)) return false
    if (!/\.zim$/i.test(url.pathname)) return false
    return !url.pathname.includes('..')
  } catch {
    return false
  }
}

/** Deterministic UUID-shaped id derived from a filename (Kiwix only needs uniqueness). */
/** Identifier for a file whose own one cannot be read. */
export function stableId(value) {
  const hash = createHash('sha256').update(String(value)).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

/** Parse the fixed 80-byte ZIM header. Returns null for files that are not ZIM archives. */
export function parseZimHeader(buffer) {
  if (!buffer || buffer.length < ZIM_HEADER_BYTES) return null
  if (buffer.readUInt32LE(0) !== ZIM_MAGIC) return null
  const uuid = buffer.toString('hex', 8, 24)
  return {
    // Kiwix looks archives up by this value, so the library file must repeat it exactly.
    uuid: `${uuid.slice(0, 8)}-${uuid.slice(8, 12)}-${uuid.slice(12, 16)}-${uuid.slice(16, 20)}-${uuid.slice(20)}`,
    majorVersion: buffer.readUInt16LE(4),
    minorVersion: buffer.readUInt16LE(6),
    articleCount: buffer.readUInt32LE(24),
    clusterCount: buffer.readUInt32LE(28),
    checksumPos: Number(buffer.readBigUInt64LE(72)),
  }
}

function xmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/** Build the library XML consumed by `kiwix-serve --library`. */
export function buildKiwixLibraryXml(books) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<library version="20110515">']
  for (const book of books) {
    const attrs = [
      ['id', book.id],
      ['path', book.path],
      ['title', book.title],
    ]
    for (const key of [
      'description', 'language', 'creator', 'publisher', 'name', 'flavour', 'tags',
      'faviconMimeType', 'favicon', 'date', 'articleCount', 'mediaCount', 'size', 'url',
    ]) {
      if (book[key] !== undefined && book[key] !== null && book[key] !== '') attrs.push([key, book[key]])
    }
    const rendered = attrs.map(([key, value]) => `${key}="${xmlEscape(value)}"`).join(' ')
    lines.push(`  <book ${rendered}/>`)
  }
  lines.push('</library>', '')
  return lines.join('\n')
}

/** Turn `wikipedia_en_all_maxi_2026-06.zim` into a friendly fallback title. */
export function guessZimTitle(filename) {
  const base = String(filename).replace(/\.zim$/i, '')
  const withoutDate = base.replace(/_\d{4}-\d{2}$/, '')
  const parts = withoutDate.split('_')
  let language = ''
  if (parts.length > 1 && /^[a-z]{2,3}$/.test(parts[1])) language = parts.splice(1, 1)[0]
  const joined = parts.join(' ').replace(/\b\w/g, (char) => char.toUpperCase())
  return [joined || base, language ? `(${language})` : ''].filter(Boolean).join(' ').trim()
}

export function deriveZimFilename(url) {
  let urlObject
  try {
    urlObject = new URL(url)
  } catch {
    throw httpError(400, 'invalid_url', 'The ZIM URL is not valid.')
  }
  if (!isAllowedZimUrl(urlObject.toString())) {
    throw httpError(400, 'url_not_allowed', 'ZIM files can only be downloaded from Kiwix download servers over HTTPS.')
  }
  const raw = decodeURIComponent(urlObject.pathname.split('/').pop() || '')
  return safeFilename(raw, { extensions: ['.zim'] })
}

/** Name shared by every monthly edition: "ifixit_en_all_2025-12.zim" → "ifixit_en_all". */
export function zimSeries(filename) {
  return String(filename || '').toLowerCase().replace(/\.zim$/, '').replace(/_\d{4}-\d{2}[a-z]?$/, '')
}

/** Pick the newest edition of `filename` from a Kiwix directory listing. */
export function newestEdition(listing, filename) {
  const series = zimSeries(filename)
  const names = [...String(listing).matchAll(/href="(?:\.\/)?([A-Za-z0-9._-]+\.zim)"/g)].map((match) => match[1])
  return names.filter((name) => name.toLowerCase() !== series && zimSeries(name) === series).sort().pop() || null
}

function readTag(entryXml, tag) {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(entryXml)
  return match ? stripHtml(match[1]) : ''
}

/** Parse a Kiwix OPDS Atom feed into flat, safe entries. */
export function parseOpdsEntries(xml) {
  const entries = []
  const entryPattern = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
  let match
  while ((match = entryPattern.exec(String(xml || '')))) {
    const block = match[1]
    let href = null
    let length = 0
    const linkPattern = /<link\b([^>]*)\/?>/gi
    let link
    while ((link = linkPattern.exec(block))) {
      const attrs = link[1]
      const rel = /\brel="([^"]*)"/i.exec(attrs)?.[1] || ''
      const type = /\btype="([^"]*)"/i.exec(attrs)?.[1] || ''
      const candidate = /\bhref="([^"]*)"/i.exec(attrs)?.[1] || ''
      if (!/opds-spec\.org\/acquisition\/open-access/i.test(rel) && !/application\/x-zim/i.test(type)) continue
      if (!/\.zim(\?|$)/i.test(candidate)) continue
      href = decodeEntities(candidate)
      const rawLength = /\blength="(\d+)"/i.exec(attrs)?.[1]
      if (rawLength) length = Number(rawLength)
      break
    }
    if (!href || !isAllowedZimUrl(href)) continue
    let filename
    try {
      filename = deriveZimFilename(href)
    } catch {
      continue
    }
    const withoutAuthor = block.replace(/<author\b[^>]*>[\s\S]*?<\/author>/gi, '')
    const updated = readTag(block, 'updated')
    const summary = readTag(block, 'summary') || readTag(block, 'content')
    entries.push({
      id: readTag(block, 'id') || filename,
      filename,
      title: readTag(block, 'title') || guessZimTitle(filename),
      description: truncate(summary, 600),
      language: readTag(block, 'dc:language') || readTag(block, 'language') || '',
      name: readTag(withoutAuthor, 'name') || '',
      flavour: readTag(block, 'flavour') || '',
      tags: readTag(block, 'tags') || '',
      creator: stripHtml(/<author\b[^>]*>([\s\S]*?)<\/author>/i.exec(block)?.[1] || '').replace(/\s+/g, ' ').trim(),
      updated: updated ? updated.slice(0, 10) : null,
      url: href,
      sizeBytes: length || 0,
      sizeMb: length ? Math.round(length / (1024 * 1024)) : 0,
    })
  }
  return entries
}

function cleanMetaValue(value, max = 600) {
  if (value === undefined || value === null) return undefined
  const text = stripHtml(String(value)).slice(0, max)
  return text || undefined
}

/**
 * Manages ZIM archives on disk, the Kiwix library XML and downloads from the
 * curated catalog or the live Kiwix OPDS catalog.
 */
export class ZimService {
  constructor({ config, store, stateStore = null, catalog, jobs, logger = null, fetchImpl = fetch, assertUrl = assertPublicHttpUrl, retryDelayMs = 3000 }) {
    this.stateStore = stateStore
    this.assertUrl = assertUrl
    this.retryDelayMs = retryDelayMs
    this.config = config
    this.store = store
    this.catalog = catalog
    this.jobs = jobs
    this.logger = logger
    this.fetch = fetchImpl
    this.lastSyncAt = 0
  }

  zimDir() {
    return path.join(this.config.storageDir, 'zim')
  }

  libraryFile() {
    return path.join(this.zimDir(), 'kiwix-library.xml')
  }

  init() {
    this.registerJobs()
  }

  registerJobs() {
    this.jobs.register('zim.download', (job, ctx) => this.#runDownload(job, ctx), { resumable: true })
  }

  /** Partial files are kept so downloads can resume; drop the ones nobody came back for. */
  async cleanupPartials() {
    for (const name of await fs.readdir(this.zimDir()).catch(() => [])) {
      if (!name.endsWith('.zim.part') || this.#activeFor(name.slice(0, -5))) continue
      const file = path.join(this.zimDir(), name)
      const stat = await fs.stat(file).catch(() => null)
      if (stat && Date.now() - stat.mtimeMs > STALE_PART_MS) await fs.rm(file, { force: true })
    }
  }

  data() {
    if (!this.store.data.zims || typeof this.store.data.zims !== 'object') this.store.data.zims = {}
    if (!Array.isArray(this.store.data.collections)) this.store.data.collections = []
    return this.store.data
  }

  // ── Disk scanning and library XML ──────────────────────────────────────────

  async scan() {
    await ensureDir(this.zimDir())
    let names = []
    try {
      names = await fs.readdir(this.zimDir())
    } catch {
      names = []
    }
    const found = []
    for (const name of names) {
      if (!/\.zim$/i.test(name)) continue
      const file = path.join(this.zimDir(), name)
      try {
        const stat = await fs.stat(file)
        if (!stat.isFile()) continue
        let articleCount = null
        let uuid = null
        let valid = false
        try {
          const handle = await fs.open(file, 'r')
          try {
            const header = Buffer.alloc(ZIM_HEADER_BYTES)
            const { bytesRead } = await handle.read(header, 0, ZIM_HEADER_BYTES, 0)
            const parsed = bytesRead >= ZIM_HEADER_BYTES ? parseZimHeader(header) : null
            if (parsed) {
              valid = true
              articleCount = parsed.articleCount
              uuid = parsed.uuid
            }
          } finally {
            await handle.close()
          }
        } catch {
          // Unreadable file: still list it so the user can delete it.
        }
        found.push({ filename: name, sizeBytes: stat.size, mtime: stat.mtime.toISOString(), articleCount, uuid, valid })
      } catch {
        // File vanished during scan.
      }
    }
    found.sort((a, b) => a.filename.localeCompare(b.filename))
    return found
  }

  #bookFrom(filename, scanEntry, meta) {
    const curated = this.catalog.resourceBySeries.get(zimSeries(filename)) || null
    const title = meta.title || curated?.title || guessZimTitle(filename)
    const year = /(\d{4}-\d{2})/.exec(filename)?.[1] || null
    return {
      id: scanEntry.uuid || stableId(filename),
      path: filename,
      title,
      description: meta.description || curated?.description,
      language: meta.language || curated?.language || (/^[a-z]+_[a-z]{2,3}_/.exec(filename)?.[1] ?? undefined),
      creator: meta.creator,
      publisher: meta.publisher,
      name: meta.name || filename.replace(/\.zim$/i, ''),
      flavour: meta.flavour,
      tags: meta.tags,
      date: meta.date || year || undefined,
      articleCount: scanEntry.articleCount ?? undefined,
      size: Math.floor(scanEntry.sizeBytes / 1024),
    }
  }

  /** Regenerate kiwix-library.xml from the files on disk. Cheap and idempotent. */
  async syncLibraryXml({ force = false } = {}) {
    const found = await this.scan()
    const data = this.data()
    const present = new Set(found.map((entry) => entry.filename))
    let metaChanged = false
    for (const filename of Object.keys(data.zims)) {
      if (!present.has(filename)) {
        delete data.zims[filename]
        metaChanged = true
      }
    }
    const books = found.map((entry) => {
      const meta = data.zims[entry.filename] || {}
      return this.#bookFrom(entry.filename, entry, meta)
    })
    const xml = buildKiwixLibraryXml(books)
    let existing = null
    try {
      existing = await fs.readFile(this.libraryFile(), 'utf8')
    } catch {
      existing = null
    }
    if (force || existing !== xml) {
      await writeFileAtomic(this.libraryFile(), xml, { mode: 0o644 })
    }
    if (metaChanged) this.store.scheduleSave()
    this.lastSyncAt = Date.now()
    return { books, found }
  }

  async list() {
    const { found } = await this.syncLibraryXml()
    const data = this.data()
    const catalogActive = new Set(
      this.jobs.jobs
        .filter((job) => job.type === 'zim.download' && ['queued', 'running'].includes(job.status))
        .map((job) => job.meta?.filename),
    )
    const items = found.map((entry) => {
      const meta = data.zims[entry.filename] || {}
      const curated = this.catalog.resourceBySeries.get(zimSeries(entry.filename)) || null
      const book = this.#bookFrom(entry.filename, entry, meta)
      return {
        filename: entry.filename,
        title: book.title,
        description: book.description || '',
        language: meta.language || curated?.language || '',
        creator: meta.creator || '',
        date: meta.date || book.date || null,
        sizeBytes: entry.sizeBytes,
        articleCount: entry.articleCount,
        valid: entry.valid,
        source: meta.source || (curated ? 'curated' : 'manual'),
        resourceId: meta.resourceId || curated?.id || null,
        wikipedia: Boolean(meta.wikipedia),
        installedAt: meta.installedAt || entry.mtime,
        downloading: false,
      }
    })
    const downloads = this.jobs.jobs
      .filter((job) => job.type === 'zim.download' && ['queued', 'running'].includes(job.status))
      .map((job) => ({
        jobId: job.id,
        filename: job.meta?.filename || '',
        title: job.meta?.jobTitle || job.title,
        status: job.status,
        progress: job.progress,
        bytes: job.bytes,
        totalBytes: job.totalBytes,
        message: job.message,
      }))
    return {
      items,
      downloads,
      activeFilenames: [...catalogActive],
      totalSizeBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
      libraryFile: this.libraryFile(),
      libraryXml: await fs.readFile(this.libraryFile(), 'utf8').catch(() => ''),
      kiwixInstalled: Boolean(this.stateStore?.data.services?.kiwix?.installed),
    }
  }

  // ── Downloads ──────────────────────────────────────────────────────────────

  #activeFor(filename) {
    return this.jobs.findActive('zim.download', (job) => job.meta?.filename === filename)
  }

  async #isInstalledOnDisk(filename) {
    try {
      await fs.access(path.join(this.zimDir(), filename))
      return true
    } catch {
      return false
    }
  }

  /** Any edition of a curated archive counts as having it. */
  async #hasEdition(filename) {
    const series = zimSeries(filename)
    const names = await fs.readdir(this.zimDir()).catch(() => [])
    return names.some((name) => name.endsWith('.zim') && zimSeries(name) === series)
  }

  async createDownloadJob(meta) {
    const filename = meta.sourceId ? safeFilename(meta.filename, { extensions: ['.zim'] }) : deriveZimFilename(meta.url)
    const replaces = Array.isArray(meta.replaces) ? meta.replaces.map((name) => safeFilename(name, { extensions: ['.zim'] })) : []
    const existing = this.#activeFor(filename)
    if (existing) throw httpError(409, 'download_in_progress', `"${filename}" is already downloading (job ${existing.id}).`)
    if (meta.resourceId && !replaces.length ? await this.#hasEdition(filename) : await this.#isInstalledOnDisk(filename)) {
      throw httpError(409, 'already_installed', `"${filename}" is already in your library.`)
    }
    const title = meta.title || guessZimTitle(filename)
    return this.jobs.create({
      type: 'zim.download',
      title: `Downloading ${title}`,
      meta: {
        url: meta.url,
        filename,
        jobTitle: title,
        title,
        description: cleanMetaValue(meta.description),
        language: cleanMetaValue(meta.language, 20),
        creator: cleanMetaValue(meta.creator, 120),
        publisher: cleanMetaValue(meta.publisher, 120),
        name: cleanMetaValue(meta.name, 120),
        flavour: cleanMetaValue(meta.flavour, 40),
        tags: cleanMetaValue(meta.tags, 300),
        date: cleanMetaValue(meta.date, 20),
        resourceId: meta.resourceId || null,
        replaces,
        sourceId: meta.sourceId || null,
        wikipedia: Boolean(meta.wikipedia),
        source: meta.source || 'curated',
        collectionIds: Array.isArray(meta.collectionIds) ? meta.collectionIds.slice(0, 20) : [],
      },
      totalBytes: Math.max(0, Number(meta.sizeBytes) || 0),
    })
  }

  async installCurated(resourceId) {
    const found = this.catalog.findCuratedResource(resourceId)
    if (!found) throw httpError(404, 'resource_not_found', 'That library resource is not in the curated catalog.')
    const { resource } = found
    return this.publicJob(await this.createDownloadJob({
      url: resource.url,
      title: resource.title,
      description: resource.description,
      language: resource.language,
      date: resource.version,
      resourceId: resource.id,
      source: 'curated',
    }))
  }

  async installWikipedia(optionId) {
    const option = this.catalog.findWikipediaOption(optionId)
    if (!option) throw httpError(404, 'wikipedia_option_not_found', 'That Wikipedia option does not exist.')
    if (!option.url) return { skipped: true }
    // One Wikipedia at a time: the previous one goes away once the new one is verified.
    const target = zimSeries(option.url.split('/').pop())
    const { items } = await this.list()
    if (items.some((item) => zimSeries(item.filename) === target)) throw httpError(409, 'already_installed', 'That Wikipedia edition is already in your library.')
    const replaces = items.filter((item) => item.wikipedia || this.catalog.resourceBySeries.get(zimSeries(item.filename))?.wikipedia).map((item) => item.filename)
    return this.publicJob(await this.createDownloadJob({
      url: option.url,
      title: `Wikipedia — ${option.name}`,
      description: option.description,
      language: 'en',
      date: option.version,
      resourceId: `wikipedia-${option.id}`,
      wikipedia: true,
      replaces,
      source: 'wikipedia',
    }))
  }

  async installRemote(entry) {
    if (!entry || typeof entry !== 'object') throw httpError(400, 'invalid_body', 'An entry object is required.')
    return this.publicJob(await this.createDownloadJob({
      url: String(entry.url || ''),
      title: entry.title,
      description: entry.description,
      language: entry.language,
      creator: entry.creator,
      name: entry.name,
      flavour: entry.flavour,
      tags: entry.tags,
      date: entry.updated,
      sizeBytes: entry.sizeBytes,
      source: 'remote',
    }))
  }

  publicJob(job) {
    return this.jobs.publicJob(job)
  }

  /** Queue every missing resource of a built-in tier or a custom collection. */
  async installCollection(collectionId) {
    const data = this.data()
    const builtin = this.collectionsFromCatalog().find((entry) => entry.id === collectionId)
    const custom = data.collections.find((entry) => entry.id === collectionId)
    const collection = builtin || custom
    if (!collection) throw httpError(404, 'collection_not_found', 'That collection does not exist.')
    const queued = []
    const skipped = []
    for (const resourceId of collection.resourceIds) {
      const found = this.catalog.findCuratedResource(resourceId)
      if (!found) {
        skipped.push({ resourceId, reason: 'not_in_catalog' })
        continue
      }
      const filename = found.resource.url.split('/').pop()
      if (await this.#hasEdition(filename)) {
        skipped.push({ resourceId, reason: 'already_installed' })
        continue
      }
      try {
        const job = await this.installCurated(resourceId)
        queued.push({ resourceId, jobId: job.id, title: found.resource.title })
      } catch (error) {
        if (error?.code === 'download_in_progress') {
          skipped.push({ resourceId, reason: 'download_in_progress' })
        } else {
          skipped.push({ resourceId, reason: error?.message || 'failed' })
        }
      }
    }
    return { collectionId, queued, skipped }
  }

  async deleteZim(rawFilename) {
    const filename = safeFilename(String(rawFilename || ''), { extensions: ['.zim'] })
    if (this.#activeFor(filename)) {
      throw httpError(409, 'download_in_progress', 'Cancel the active download before deleting this file.')
    }
    const file = resolveInside(this.zimDir(), filename)
    try {
      await fs.access(file)
    } catch {
      throw httpError(404, 'zim_not_found', 'That ZIM file is not in your library.')
    }
    await fs.rm(file, { force: true })
    const data = this.data()
    delete data.zims[filename]
    this.store.scheduleSave()
    await this.syncLibraryXml()
    return { removed: true, filename }
  }

  // ── Remote OPDS explorer ───────────────────────────────────────────────────

  async explore({ q = '', lang = '', tag = '', count = 24, start = 0 } = {}) {
    const limit = Math.min(Math.max(Number.parseInt(count, 10) || 24, 1), 48)
    const offset = Math.max(Number.parseInt(start, 10) || 0, 0)
    const params = new URLSearchParams()
    if (String(q).trim()) params.set('q', String(q).trim().slice(0, 120))
    if (String(lang).trim()) params.set('lang', String(lang).trim().slice(0, 12))
    if (String(tag).trim()) params.set('tag', String(tag).trim().slice(0, 60))
    params.set('count', String(limit))
    params.set('start', String(offset))
    const url = `${this.config.opdsUrl}?${params.toString()}`
    let response
    try {
      response = await fetchWithTimeout(url, { headers: { Accept: 'application/atom+xml, application/xml;q=0.9' } }, 20_000, this.fetch)
    } catch (error) {
      throw httpError(502, 'opds_unreachable', `The Kiwix catalog could not be reached. Check the internet connection. (${error.message})`)
    }
    if (!response.ok) {
      throw httpError(502, 'opds_error', `The Kiwix catalog returned HTTP ${response.status}.`)
    }
    const xml = await response.text()
    const entries = parseOpdsEntries(xml)
    const { found } = await this.syncLibraryXml()
    const installed = new Set(found.map((entry) => entry.filename))
    const active = new Set(
      this.jobs.jobs
        .filter((job) => job.type === 'zim.download' && ['queued', 'running'].includes(job.status))
        .map((job) => job.meta?.filename),
    )
    const items = entries.map((entry) => ({
      ...entry,
      installed: installed.has(entry.filename),
      downloading: active.has(entry.filename),
    }))
    return { items, count: items.length, start: offset, nextStart: items.length === limit ? offset + limit : null }
  }

  // ── Collections catalog ────────────────────────────────────────────────────

  collectionsFromCatalog() {
    const result = []
    for (const category of this.catalog.curated.categories || []) {
      for (const tier of category.tiers || []) {
        result.push({
          id: tier.slug,
          name: `${category.name}: ${tier.name}`,
          category: category.name,
          categoryIcon: category.icon || 'book',
          description: tier.description || '',
          recommended: Boolean(tier.recommended),
          resourceIds: (tier.resources || []).map((resource) => resource.id),
          totalSizeMb: (tier.resources || []).reduce((sum, resource) => sum + (Number(resource.sizeMb) || 0), 0),
          builtin: true,
        })
      }
    }
    return result
  }

  async collections() {
    const data = this.data()
    const { found } = await this.syncLibraryXml()
    const installed = new Set(found.map((entry) => zimSeries(entry.filename)))
    const activeSeries = new Set(this.jobs.jobs
      .filter((job) => job.type === 'zim.download' && ['queued', 'running'].includes(job.status))
      .map((job) => zimSeries(job.meta?.filename)))
    const decorate = (collection) => {
      const resources = collection.resourceIds.map((resourceId) => {
        const entry = this.catalog.findCuratedResource(resourceId)
        if (!entry) return null
        const series = zimSeries(entry.resource.url.split('/').pop())
        return {
          id: entry.resource.id,
          title: entry.resource.title,
          description: entry.resource.description || '',
          sizeMb: entry.resource.sizeMb || 0,
          language: entry.resource.language || '',
          version: entry.resource.version || null,
          installed: installed.has(series),
          downloading: activeSeries.has(series),
        }
      }).filter(Boolean)
      return {
        ...collection,
        resources,
        installedCount: resources.filter((resource) => resource.installed).length,
        totalCount: resources.length,
        installedSizeMb: resources.filter((resource) => resource.installed).reduce((sum, resource) => sum + resource.sizeMb, 0),
      }
    }
    const builtin = this.collectionsFromCatalog().map(decorate)
    const custom = data.collections.map((collection) => decorate({ ...collection, builtin: false }))
    return { builtin, custom: custom.filter((collection) => collection.totalCount > 0), wikipedia: this.catalog.curated.wikipediaOptions || [] }
  }

  async createCollection(payload) {
    const name = String(payload?.name ?? '').trim()
    if (name.length < 2 || name.length > 60) throw httpError(400, 'invalid_name', 'Collection name must be between 2 and 60 characters.')
    const description = String(payload?.description ?? '').trim().slice(0, 300)
    const ids = Array.isArray(payload?.resourceIds) ? [...new Set(payload.resourceIds.map(String))] : []
    if (!ids.length) throw httpError(400, 'invalid_resources', 'Choose at least one resource for the collection.')
    if (ids.length > 60) throw httpError(400, 'invalid_resources', 'A collection can hold at most 60 resources.')
    for (const id of ids) {
      if (!this.catalog.findCuratedResource(id)) throw httpError(400, 'invalid_resources', `Unknown resource: ${id}`)
    }
    const collection = { id: uid('col'), name, description, resourceIds: ids, createdAt: nowIso() }
    this.data().collections.push(collection)
    this.store.scheduleSave()
    return collection
  }

  async deleteCollection(id) {
    const list = this.data().collections
    const index = list.findIndex((entry) => entry.id === id)
    if (index < 0) throw httpError(404, 'collection_not_found', 'That custom collection does not exist.')
    list.splice(index, 1)
    this.store.scheduleSave()
    return { removed: true, id }
  }

  // ── Download job handler ───────────────────────────────────────────────────

  /**
   * Kiwix hands every download to a volunteer mirror, so any public HTTPS host is
   * accepted once Kiwix itself redirected there. The content is still trusted only
   * through the SHA-256 that Kiwix publishes on its own servers.
   */
  async #open(startUrl, { headers = {}, signal, mirrors = false, custom = false }) {
    let current = startUrl
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await fetchWithTimeout(current, { redirect: 'manual', headers, signal }, 30_000, this.fetch)
      if (response.status < 300 || response.status >= 400 || response.status === 304) return response
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) throw permanent('The download server sent an invalid redirect.')
      const next = new URL(location, current)
      const sameFile = next.pathname.split('/').pop() === new URL(startUrl).pathname.split('/').pop()
      if (custom) {
        // Your own source must serve its files itself.
        if (next.origin !== new URL(startUrl).origin) throw permanent('The source redirected to a different server.')
        current = next.toString()
        continue
      }
      if (next.protocol !== 'https:' || !sameFile || (!mirrors && !isAllowedZimHost(next.hostname))) {
        throw permanent('The download was redirected to an address that is not allowed.')
      }
      if (!isAllowedZimHost(next.hostname)) await this.assertUrl(next.toString(), { label: 'Download mirror' })
      current = next.toString()
    }
    throw permanent('The download server redirected too many times.')
  }

  /** Kiwix keeps only recent editions, so catalog links age. Find the current one. */
  async #currentEdition(url, signal) {
    const directory = new URL('.', url)
    const response = await this.#open(directory.toString(), { signal })
    const newest = response.ok ? newestEdition(await response.text(), new URL(url).pathname.split('/').pop()) : null
    const replacement = newest ? new URL(newest, directory).toString() : null
    if (!replacement || replacement === url || !isAllowedZimUrl(replacement)) {
      throw permanent('This archive is no longer published by Kiwix. Look for a similar one in the Explorer.')
    }
    return replacement
  }

  async #publishedChecksum(url, signal, custom = false) {
    const response = await this.#open(`${url}.sha256`, { signal, custom })
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    if (!response.ok) throw new Error(`The checksum could not be read (HTTP ${response.status}).`)
    const checksum = /^([a-f0-9]{64})\b/i.exec((await response.text()).trim())?.[1]
    if (!checksum) throw permanent('Kiwix did not publish a valid checksum for this archive.')
    return checksum.toLowerCase()
  }

  /** One attempt: continue the partial file if possible and return its digest and size. */
  async #downloadOnce(job, ctx, partPath) {
    const hash = createHash('sha256')
    let received = (await fs.stat(partPath).catch(() => null))?.size || 0
    if (received) {
      ctx.progress({ message: `Checking the ${formatBytes(received)} already downloaded…` })
      for await (const chunk of createReadStream(partPath, { signal: ctx.signal })) hash.update(chunk)
    }
    ctx.progress({ message: 'Contacting download server…' })
    const response = await this.#open(job.meta.url, {
      headers: received ? { Range: `bytes=${received}-` } : {},
      signal: ctx.signal,
      mirrors: true,
      custom: Boolean(job.meta.sourceId),
    })
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') || '')
    if (response.status === 416 && received) {
      await response.body?.cancel().catch(() => {})
      // The file may already be complete; the checksum decides.
      return { digest: hash.digest('hex'), received }
    }
    if (received && !(response.status === 206 && Number(range?.[1]) === received)) {
      await response.body?.cancel().catch(() => {})
      await fs.rm(partPath, { force: true })
      throw new Error('The download server cannot resume; starting over.')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const message = `The download server returned HTTP ${response.status}.`
      throw response.status >= 500 || response.status === 429 ? new Error(message) : permanent(message)
    }
    if (!response.body) throw new Error('The download server sent an empty response.')

    const remaining = Number(response.headers.get('content-length')) || 0
    const total = range ? Number(range[2]) : remaining ? received + remaining : 0
    if (total > MAX_ZIM_BYTES) {
      await response.body.cancel().catch(() => {})
      throw permanent('The archive is larger than the 200 GB safety limit.')
    }
    try {
      await assertFreeSpace(this.zimDir(), remaining, 'This download')
    } catch (error) {
      await response.body.cancel().catch(() => {})
      throw permanent(error.message)
    }

    const source = Readable.fromWeb(response.body)
    const stalled = () => source.destroy(new Error('The download stalled.'))
    let watchdog = setTimeout(stalled, STALL_MS)
    try {
      await pipeline(source, async function* track(chunks) {
        for await (const chunk of chunks) {
          clearTimeout(watchdog)
          watchdog = setTimeout(stalled, STALL_MS)
          received += chunk.length
          if (received > MAX_ZIM_BYTES) throw permanent('The archive exceeded the 200 GB safety limit.')
          hash.update(chunk)
          const percent = total ? Math.floor((received / total) * 100) : 0
          ctx.progress({
            bytes: received,
            totalBytes: total || job.totalBytes || 0,
            progress: Math.min(99, percent),
            message: total ? `Downloading… ${percent}%` : `Downloading… ${formatBytes(received)}`,
          })
          yield chunk
        }
      }, createWriteStream(partPath, { flags: 'a' }), { signal: ctx.signal })
    } finally {
      clearTimeout(watchdog)
    }
    if (total && received < total) throw new Error('The connection closed before the download finished.')
    return { digest: hash.digest('hex'), received }
  }

  async #runDownload(job, ctx) {
    const custom = Boolean(job.meta?.sourceId)
    const source = custom ? (this.store.data.sources || []).find((entry) => entry.id === job.meta.sourceId) : null
    if (custom ? !source || !job.meta.url.startsWith(source.url) : !isAllowedZimUrl(job.meta?.url)) {
      throw new Error(custom ? 'The source of this download was removed.' : 'The download URL is not an allowed Kiwix HTTPS URL.')
    }
    const dir = this.zimDir()
    await ensureDir(dir)
    let filename
    let finalPath
    let partPath
    const locate = () => {
      filename = custom ? safeFilename(job.meta.filename, { extensions: ['.zim'] }) : deriveZimFilename(job.meta.url)
      finalPath = resolveInside(dir, filename)
      partPath = resolveInside(dir, `${filename}.part`)
    }
    locate()

    let checksum = null
    let result = null
    for (let failures = 0; !result;) {
      const before = (await fs.stat(partPath).catch(() => null))?.size || 0
      try {
        checksum ||= await this.#publishedChecksum(job.meta.url, ctx.signal, custom)
        if (!checksum && !custom) {
          const url = await this.#currentEdition(job.meta.url, ctx.signal)
          const edition = /_(\d{4}-\d{2})[a-z]?\.zim$/.exec(url)?.[1]
          ctx.setMeta({ url, filename: deriveZimFilename(url), ...(edition ? { date: edition } : {}) })
          locate()
          if (await this.#isInstalledOnDisk(filename)) throw permanent(`"${filename}" is already in your library.`)
          checksum = await this.#publishedChecksum(url, ctx.signal)
          if (!checksum) throw permanent('Kiwix did not publish a checksum for this archive.')
        }
        result = await this.#downloadOnce(job, ctx, partPath)
        if (checksum && result.digest !== checksum) {
          result = null
          await fs.rm(partPath, { force: true })
          throw new Error('The downloaded file did not match the checksum published by Kiwix.')
        }
      } catch (error) {
        if (ctx.signal.aborted) {
          await fs.rm(partPath, { force: true }).catch(() => {})
          throw Object.assign(new Error('Download cancelled'), { name: 'AbortError' })
        }
        // Attempts that made progress do not count: large files outlive many dropped connections.
        const after = (await fs.stat(partPath).catch(() => null))?.size || 0
        failures = after > before ? 1 : failures + 1
        if (error.permanent || error.code === 'ENOSPC' || failures >= MAX_ATTEMPTS) throw error
        this.logger?.debug('Download attempt failed; retrying.', { filename, error: error.message })
        ctx.progress({ message: `${truncate(error.message, 80)} Retrying…` })
        await sleep(this.retryDelayMs * 2 ** (failures - 1), undefined, { signal: ctx.signal }).catch(() => {})
      }
    }
    const received = result.received
    const meta = job.meta

    // Validate the archive header before making it visible to Kiwix.
    const handle = await fs.open(partPath, 'r')
    let valid = false
    try {
      const header = Buffer.alloc(ZIM_HEADER_BYTES)
      const { bytesRead } = await handle.read(header, 0, ZIM_HEADER_BYTES, 0)
      valid = bytesRead >= ZIM_HEADER_BYTES && Boolean(parseZimHeader(header))
    } finally {
      await handle.close()
    }
    if (!valid) {
      await fs.rm(partPath, { force: true }).catch(() => {})
      throw new Error('The downloaded file is not a valid ZIM archive.')
    }

    ctx.progress({ message: 'Finishing…', bytes: received })
    await fs.rm(finalPath, { force: true })
    await fs.rename(partPath, finalPath)
    const stat = await fs.stat(finalPath)

    const data = this.data()
    data.zims[filename] = {
      filename,
      title: meta.title || guessZimTitle(filename),
      description: meta.description,
      language: meta.language,
      creator: meta.creator,
      publisher: meta.publisher,
      name: meta.name,
      flavour: meta.flavour,
      tags: meta.tags,
      date: meta.date,
      resourceId: meta.resourceId || null,
      wikipedia: Boolean(meta.wikipedia),
      source: meta.source || 'curated',
      url: meta.url,
      sourceId: meta.sourceId || null,
      sizeBytes: stat.size,
      installedAt: nowIso(),
    }
    for (const old of meta.replaces || []) {
      if (old === filename) continue
      await fs.rm(resolveInside(dir, old), { force: true })
      delete data.zims[old]
    }
    if (data.contentUpdates) data.contentUpdates.items = data.contentUpdates.items.filter((item) => !meta.replaces?.includes(item.filename))
    this.store.scheduleSave()
    await this.syncLibraryXml()
    this.logger?.info('ZIM installed.', { filename, bytes: stat.size })
    return { message: `Installed ${meta.title || filename}`, totalBytes: stat.size, meta: { filename } }
  }
}
