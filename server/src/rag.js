import { promises as fs } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import {
  httpError,
  nowIso,
  uid,
  safeFilename,
  resolveInside,
  ensureDir,
  writeFileAtomic,
  chunkText,
  fetchWithTimeout,
  stripHtml,
  truncate,
} from './util.js'

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.xml', '.html', '.htm',
  '.yaml', '.yml', '.ini', '.conf', '.cfg', '.sh', '.py', '.js', '.mjs', '.ts', '.css',
  '.sql', '.rst', '.adoc', '.tex',
])
const MAX_TEXT_CHARS = 2_000_000
const MAX_PDF_INPUT_BYTES = 30 * 1024 * 1024
const MAX_PDF_STREAM_BYTES = 16 * 1024 * 1024
const EMBED_BATCH = 16
const UPSERT_BATCH = 64
export const QDRANT_COLLECTION = 'beacon_docs'

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'are', 'was', 'were', 'will', 'what',
  'how', 'why', 'when', 'where', 'which', 'who', 'whom', 'whose', 'into', 'onto', 'about', 'over',
  'under', 'between', 'after', 'before', 'then', 'than', 'them', 'they', 'their', 'there', 'here',
  'you', 'your', 'yours', 'can', 'could', 'should', 'would', 'does', 'did', 'done', 'been', 'being',
  'not', 'but', 'all', 'any', 'each', 'more', 'most', 'some', 'such', 'only', 'also', 'very', 'just',
  'como', 'para', 'que', 'con', 'los', 'las', 'una', 'uno', 'por', 'del', 'esta', 'este', 'son',
])

export function supportedExtension(filename) {
  return path.extname(String(filename || '')).toLowerCase()
}

export function isSupportedDocument(filename) {
  const ext = supportedExtension(filename)
  return ext === '.pdf' || TEXT_EXTENSIONS.has(ext)
}

export function vocabulary(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2 && word.length <= 40 && !STOPWORDS.has(word))
}

/** Deterministic UUID-shaped id for Qdrant point ids. */
export function uuidFromString(value) {
  const hash = crypto.createHash('sha256').update(String(value)).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

function decodePdfLiteral(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = raw[i + 1]
    if (next === undefined) break
    if (next === 'n') { out += '\n'; i += 1 } else if (next === 'r') { out += '\r'; i += 1 } else if (next === 't') { out += '\t'; i += 1 } else if (next === 'b') { out += '\b'; i += 1 } else if (next === 'f') { out += '\f'; i += 1 } else if (next === '\n') { i += 1 } else if (next === '\r') { i += raw[i + 2] === '\n' ? 2 : 1 } else if (/[0-7]/.test(next)) {
      let octal = next
      let extra = 1
      while (extra < 3 && /[0-7]/.test(raw[i + 1 + extra] || '')) {
        octal += raw[i + 1 + extra]
        extra += 1
      }
      out += String.fromCharCode(parseInt(octal, 8))
      i += extra
    } else {
      out += next
      i += 1
    }
  }
  return out
}

/**
 * Best-effort text extraction from PDF content streams (FlateDecode only).
 * Scanned image PDFs without a text layer return an empty string.
 */
