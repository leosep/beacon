import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { httpError, HttpError } from './util.js'

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

export const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
})

const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal', '.localhost', '.home.arpa']
const MAX_CONCURRENT_UPLOADS = 2

/**
 * Block DNS rebinding: a public website can point its own domain at a LAN
 * address, but the browser still sends that domain in the Host header. Addresses,
 * single-label names and local-only suffixes cannot be registered by an attacker.
 */
export function isAllowedHost(header, allowedHosts = []) {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9_.-]+)(?::\d{1,5})?$/i.exec(String(header || '').trim())
  if (!match) return false
  const host = match[1].toLowerCase().replace(/\.$/, '')
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) return true
  if (!host.includes('.')) return true
  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true
  return host === os.hostname().toLowerCase() || allowedHosts.includes(host)
}

export function bearerToken(req) {
  return /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(String(req.headers.authorization || ''))?.[1] || ''
}

export function clientAddress(req, config = {}) {
  if (config.trustProxy) {
    // The proxy appends the peer it saw, so only the last entry is trustworthy.
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()
    if (net.isIP(forwarded)) return forwarded
  }
  return req.socket.remoteAddress || 'unknown'
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pbf': 'application/x-protobuf',
  '.pmtiles': 'application/vnd.pmtiles',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
}

/** A handler can return `respond(status, body, headers)` for a non-200 JSON reply. */
export function respond(status, body = null, headers = {}) {
  return { __beaconResponse: true, status, body, headers }
}

function compilePattern(pattern) {
  const keys = []
  const source = pattern
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        keys.push(segment.slice(1))
        return '([^/]+)'
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  return { regex: new RegExp(`^${source}/?$`), keys }
}

/** Tiny pattern router: `:param` segments, exact method matching, 405 awareness. */
export class Router {
  constructor() {
    this.routes = []
  }

  /** Routes require an administrator session unless `access: 'public'` is given. */
  add(method, pattern, handler, { access = 'admin', stream = false } = {}) {
    const { regex, keys } = compilePattern(pattern)
    this.routes.push({ method: method.toUpperCase(), pattern, regex, keys, handler, access, stream })
    return this
  }

  get(pattern, handler, options) {
    return this.add('GET', pattern, handler, options)
  }

  post(pattern, handler, options) {
    return this.add('POST', pattern, handler, options)
  }

  put(pattern, handler, options) {
    return this.add('PUT', pattern, handler, options)
  }

  patch(pattern, handler, options) {
    return this.add('PATCH', pattern, handler, options)
  }

  delete(pattern, handler, options) {
    return this.add('DELETE', pattern, handler, options)
  }

  match(method, pathname) {
    const wanted = method === 'HEAD' ? 'GET' : method
    const allowed = new Set()
    for (const route of this.routes) {
      const found = route.regex.exec(pathname)
      if (!found) continue
      if (route.method !== wanted) {
        allowed.add(route.method)
        if (route.method === 'GET') allowed.add('HEAD')
        continue
      }
      const params = {}
      route.keys.forEach((key, index) => {
        params[key] = found[index + 1]
      })
      return { route, params, allowed: [] }
    }
    return { route: null, params: {}, allowed: [...allowed] }
  }
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      // ignore
    }
    return
  }
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  })
  if (res.req?.method === 'HEAD') res.end()
  else res.end(body)
}

export function sendError(res, status, code, message, { details = undefined, headers = {} } = {}) {
  const error = { code, message }
  if (details !== undefined) error.details = details
  sendJson(res, status, { error }, headers)
}

