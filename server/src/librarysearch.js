import { decodeEntities, fetchWithTimeout, httpError, stripHtml, truncate, chunkText } from './util.js'
import { scoreChunks, vocabulary } from './rag.js'

const MAX_ARTICLE_BYTES = 1024 * 1024

const tag = (xml, name) => new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(xml)?.[1] || ''

/** Parse the search feed that kiwix-serve returns with format=xml. */
export function parseSearchResults(xml) {
  return [...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map(([, item]) => {
    const book = tag(item, 'book')
    const rest = item.replace(/<book\b[^>]*>[\s\S]*?<\/book>/i, '')
    return {
      title: decodeEntities(stripHtml(tag(rest, 'title'))),
      path: decodeEntities(tag(rest, 'link').trim()),
      excerpt: truncate(stripHtml(decodeEntities(tag(rest, 'description'))).replace(/\s+/g, ' ').trim(), 320),
      book: decodeEntities(stripHtml(tag(book, 'title'))),
    }
  }).filter((hit) => hit.title && /^\/[^/\\]/.test(hit.path))
}

/** Full-text search over every installed archive, through the Kiwix app. */
export class LibrarySearch {
  constructor({ config, zim, services, logger = null, fetchImpl = fetch }) {
    this.config = config
    this.zim = zim
    this.services = services
    this.logger = logger
    this.fetch = fetchImpl
  }

  baseUrl() {
    return this.config.kiwixUrl.replace(/\/+$/, '')
  }

  /** Kiwix refuses to search books in different languages together, so ask once per language. */
  async #languageGroups() {
    const groups = new Map()
    const { books } = await this.zim.syncLibraryXml()
    for (const book of books) {
      const language = book.language || ''
      groups.set(language, [...(groups.get(language) || []), book.id])
    }
    return [...groups.values()].slice(0, 6)
  }

  async search(query, { limit = 20, signal } = {}) {
    const text = String(query ?? '').trim()
    if (text.length < 2 || text.length > 200) throw httpError(400, 'invalid_query', 'Search for 2 to 200 characters.')
    const kiwix = this.services.runtime('kiwix')
    if (!kiwix.installed) return { available: false, reason: 'not_installed', results: [] }
    const groups = await this.#languageGroups()
    let reached = groups.length === 0
    const pages = await Promise.all(groups.map(async (ids) => {
      const params = new URLSearchParams({ pattern: text, format: 'xml', pageLength: String(Math.min(limit, 50)) })
      for (const id of ids) params.append('books.id', id)
      try {
        const response = await fetchWithTimeout(`${this.baseUrl()}/search?${params}`, { signal }, 20_000, this.fetch)
        // Kiwix answers 404 when none of the books has a full-text index.
        if (response.status < 500) reached = true
        else this.logger?.warn('Kiwix could not search the library.', { status: response.status })
        return response.ok ? parseSearchResults(await response.text()) : []
      } catch (error) {
        if (signal?.aborted) throw error
        this.logger?.debug('Library search failed.', { error: error.message })
        return []
      }
    }))
    if (!reached) return { available: false, reason: 'unreachable', results: [] }
    // Interleave the languages so one large book does not hide the rest.
    const results = []
    for (let index = 0; results.length < limit && pages.some((page) => index < page.length); index += 1) {
      for (const page of pages) if (page[index] && results.length < limit) results.push(page[index])
    }
    return { available: true, results }
  }

  /** The passages of the best articles, used as sources by the assistant. */
  async passages(query, { articles = 3, limit = 3, signal } = {}) {
    // Kiwix matches every word, so drop the question's filler first.
    const terms = [...new Set(vocabulary(query))].slice(0, 8).join(' ')
    if (terms.length < 2) return []
    const { results } = await this.search(terms, { limit: articles, signal })
    const found = await Promise.all(results.map(async (hit) => {
      try {
        const response = await fetchWithTimeout(`${this.baseUrl()}${hit.path}`, { signal }, 10_000, this.fetch)
        if (!response.ok || Number(response.headers.get('content-length')) > MAX_ARTICLE_BYTES) return []
        const html = (await response.text()).slice(0, MAX_ARTICLE_BYTES)
        const body = stripHtml(html.replace(/<(script|style|head|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '))
        const chunks = chunkText(body, { size: 900, overlap: 100 }).map((chunk, index) => ({ chunk, index, title: hit.title }))
        return scoreChunks(query, chunks, 1).map((chunk) => ({ ...chunk, title: hit.title, book: hit.book, path: hit.path }))
      } catch (error) {
        if (signal?.aborted) throw error
        return []
      }
    }))
    return found.flat().slice(0, limit)
  }
}