export function extractPdfText(buffer) {
  const limit = Math.min(buffer.length, MAX_PDF_INPUT_BYTES)
  const source = buffer.subarray(0, limit).toString('latin1')
  const pieces = []
  let total = 0
  const streamPattern = /stream\r?\n/g
  let match
  while ((match = streamPattern.exec(source)) && total < MAX_TEXT_CHARS) {
    const start = match.index + match[0].length
    const end = source.indexOf('endstream', start)
    if (end < 0) break
    let data
    try {
      // Bounded: a tiny compressed stream can otherwise expand to gigabytes.
      data = zlib.inflateSync(buffer.subarray(start, Math.min(end, buffer.length)), { maxOutputLength: MAX_PDF_STREAM_BYTES })
    } catch {
      streamPattern.lastIndex = end + 9
      continue
    }
    streamPattern.lastIndex = end + 9
    const content = data.toString('latin1')
    if (!/\)\s*T[jJ]|T[Jj]\s*\[/.test(content) && !/BT/.test(content)) continue

    // Literal strings shown with Tj / TJ / ' / ".
    let chunk = ''
    const showPattern = /\((?:\\.|[^\\()])*\)\s*T[jJ]|\[(?:\\.|[^\]])*\]\s*T[Jj]|\((?:\\.|[^\\()])*\)\s*['"]/g
    let show
    while ((show = showPattern.exec(content))) {
      const raw = show[0]
      if (raw.startsWith('(')) {
        const inner = raw.slice(1, raw.lastIndexOf(')'))
        chunk += decodePdfLiteral(inner) + ' '
      } else {
        const array = raw.slice(0, raw.lastIndexOf(']'))
        const strings = array.matchAll(/\((?:\\.|[^\\()])*\)/g)
        for (const str of strings) {
          chunk += decodePdfLiteral(str[0].slice(1, -1))
        }
        chunk += ' '
      }
      if (chunk.length > 6000) {
        pieces.push(chunk.trim())
        chunk = ''
      }
    }
    if (chunk.trim()) pieces.push(chunk.trim())
    // Track newlines the content stream implies between text blocks.
    const breaks = (content.match(/ET/g) || []).length
    if (breaks > 1) pieces.push('\n')
    total = pieces.reduce((sum, piece) => sum + piece.length, 0)
  }
  return pieces
    .join(' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_TEXT_CHARS)
}

export function extractText(buffer, filename) {
  const ext = supportedExtension(filename)
  if (ext === '.pdf') {
    const text = extractPdfText(buffer)
    return {
      text,
      warning: text.length < 40 ? 'No text layer could be extracted from the PDF. Scanned PDFs need OCR before upload.' : null,
    }
  }
  if (!TEXT_EXTENSIONS.has(ext)) {
    throw httpError(400, 'unsupported_file', 'Only text, markdown, HTML, CSV, JSON, code and PDF files can be added to the knowledge library.')
  }
  let text = buffer.subarray(0, MAX_TEXT_CHARS * 4).toString('utf8').replace(/^\uFEFF/, '')
  if (ext === '.html' || ext === '.htm' || ext === '.xml') {
    text = stripHtml(text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '))
      .replace(/\. /g, '.\n')
      .replace(/\n{3,}/g, '\n\n')
  }
  return { text: text.slice(0, MAX_TEXT_CHARS), warning: null }
}

/** Score cached chunks by keyword overlap. Deterministic and dependency-free. */
export function scoreChunks(query, chunks, limit = 5) {
  const terms = [...new Set(vocabulary(query))]
  if (!terms.length || !Array.isArray(chunks) || !chunks.length) return []
  const scored = []
  for (const chunk of chunks) {
    const text = String(chunk.chunk || '').toLowerCase()
    if (!text) continue
    let score = 0
    let matched = 0
    for (const term of terms) {
      let index = text.indexOf(term)
      if (index < 0) continue
      matched += 1
      let count = 0
      while (index >= 0 && count < 8) {
        count += 1
        index = text.indexOf(term, index + term.length)
      }
      score += 1 + Math.log(count)
    }
    if (!matched) continue
    // Prefer chunks that cover more distinct query terms, then density.
    score *= 1 + matched / terms.length
    score /= Math.sqrt(Math.max(60, text.length) / 500)
    scored.push({
      docId: chunk.docId,
      title: chunk.title || chunk.filename || 'Document',
      filename: chunk.filename || '',
      chunk: chunk.chunk,
      chunkIndex: chunk.chunkIndex ?? chunk.index ?? 0,
      score: Number(score.toFixed(4)),
      matchedTerms: matched,
    })
  }
  scored.sort((a, b) => b.score - a.score || a.chunkIndex - b.chunkIndex)
  return scored.slice(0, limit)
}

/**
 * Document knowledge base: stores uploads in storage/kb_uploads, caches chunks
 * in storage/kb_index for keyword fallback, and mirrors vectors into Qdrant.
 */
export class RagService {
  constructor({ config, store, jobs, ollama, logger = null, fetchImpl = fetch }) {
    this.config = config
    this.store = store
    this.jobs = jobs
    this.ollama = ollama
    this.logger = logger
    this.fetch = fetchImpl
  }

  init() {
    this.registerJobs()
    if (!Array.isArray(this.store.data.documents)) this.store.data.documents = []
  }

  data() {
    if (!Array.isArray(this.store.data.documents)) this.store.data.documents = []
    return this.store.data
  }

  uploadsDir() {
    return path.join(this.config.storageDir, 'kb_uploads')
  }

  indexDir() {
    return path.join(this.config.storageDir, 'kb_index')
  }

  qdrantUrl() {
    return (this.config.qdrantUrl || 'http://beacon_qdrant:6333').replace(/\/+$/, '')
  }

  registerJobs() {
    this.jobs.register('rag.index', (job, ctx) => this.#runIndex(job, ctx), { resumable: true })
    this.jobs.register('rag.delete', (job, ctx) => this.#runDelete(job, ctx), { resumable: true })
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  listDocuments() {
    return this.data().documents
      .slice()
      .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)))
      .map((doc) => ({
        ...doc,
        indexing: Boolean(this.jobs.findActive('rag.index', (job) => job.meta?.docId === doc.id)),
        jobId: this.jobs.findActive('rag.index', (job) => job.meta?.docId === doc.id)?.id || null,
      }))
  }

  getDocument(id) {
    const doc = this.data().documents.find((entry) => entry.id === id)
    if (!doc) throw httpError(404, 'document_not_found', 'That document does not exist.')
    return doc
  }

  documentFilePath(doc) {
    return resolveInside(this.uploadsDir(), doc.storedName)
  }

  collections() {
    return [...new Set(this.data().documents.map((doc) => doc.collection).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  }

  #collectionName(value) {
    const name = String(value ?? '').trim()
    if (name.length > 60) throw httpError(400, 'invalid_collection', 'Collection names can be at most 60 characters.')
    return name
  }

  updateDocument(id, patch = {}) {
    const doc = this.getDocument(id)
    const next = {}
    if ('title' in patch) {
      next.title = String(patch.title ?? '').trim()
      if (!next.title || next.title.length > 160) throw httpError(400, 'invalid_title', 'The title must be between 1 and 160 characters.')
    }
    if ('collection' in patch) next.collection = this.#collectionName(patch.collection)
    if ('active' in patch) next.active = Boolean(patch.active)
    Object.assign(doc, next)
    this.store.scheduleSave()
    return doc
  }

  /** The readable text of a document, capped so it can be shown in a browser. */
  async documentText(id) {
    const doc = this.getDocument(id)
    const buffer = await fs.readFile(this.documentFilePath(doc)).catch(() => {
      throw httpError(404, 'document_not_found', 'The file of that document is missing.')
    })
    const { text } = extractText(buffer, doc.filename)
    const limit = 200_000
    return { id, title: doc.title, filename: doc.filename, text: text.slice(0, limit), truncated: text.length > limit }
  }

  /** Documents the assistant may use, optionally from one collection. */
  #searchable(collection) {
    return this.data().documents.filter((doc) => doc.active !== false && (!collection || doc.collection === collection))
  }

  async addDocument({ filename, buffer, mime = 'application/octet-stream', collection = '' }) {
    const group = this.#collectionName(collection)
    const cleanName = safeFilename(String(filename || ''))
    if (!isSupportedDocument(cleanName)) {
      throw httpError(400, 'unsupported_file', 'Only text, markdown, HTML, CSV, JSON, code and PDF files can be added to the knowledge library.')
    }
    if (!buffer || !buffer.length) throw httpError(400, 'empty_file', 'The uploaded file is empty.')
    if (buffer.length > this.config.maxUploadBytes) {
      throw httpError(413, 'file_too_large', `Files can be at most ${Math.round(this.config.maxUploadBytes / (1024 * 1024))} MB.`)
    }
    await ensureDir(this.uploadsDir())
    const id = uid('doc')
    const storedName = `${id}__${cleanName}`
    await fs.writeFile(resolveInside(this.uploadsDir(), storedName), buffer, { mode: 0o640 })
    const doc = {
      id,
      filename: cleanName,
      title: cleanName,
      mime: String(mime || 'application/octet-stream').slice(0, 120),
      sizeBytes: buffer.length,
      storedName,
      collection: group,
      active: true,
      uploadedAt: nowIso(),
      status: 'queued',
      chunks: 0,
      embedded: false,
      keywordIndexed: false,
      error: null,
      indexedAt: null,
    }
    this.data().documents.push(doc)
    this.store.scheduleSave()
    try {
      const job = this.jobs.create({
        type: 'rag.index',
        title: `Indexing ${cleanName}`,
        meta: { docId: id },
        totalBytes: buffer.length,
      })
      return { document: { ...doc, jobId: job.id } }
    } catch (error) {
      this.data().documents = this.data().documents.filter((entry) => entry.id !== id)
      await fs.rm(resolveInside(this.uploadsDir(), storedName), { force: true }).catch(() => {})
      this.store.scheduleSave()
      throw error
    }
  }

  async deleteDocument(id) {
    const doc = this.getDocument(id)
    const docs = this.data().documents
    const active = this.jobs.findActive('rag.index', (job) => job.meta?.docId === id)
    if (active) await this.jobs.cancel(active.id).catch(() => {})
    docs.splice(docs.indexOf(doc), 1)
    this.store.scheduleSave()
    await fs.rm(resolveInside(this.uploadsDir(), doc.storedName), { force: true }).catch(() => {})
    await fs.rm(resolveInside(this.indexDir(), `${doc.id}.json`), { force: true }).catch(() => {})
    try {
      this.jobs.create({ type: 'rag.delete', title: `Removing vectors for ${doc.filename}`, meta: { docId: id } })
    } catch (error) {
      this.logger?.debug('Could not queue vector cleanup.', { error: error.message })
    }
    return { removed: true, id }
  }

  async reindexDocument(id) {
    const doc = this.getDocument(id)
    if (this.jobs.findActive('rag.index', (job) => job.meta?.docId === id)) {
      throw httpError(409, 'indexing_in_progress', 'That document is already being indexed.')
    }
    const job = this.jobs.create({
      type: 'rag.index',
      title: `Reindexing ${doc.filename}`,
      meta: { docId: id, reindex: true },
      totalBytes: doc.sizeBytes,
    })
    return { jobId: job.id, documentId: id }
  }

  stats() {
    const docs = this.data().documents
    return {
      total: docs.length,
      indexed: docs.filter((doc) => doc.status === 'indexed').length,
      keywordOnly: docs.filter((doc) => doc.status === 'stored').length,
      indexing: docs.filter((doc) => ['queued', 'indexing'].includes(doc.status)).length,
      error: docs.filter((doc) => doc.status === 'error').length,
      chunks: docs.reduce((sum, doc) => sum + (doc.chunks || 0), 0),
    }
  }

  async qdrantStatus() {
    try {
      const body = await this.#qdrant('/collections', { timeoutMs: 2500 })
      const names = (body.result?.collections || []).map((collection) => collection.name)
      return { available: true, collectionReady: names.includes(QDRANT_COLLECTION) }
    } catch {
      return { available: false, collectionReady: false }
    }
  }

  async reindexAll() {
    const jobsQueued = []
    for (const doc of this.data().documents) {
      if (this.jobs.findActive('rag.index', (job) => job.meta?.docId === doc.id)) continue
      const job = this.jobs.create({
        type: 'rag.index',
        title: `Reindexing ${doc.filename}`,
        meta: { docId: doc.id, reindex: true },
        totalBytes: doc.sizeBytes,
      })
      jobsQueued.push({ documentId: doc.id, jobId: job.id })
    }
    return { queued: jobsQueued }
  }

  // ── Indexing ───────────────────────────────────────────────────────────────

  async #qdrant(pathname, { method = 'GET', body = null, signal = null, timeoutMs = 20_000 } = {}) {
    const headers = { Accept: 'application/json' }
    if (body !== null) headers['Content-Type'] = 'application/json'
    const response = await fetchWithTimeout(
      `${this.qdrantUrl()}${pathname}`,
      { method, headers, body: body === null ? undefined : JSON.stringify(body), signal },
      timeoutMs,
      this.fetch,
    )
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const error = new Error(`Qdrant returned HTTP ${response.status}: ${text.slice(0, 200)}`)
      error.status = response.status
      throw error
    }
    return response.json().catch(() => ({}))
  }

  async ensureCollection(size) {
    try {
      await this.#qdrant(`/collections/${QDRANT_COLLECTION}`, {
        method: 'PUT',
        body: { vectors: { size, distance: 'Cosine' } },
      })
      return true
    } catch (error) {
      if (error.status === 409 || /already exists/i.test(error.message)) return true
      throw error
    }
  }

  async #runIndex(job, ctx) {
    const doc = this.data().documents.find((entry) => entry.id === job.meta?.docId)
    if (!doc) return { message: 'Document was removed before indexing.' }
    doc.status = 'indexing'
    doc.error = null
    this.store.scheduleSave()
    try {
      ctx.progress({ message: 'Reading document…', progress: 5 })
      const buffer = await fs.readFile(this.documentFilePath(doc))
      const { text, warning } = extractText(buffer, doc.filename)
      const chunks = chunkText(text, { size: 900, overlap: 120 })
      if (!chunks.length) {
        throw new Error(warning || 'The document contains no readable text.')
      }
      ctx.progress({ message: `Preparing ${chunks.length} passages…`, progress: 25 })

      await ensureDir(this.indexDir())
      const cache = chunks.map((chunk, index) => ({
        docId: doc.id,
        filename: doc.filename,
        title: doc.title,
        chunk,
        index,
      }))
      await writeFileAtomic(
        resolveInside(this.indexDir(), `${doc.id}.json`),
        JSON.stringify({ docId: doc.id, filename: doc.filename, title: doc.title, chunks: cache, updatedAt: nowIso() }),
      )
      doc.chunks = chunks.length
      doc.keywordIndexed = true
      doc.status = 'stored'
      doc.embedded = false
      doc.error = null
      this.store.scheduleSave()

      // Try to embed + store vectors. Failure downgrades to keyword-only.
      let vectors = []
      let embedError = null
      for (let offset = 0; offset < chunks.length; offset += EMBED_BATCH) {
        if (ctx.signal.aborted) {
          const abort = new Error('Cancelled')
          abort.name = 'AbortError'
          throw abort
        }
        const batch = chunks.slice(offset, offset + EMBED_BATCH)
        let batchVectors = null
        try {
          batchVectors = await this.ollama.embed(batch, { signal: ctx.signal })
        } catch (error) {
          if (error?.name === 'AbortError' || ctx.signal.aborted) throw error
          embedError = error.message
        }
        if (!batchVectors) {
          embedError = embedError || 'The embedding model is not available in Ollama.'
          break
        }
        vectors.push(...batchVectors)
        ctx.progress({
          message: `Creating embeddings (${Math.min(offset + EMBED_BATCH, chunks.length)}/${chunks.length})…`,
          progress: 25 + Math.floor((Math.min(offset + EMBED_BATCH, chunks.length) / chunks.length) * 60),
        })
      }

      if (vectors.length !== chunks.length) {
        doc.status = 'stored'
        doc.error = `${embedError || 'AI embeddings are unavailable.'} Saved for keyword search only.`
        doc.indexedAt = nowIso()
        this.store.scheduleSave()
        return { message: `Indexed for keyword search only (${embedError || 'embeddings unavailable'}).`, meta: { embedded: false } }
      }

      try {
        ctx.progress({ message: 'Saving vectors…', progress: 90 })
        await this.ensureCollection(vectors[0].length)
        // Drop vectors from an earlier version of this document, then write in
        // batches that stay well under Qdrant's request size limit.
        await this.#deleteVectors(doc.id, ctx.signal)
        for (let offset = 0; offset < cache.length; offset += UPSERT_BATCH) {
          await this.#qdrant(`/collections/${QDRANT_COLLECTION}/points?wait=true`, {
            method: 'PUT',
            body: {
              points: cache.slice(offset, offset + UPSERT_BATCH).map((entry) => ({
                id: uuidFromString(`${doc.id}:${entry.index}`),
                vector: vectors[entry.index],
                payload: { docId: doc.id, filename: doc.filename, title: doc.title, chunk: entry.chunk, index: entry.index },
              })),
            },
            signal: ctx.signal,
            timeoutMs: 60_000,
          })
        }
      } catch (error) {
        if (error?.name === 'AbortError' || ctx.signal.aborted) throw error
        doc.status = 'stored'
        doc.embedded = false
        doc.error = `Vector database unavailable (${truncate(error.message, 160)}). Saved for keyword search only.`
        doc.indexedAt = nowIso()
        this.store.scheduleSave()
        return { message: 'Indexed for keyword search only (vector database unavailable).', meta: { embedded: false } }
      }

      doc.status = 'indexed'
      doc.embedded = true
      doc.error = null
      doc.indexedAt = nowIso()
      this.store.scheduleSave()
      this.logger?.info('Document indexed.', { documentId: doc.id, chunks: chunks.length })
      return { message: `Indexed ${doc.filename} (${chunks.length} passages)` }
    } catch (error) {
      if (error?.name === 'AbortError' || ctx.signal.aborted) {
        doc.status = doc.keywordIndexed ? 'stored' : 'error'
        doc.error = doc.keywordIndexed ? doc.error : 'Indexing was cancelled.'
        this.store.scheduleSave()
        throw error
      }
      doc.status = 'error'
      doc.error = error.message
      this.store.scheduleSave()
      throw error
    }
  }

  async #deleteVectors(docId, signal) {
    await this.#qdrant(`/collections/${QDRANT_COLLECTION}/points/delete?wait=true`, {
      method: 'POST',
      body: { filter: { must: [{ key: 'docId', match: { value: docId } }] } },
      signal,
      timeoutMs: 20_000,
    })
  }

  async #runDelete(job, ctx) {
    const docId = job.meta?.docId
    if (!docId) return { message: 'Nothing to remove.' }
    try {
      await this.#deleteVectors(docId, ctx.signal)
    } catch (error) {
      if (error?.name === 'AbortError' || ctx.signal.aborted) throw error
      // No collection means nothing to clean up. An unreachable database is normal
      // without the AI app, and search ignores vectors of unknown documents.
      if (error.status && error.status !== 404) throw error
    }
    return { message: 'Vectors removed' }
  }

  // ── Search ─────────────────────────────────────────────────────────────────

  async keywordSearch(query, { limit = 5, collection = null } = {}) {
    const docs = this.#searchable(collection)
    let best = []
    for (const doc of docs) {
      if (!doc.keywordIndexed) continue
      try {
        const raw = await fs.readFile(resolveInside(this.indexDir(), `${doc.id}.json`), 'utf8')
        const parsed = JSON.parse(raw)
        const chunks = (parsed.chunks || []).map((chunk) => ({ ...chunk, docId: doc.id, title: doc.title || chunk.title, filename: doc.filename || chunk.filename }))
        // Score one document at a time so the whole library never sits in memory.
        best = [...best, ...scoreChunks(query, chunks, limit)].sort((a, b) => b.score - a.score || a.chunkIndex - b.chunkIndex).slice(0, limit)
      } catch {
        // Cache missing: skip this document.
      }
    }
    return best
  }

  async semanticSearch(query, { limit = 5, signal = null, collection = null } = {}) {
    const known = new Map(this.#searchable(collection).map((doc) => [doc.id, doc]))
    if (!known.size) return []
    const vectors = await this.ollama.embed([String(query)], { signal, timeoutMs: 60_000 })
    if (!vectors || !vectors.length) return null
    const body = await this.#qdrant(`/collections/${QDRANT_COLLECTION}/points/search`, {
      method: 'POST',
      body: { vector: vectors[0], limit, with_payload: true, score_threshold: 0.15, filter: { must: [{ key: 'docId', match: { any: [...known.keys()] } }] } },
      signal,
      timeoutMs: 20_000,
    })
    return (body.result || [])
      .filter((hit) => hit.payload && known.has(hit.payload.docId))
      .map((hit) => ({
        docId: hit.payload.docId,
        title: known.get(hit.payload.docId).title || hit.payload.filename || 'Document',
        filename: hit.payload.filename || '',
        chunk: hit.payload.chunk || '',
        chunkIndex: hit.payload.index ?? 0,
        score: Number((Number(hit.score) || 0).toFixed(4)),
      }))
  }

  /**
   * Hybrid search: try semantic retrieval, fall back to keyword scoring when
   * embeddings or Qdrant are unavailable. Returns { mode, results }.
   */
  async search(query, { limit = 5, signal = null, collection = null } = {}) {
    try {
      const results = await this.semanticSearch(query, { limit, signal, collection })
      if (results && results.length) return { mode: 'semantic', results }
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      this.logger?.debug('Semantic search failed; using keyword search.', { error: error.message })
    }
    const results = await this.keywordSearch(query, { limit, collection })
    return { mode: 'keyword', results }
  }
}