/** Read a request body with a hard byte limit. Rejects with 413 when exceeded. */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    const label = limit >= 1024 * 1024 ? `${Math.round((limit / (1024 * 1024)) * 10) / 10} MB` : `${Math.round(limit / 1024)} KB`
    if (Number.isFinite(declared) && declared > limit) {
      reject(httpError(413, 'payload_too_large', `The request body is larger than the ${label} limit.`))
      return
    }
    const chunks = []
    let total = 0
    let exceeded = false
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    req.on('data', (chunk) => {
      total += chunk.length
      if (exceeded) return
      if (total > limit) {
        exceeded = true
        chunks.length = 0
        req.pause()
        finish(reject, httpError(413, 'payload_too_large', `The request body is larger than the ${label} limit.`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(resolve, Buffer.concat(chunks)))
    req.on('error', (error) => finish(reject, error))
    req.on('aborted', () => finish(reject, httpError(400, 'request_aborted', 'The request was aborted by the client.')))
  })
}

function splitHeaderParams(value) {
  // Splits `name="a"; filename="b"` on semicolons that are outside quotes.
  const parts = []
  let current = ''
  let quoted = false
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]
    if (char === '"' && value[i - 1] !== '\\') quoted = !quoted
    if (char === ';' && !quoted) {
      parts.push(current)
      current = ''
    } else {
      current += char
    }
  }
  if (current) parts.push(current)
  return parts
}

function headerParam(header, key) {
  for (const part of splitHeaderParams(header)) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim().toLowerCase() !== key) continue
    let raw = part.slice(index + 1).trim()
    if (raw.startsWith('"') && raw.endsWith('"')) {
      raw = raw.slice(1, -1).replace(/\\(.)/g, '$1')
      return { value: raw, encoded: false }
    }
    return { value: raw, encoded: true }
  }
  return null
}

/**
 * Parse a multipart/form-data body from a Buffer. Bounded by the caller's body
 * limit, so no extra size checks are required here.
 */
