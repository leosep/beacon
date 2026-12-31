import { createWriteStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { httpError, nowIso, uid, safeFilename, resolveInside, ensureDir, fetchWithTimeout, assertHttpUrl, assertFreeSpace, decodeEntities } from './util.js'
import { newestEdition, parseZimHeader, zimSeries } from './zim.js'

const MAX_SOURCES = 20
const MAX_ZIM_BYTES = 200 * 1024 * 1024 * 1024
const UPLOAD_CHUNK_BYTES = 64 * 1024 * 1024
const MAX_LISTING_BYTES = 4 * 1024 * 1024

/** Folders and archives of a plain web directory listing, limited to direct children. */
export function parseListing(html, baseUrl) {
  const base = new URL(baseUrl)
  const folders = new Set()
  const files = new Map()
  for (const match of String(html).matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)) {
    let url
    try {
      url = new URL(decodeEntities(match[1]), base)
    } catch {
      continue
    }
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) continue
    let name
    try {
      name = decodeURIComponent(url.pathname.slice(base.pathname.length))
    } catch {
      continue
    }
    if (/^[^/\\]+\/$/.test(name) && !name.startsWith('.')) folders.add(name.slice(0, -1))
    else if (/^[A-Za-z0-9][A-Za-z0-9._ ()-]*\.zim$/i.test(name)) files.set(name, `${base}${encodeURIComponent(name)}`)
  }
  return {
    folders: [...folders].sort(),
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([filename, url]) => ({ filename, url })),
  }
}

/** Library upkeep: newer editions, your own archives and additional download sources. */
export class ContentService {
  constructor({ zim, store, stateStore, jobs, logger = null, fetchImpl = fetch }) {
    this.zim = zim
    this.store = store
    this.stateStore = stateStore
    this.jobs = jobs
    this.logger = logger
    this.fetch = fetchImpl
    this.checking = null
  }

  // ── Newer editions ─────────────────────────────────────────────────────────

  updates() {
    const saved = this.store.data.contentUpdates || { checkedAt: null, items: [], failed: 0 }
    const installed = this.store.data.zims || {}
    const items = saved.items
      .filter((item) => installed[item.filename] || item.untracked)
      .map((item) => ({ ...item, downloading: Boolean(this.jobs.findActive('zim.download', (job) => job.meta?.replaces?.includes(item.filename))) }))
    return { ...saved, items, checking: Boolean(this.checking) }
  }

  checkUpdates() {
    this.checking ||= this.#check().finally(() => { this.checking = null })
    return this.checking
  }