export function parseMultipart(buffer, contentType) {
  const header = String(contentType || '')
  if (!/^multipart\/form-data/i.test(header)) {
    throw httpError(400, 'invalid_multipart', 'The upload must use multipart/form-data.')
  }
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(header)
  if (!boundaryMatch) throw httpError(400, 'invalid_multipart', 'The upload is missing its multipart boundary.')
  const delimiter = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`)
  const fields = Object.create(null)
  const files = []
  let position = buffer.indexOf(delimiter)
  if (position < 0) throw httpError(400, 'invalid_multipart', 'The upload is missing its multipart boundary.')

  while (position >= 0) {
    let cursor = position + delimiter.length
    if (buffer[cursor] === 0x2d && buffer[cursor + 1] === 0x2d) break
    if (buffer[cursor] === 0x0d && buffer[cursor + 1] === 0x0a) cursor += 2
    else if (buffer[cursor] === 0x0a) cursor += 1
    else throw httpError(400, 'invalid_multipart', 'The multipart body is malformed.')

    let nextDelimiter = -1
    let partEnd = -1
    let searchFrom = cursor
    for (;;) {
      const candidate = buffer.indexOf(delimiter, searchFrom)
      if (candidate < 0) break
      const before = candidate - 1
      if (before >= cursor && buffer[before] === 0x0a) {
        if (candidate - 2 >= cursor && buffer[candidate - 2] === 0x0d) {
          partEnd = candidate - 2
        } else {
          partEnd = candidate - 1
        }
        nextDelimiter = candidate
        break
      }
      searchFrom = candidate + delimiter.length
    }
    if (nextDelimiter < 0) throw httpError(400, 'invalid_multipart', 'The multipart body is truncated.')

    const part = buffer.subarray(cursor, partEnd)
    let separator = part.indexOf('\r\n\r\n')
    let separatorLength = 4
    if (separator < 0) {
      separator = part.indexOf('\n\n')
      separatorLength = 2
    }
    if (separator < 0) throw httpError(400, 'invalid_multipart', 'A multipart section is missing its headers.')
    const head = part.subarray(0, separator).toString('utf8')
    const content = part.subarray(separator + separatorLength)
    const headers = {}
    for (const line of head.split(/\r?\n/)) {
      const index = line.indexOf(':')
      if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim()
    }
    const disposition = headers['content-disposition'] || ''
    const name = headerParam(disposition, 'name')
    if (!name) throw httpError(400, 'invalid_multipart', 'A multipart section is missing its field name.')
    const filename = headerParam(disposition, 'filename')
    const filenameStar = /filename\*\s*=\s*[^']*'[^']*'([^;\s]+)/i.exec(disposition)
    if (filename || filenameStar) {
      if (files.length >= 8) throw httpError(400, 'too_many_files', 'Upload one file at a time.')
      let clean = filename ? filename.value : filenameStar[1]
      if (!filename || filename.encoded) {
        try {
          clean = decodeURIComponent(clean)
        } catch {
          // Keep the raw value when it is not valid percent-encoding.
        }
      }
      files.push({
        field: name.value,
        filename: clean,
        contentType: headers['content-type'] || 'application/octet-stream',
        data: content, // A view: copying would double memory use on a 1 GB board.
      })
    } else if (name.value.endsWith('[]')) {
      const key = name.value.slice(0, -2)
      if (!Array.isArray(fields[key])) fields[key] = []
      fields[key].push(content.toString('utf8'))
    } else {
      fields[name.value] = content.toString('utf8')
    }
    position = nextDelimiter
  }
  return { fields, files }
}

export async function parseJsonBody(buffer) {
  if (!buffer || !buffer.length) return {}
  let parsed
  try {
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch {
    throw httpError(400, 'invalid_json', 'The request body is not valid JSON.')
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw httpError(400, 'invalid_body', 'The request body must be a JSON object or array.')
  }
  return parsed
}

function streamRange(file, res, start, end) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(file, { start, end })
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    stream.on('error', () => {
      try {
        res.destroy()
      } catch {
        // ignore
      }
      finish()
    })
    res.on('close', () => {
      stream.destroy()
      finish()
    })
    stream.on('end', finish)
    stream.pipe(res)
  })
}

/**
 * Serve a file with single-range HTTP Range support (needed by PMTiles and
 * large downloads). Returns without throwing when the client disconnected.
 */
export async function serveFileRange(req, res, { file, contentType = 'application/octet-stream', downloadName = null, cacheControl = 'no-store', extraHeaders = {} }) {
  const stat = await fsp.stat(file).catch(() => null)
  if (!stat || !stat.isFile()) throw httpError(404, 'file_not_found', 'That file does not exist.')
  const size = stat.size
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'Last-Modified': stat.mtime.toUTCString(),
    ...extraHeaders,
    ...SECURITY_HEADERS,
  }
  if (downloadName) {
    headers['Content-Disposition'] = `attachment; filename="${String(downloadName).replace(/[^A-Za-z0-9._-]/g, '_')}"`
  }
  const rangeHeader = req.headers.range
  if (rangeHeader && /^bytes=/i.test(String(rangeHeader))) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim())
    if (!match || (match[1] === '' && match[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...headers })
      res.end()
      return
    }
    let start
    let end
    if (match[1] === '') {
      const suffix = Number(match[2])
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...headers })
        res.end()
        return
      }
      start = Math.max(0, size - suffix)
      end = size - 1
    } else {
      start = Number(match[1])
      end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...headers })
      res.end()
      return
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`
    headers['Content-Length'] = end - start + 1
    res.writeHead(206, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    await streamRange(file, res, start, end)
    return
  }
  headers['Content-Length'] = size
  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  if (size === 0) {
    res.end()
    return
  }
  await streamRange(file, res, 0, size - 1)
}

export async function serveStatic(req, res, publicDir, pathname) {
  const base = path.resolve(publicDir)
  let rel = pathname.replace(/^\/+/, '')
  if (rel.includes('\0')) throw httpError(400, 'invalid_path', 'The request path is not valid.')
  let target = path.resolve(base, rel)
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw httpError(404, 'not_found', 'That page does not exist.')
  }
  let stat = await fsp.stat(target).catch(() => null)
  if (stat && stat.isDirectory()) {
    target = path.join(target, 'index.html')
    stat = await fsp.stat(target).catch(() => null)
  }
  if (!stat || !stat.isFile()) {
    if (path.extname(rel) === '') {
      rel = 'index.html'
      target = path.join(base, 'index.html')
      stat = await fsp.stat(target).catch(() => null)
    } else {
      stat = null
    }
  }
  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
    res.end('Not found')
    return
  }
  const modifiedSince = Date.parse(String(req.headers['if-modified-since'] || ''))
  if (Number.isFinite(modifiedSince) && Math.floor(stat.mtimeMs / 1000) * 1000 <= modifiedSince) {
    res.writeHead(304, { 'Last-Modified': stat.mtime.toUTCString(), ...SECURITY_HEADERS })
    res.end()
    return
  }
  const ext = path.extname(target).toLowerCase()
  const immutable = rel.startsWith('vendor/') || rel.startsWith('map-assets/') || rel.startsWith('brand/')
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': immutable ? 'public, max-age=86400' : 'no-cache',
    'Last-Modified': stat.mtime.toUTCString(),
    ...SECURITY_HEADERS,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  if (stat.size === 0) {
    res.end()
    return
  }
  await streamRange(target, res, 0, stat.size - 1)
}

/** Open a text/event-stream response and return a small send/close helper. */
export function startSse(res, headers = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...SECURITY_HEADERS,
    ...headers,
  })
  res.flushHeaders?.()
  let closed = false
  res.on('close', () => {
    closed = true
  })
  return {
    send(event, data) {
      if (closed || res.writableEnded) return false
      res.write(`event: ${event}\ndata: ${JSON.stringify(data ?? null)}\n\n`)
      return true
    },
    comment(text) {
      if (closed || res.writableEnded) return false
      res.write(`: ${String(text).replace(/[\r\n]+/g, ' ')}\n\n`)
      return true
    },
    close() {
      if (!res.writableEnded) res.end()
    },
    isClosed() {
      return closed || res.writableEnded
    },
  }
}

async function handleApi(req, res, router, app, url, pathname) {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  const method = req.method || 'GET'
  const { route, params, allowed } = router.match(method, normalized)
  if (!route) {
    if (allowed.length) {
      sendError(res, 405, 'method_not_allowed', 'That method is not supported for this endpoint.', {
        headers: { Allow: allowed.join(', ') },
      })
    } else {
      sendError(res, 404, 'not_found', 'That API endpoint does not exist.')
    }
    return
  }

  // Decide access before reading the body, so strangers cannot make the server buffer it.
  const token = bearerToken(req)
  if (route.access !== 'public' && !app.auth.verifyToken(token)) {
    const configured = app.auth.configured()
    sendError(res, 401, configured ? 'auth_required' : 'password_not_set', configured ? 'Sign in to continue.' : 'Create the administrator password first.', {
      headers: { 'WWW-Authenticate': 'Bearer realm="Beacon"', ...(req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0 ? { Connection: 'close' } : {}) },
    })
    return
  }

  const query = Object.create(null)
  for (const [key, value] of url.searchParams) query[key] = value

  const ctx = {
    req,
    res,
    app,
    method,
    path: normalized,
    url,
    params,
    query,
    body: {},
    token,
    client: clientAddress(req, app.config),
  }

  if (['POST', 'PUT', 'PATCH'].includes(method)) {
    const contentType = String(req.headers['content-type'] || '')
    if (route.stream) {
      // The handler reads the request itself, without buffering it.
      if (!/^application\/octet-stream\b/i.test(contentType)) throw httpError(415, 'unsupported_media_type', 'Send this request as application/octet-stream.')
      await finishApi(ctx, route)
      return
    }
    if (/^multipart\/form-data/i.test(contentType)) {
      if (route.access === 'public') throw httpError(415, 'unsupported_media_type', 'Send this request as application/json.')
      // Uploads are buffered in memory: bound how many can be held at once.
      if (app.activeUploads >= MAX_CONCURRENT_UPLOADS) {
        throw httpError(503, 'uploads_busy', 'Other uploads are in progress. Try again when they finish.')
      }
      app.activeUploads = (app.activeUploads || 0) + 1
      try {
        const limit = app.config.maxUploadBytes + 2 * 1024 * 1024
        const buffer = await readBody(req, limit)
        const parsed = parseMultipart(buffer, contentType)
        ctx.body = { fields: parsed.fields, files: parsed.files }
        await finishApi(ctx, route)
      } finally {
        app.activeUploads -= 1
      }
      return
    }
    const buffer = await readBody(req, route.access === 'public' ? 16 * 1024 : app.config.maxJsonBytes)
    if (buffer.length && !/^application\/json\b/i.test(contentType)) {
      throw httpError(415, 'unsupported_media_type', 'Send this request as application/json.')
    }
    ctx.body = await parseJsonBody(buffer)
  }
  await finishApi(ctx, route)
}