  async #check() {
    const { items } = await this.zim.list()
    const known = this.store.data.zims || {}
    const listings = new Map()
    const list = (directory) => {
      if (!listings.has(directory)) {
        listings.set(directory, fetchWithTimeout(directory, {}, 30_000, this.fetch).then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.text()
        }))
      }
      return listings.get(directory)
    }
    const updates = []
    let failed = 0
    for (const item of items) {
      const meta = known[item.filename]
      if (meta?.sourceId) continue
      const url = meta?.url || this.zim.catalog.resourceBySeries.get(zimSeries(item.filename))?.url
      if (!url) continue
      try {
        const directory = new URL('.', url).toString()
        const newest = newestEdition(await list(directory), item.filename)
        const edition = (name) => /_(\d{4}-\d{2}[a-z]?)\.zim$/i.exec(name)?.[1] || ''
        if (newest && edition(newest) > edition(item.filename)) {
          updates.push({ filename: item.filename, title: item.title, newFilename: newest, url: new URL(newest, directory).toString(), edition: edition(newest), untracked: !meta })
        }
      } catch (error) {
        failed += 1
        this.logger?.debug('Could not check an archive for updates.', { filename: item.filename, error: error.message })
      }
    }
    this.store.data.contentUpdates = { checkedAt: nowIso(), items: updates, failed }
    this.store.scheduleSave()
    return this.updates()
  }

  /** Download the newer edition; the old file is removed only once the new one is verified. */
  async applyUpdate(filename) {
    const update = this.updates().items.find((item) => item.filename === filename)
    if (!update) throw httpError(404, 'update_not_found', 'There is no pending update for that archive. Check again.')
    if (update.downloading) throw httpError(409, 'download_in_progress', 'That update is already downloading.')
    const meta = this.store.data.zims?.[filename] || {}
    return this.zim.publicJob(await this.zim.createDownloadJob({ ...meta, title: update.title, url: update.url, date: update.edition, replaces: [filename] }))
  }

  async applyAll() {
    const queued = []
    const failed = []
    for (const item of this.updates().items) {
      if (item.downloading) continue
      try {
        queued.push((await this.applyUpdate(item.filename)).id)
      } catch (error) {
        failed.push({ filename: item.filename, error: error.message })
      }
    }
    return { queued, failed }
  }

  // ── Your own archives ──────────────────────────────────────────────────────

  /** Archives are larger than one request should carry, so browsers send them in parts. */
  async receivePart(rawName, { offset, total }, stream) {
    const filename = safeFilename(String(rawName || ''), { extensions: ['.zim'] })
    const start = Number(offset)
    const size = Number(total)
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(size) || size < 80 || size > MAX_ZIM_BYTES || start >= size) {
      throw httpError(400, 'invalid_upload', 'The upload position or size is not valid.')
    }
    const dir = this.zim.zimDir()
    await ensureDir(dir)
    const final = resolveInside(dir, filename)
    const part = resolveInside(dir, `${filename}.upload`)
    if (await fs.stat(final).catch(() => null)) throw httpError(409, 'already_installed', `"${filename}" is already in your library.`)
    if (start === 0) {
      await assertFreeSpace(dir, size, 'This file')
      await fs.rm(part, { force: true })
    }
    const current = (await fs.stat(part).catch(() => null))?.size || 0
    if (current !== start) throw httpError(409, 'upload_out_of_order', 'The upload was interrupted. Start it again.', { expected: current })
    let received = 0
    await pipeline(stream, async function* limit(chunks) {
      for await (const chunk of chunks) {
        received += chunk.length
        if (received > UPLOAD_CHUNK_BYTES || start + received > size) throw httpError(413, 'body_too_large', 'That part of the upload is too large.')
        yield chunk
      }
    }, createWriteStream(part, { flags: 'a', mode: 0o644 })).catch(async (error) => {
      await fs.truncate(part, start).catch(() => {})
      throw error
    })
    if (start + received < size) return { received: start + received, complete: false }
    const header = Buffer.alloc(80)
    const handle = await fs.open(part, 'r')
    try {
      await handle.read(header, 0, 80, 0)
    } finally {
      await handle.close()
    }
    if (!parseZimHeader(header)) {
      await fs.rm(part, { force: true })
      throw httpError(400, 'invalid_zim', 'That file is not a ZIM archive.')
    }
    await fs.rename(part, final)
    await this.zim.syncLibraryXml()
    this.logger?.info('ZIM uploaded.', { filename, bytes: size })
    return { received: size, complete: true, filename }
  }

  // ── Additional sources ─────────────────────────────────────────────────────

  sources() {
    if (!Array.isArray(this.store.data.sources)) this.store.data.sources = []
    return this.store.data.sources
  }

  addSource({ name, url } = {}) {
    const label = String(name ?? '').trim()
    if (label.length < 2 || label.length > 60) throw httpError(400, 'invalid_name', 'The source name must be between 2 and 60 characters.')
    // Your own mirror is usually on the local network, so private addresses are fine here.
    const parsed = assertHttpUrl(String(url ?? '').trim(), { allowPrivate: true, label: 'Source URL' })
    if (parsed.search || parsed.hash) throw httpError(400, 'invalid_url', 'Enter the address of a folder, without a query.')
    if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
    const list = this.sources()
    if (list.length >= MAX_SOURCES) throw httpError(409, 'too_many_sources', `You can add up to ${MAX_SOURCES} sources.`)
    if (list.some((source) => source.url === parsed.toString())) throw httpError(409, 'source_exists', 'That source is already in the list.')
    const source = { id: uid('src'), name: label, url: parsed.toString(), createdAt: nowIso() }
    list.push(source)
    this.store.scheduleSave()
    return source
  }

  removeSource(id) {
    const index = this.sources().findIndex((source) => source.id === id)
    if (index < 0) throw httpError(404, 'source_not_found', 'That source does not exist.')
    this.sources().splice(index, 1)
    this.store.scheduleSave()
    return { removed: true, id }
  }

  #source(id) {
    const source = this.sources().find((entry) => entry.id === id)
    if (!source) throw httpError(404, 'source_not_found', 'That source does not exist.')
    return source
  }

  #folderUrl(source, folder) {
    const segments = String(folder || '').split('/').filter(Boolean)
    if (segments.length > 8 || segments.some((segment) => segment.startsWith('.') || segment.includes('\\'))) {
      throw httpError(400, 'invalid_folder', 'That folder is not valid.')
    }
    return `${source.url}${segments.map((segment) => `${encodeURIComponent(segment)}/`).join('')}`
  }

  async browse(id, folder = '') {
    const url = this.#folderUrl(this.#source(id), folder)
    let html
    try {
      const response = await fetchWithTimeout(url, { redirect: 'error' }, 20_000, this.fetch)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      if (Number(response.headers.get('content-length')) > MAX_LISTING_BYTES) throw new Error('the listing is too large')
      html = (await response.text()).slice(0, MAX_LISTING_BYTES)
    } catch (error) {
      throw httpError(502, 'source_unreachable', `The source could not be read: ${error.message}`)
    }
    const listing = parseListing(html, url)
    const names = new Set((await this.zim.list()).items.map((item) => item.filename))
    return { ...listing, files: listing.files.map((file) => ({ ...file, installed: names.has(file.filename) })) }
  }

  async download(id, { folder = '', filename } = {}) {
    const source = this.#source(id)
    const name = safeFilename(String(filename || ''), { extensions: ['.zim'] })
    return this.zim.publicJob(await this.zim.createDownloadJob({
      url: `${this.#folderUrl(source, folder)}${encodeURIComponent(name)}`,
      filename: name,
      sourceId: source.id,
      source: 'custom',
    }))
  }

  /** Path of an archive left half-uploaded; removed at startup. */
  async cleanupUploads() {
    for (const name of await fs.readdir(this.zim.zimDir()).catch(() => [])) {
      if (name.endsWith('.zim.upload')) await fs.rm(path.join(this.zim.zimDir(), name), { force: true })
    }
  }
}