async function finishApi(ctx, route) {
  const { res } = ctx
  const result = await route.handler(ctx)
  if (result === undefined) return
  if (result && result.__beaconResponse) {
    if (result.body === undefined || result.body === null) {
      res.writeHead(result.status || 200, { 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...(result.headers || {}) })
      res.end()
    } else {
      sendJson(res, result.status || 200, result.body, result.headers || {})
    }
    return
  }
  sendJson(res, 200, result)
}

async function handleRequest(req, res, router, app) {
  if (!isAllowedHost(req.headers.host, app.config.allowedHosts)) {
    throw httpError(421, 'host_not_allowed', 'This address is not allowed. Open Beacon by IP address or local name, or add the name to BEACON_ALLOWED_HOSTS.')
  }
  let url
  try {
    url = new URL(req.url || '/', 'http://beacon.invalid')
  } catch {
    throw httpError(400, 'invalid_url', 'The request URL is not valid.')
  }
  let pathname
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    throw httpError(400, 'invalid_path', 'The request path is not valid.')
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    await handleApi(req, res, router, app, url, pathname)
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(res, 405, 'method_not_allowed', 'That method is not supported for this endpoint.', { headers: { Allow: 'GET, HEAD' } })
    return
  }
  await serveStatic(req, res, app.config.publicDir, pathname)
}

/** Create the HTTP server. Works with `server.listen(0)` in tests. */
export function createServer({ router, app }) {
  const logger = app.logger
  const { tlsCert, tlsKey } = app.config
  const tls = tlsCert && tlsKey ? { cert: fs.readFileSync(tlsCert), key: fs.readFileSync(tlsKey) } : null
  const listener = (req, res) => {
    const started = Date.now()
    handleRequest(req, res, router, app)
      .catch((error) => {
        if (res.headersSent) {
          try {
            res.end()
          } catch {
            // ignore
          }
        } else if (error instanceof HttpError) {
          // The rest of a rejected body is never read, so the connection cannot be reused.
          const abandon = [413, 415, 421, 503].includes(error.status) && !req.complete
          if (abandon) res.once('finish', () => setTimeout(() => req.destroy(), 500).unref())
          sendError(res, error.status, error.code, error.message, { details: error.details, headers: abandon ? { Connection: 'close' } : {} })
        } else {
          logger?.error('Unhandled request error.', { method: req.method, path: String(req.url).split('?')[0], error: error?.message || String(error) })
          sendError(res, 500, 'internal_error', 'An unexpected error occurred on the server.')
        }
      })
      .finally(() => {
        if (logger?.debugEnabled && !req.url?.startsWith('/api/jobs')) {
          logger.debug(`${req.method} ${req.url.split('?')[0]} → ${res.statusCode} (${Date.now() - started} ms)`)
        }
      })
  }
  const server = tls ? https.createServer(tls, listener) : http.createServer(listener)
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 70_000
  // Time allowed to receive one request, body included. Responses may stream longer.
  server.requestTimeout = 15 * 60_000
  server.maxConnections = 512
  return server
}
