import { promises as fs } from 'node:fs'
import dns from 'node:dns/promises'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'

export class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function httpError(status, code, message, details) {
  return new HttpError(status, code, message, details)
}

export function nowIso() {
  return new Date().toISOString()
}

export function uid(prefix = '') {
  const value = crypto.randomUUID()
  return prefix ? `${prefix}_${value.replaceAll('-', '')}` : value
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

export async function pathExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export function parseJsonSafe(text, fallback = null) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export async function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    return fallback
  }
}

/**
 * Atomic write: the temporary file lives beside the destination so the final
 * rename never crosses filesystems and readers never observe a partial file.
 */
export async function writeFileAtomic(file, data, { mode } = {}) {
  await ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
  try {
    // Flush to the device before renaming: SD-card hosts lose power without warning.
    const handle = await fs.open(tmp, 'w', mode ?? 0o666)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true })
    throw error
  }
}

export async function writeJsonAtomic(file, value, options = {}) {
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, options)
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function slugify(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

/** Validate a filename supplied by a client. Never join untrusted paths directly. */
export function safeFilename(name, { extensions = null } = {}) {
  if (typeof name !== 'string') throw httpError(400, 'invalid_filename', 'A filename is required.')
  const value = name.trim()
  if (!value || value.length > 180) {
    throw httpError(400, 'invalid_filename', 'The filename is empty or too long.')
  }
  if (value.includes('/') || value.includes('\\') || value.includes('\0') || value.includes('..')) {
    throw httpError(400, 'invalid_filename', 'The filename contains forbidden path characters.')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._ ()+-]*$/.test(value)) {
    throw httpError(400, 'invalid_filename', 'Use only letters, numbers, dots, dashes, underscores and spaces.')
  }
  if (extensions) {
    const lower = value.toLowerCase()
    const allowed = Array.isArray(extensions) ? extensions : [extensions]
    if (!allowed.some((ext) => lower.endsWith(ext.toLowerCase()))) {
      throw httpError(400, 'invalid_filename', `The filename must end with ${allowed.join(', ')}.`)
    }
  }
  return value
}

export function resolveInside(baseDir, relative) {
  const base = path.resolve(baseDir)
  const target = path.resolve(base, relative)
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw httpError(400, 'path_outside_storage', 'The path escapes the configured storage directory.')
  }
  return target
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0
}

/** Expand a valid IPv6 literal into eight 16-bit numbers. */
function expandIpv6(ip) {
  let text = ip
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number)
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail] = text.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const fill = text.includes('::') ? 8 - left.length - right.length : 0
  const groups = [...left, ...Array(Math.max(0, fill)).fill('0'), ...right].map((group) => Number.parseInt(group, 16))
  return groups.length === 8 && groups.every(Number.isFinite) ? groups : null
}

export function isPrivateAddress(address) {
  const ip = String(address || '').replace(/^\[|\]$/g, '').split('%')[0]
  const family = net.isIP(ip)
  if (family === 4) {
    const n = ipv4ToInt(ip)
    const ranges = [
      ['0.0.0.0', 8],
      ['10.0.0.0', 8],
      ['100.64.0.0', 10],
      ['127.0.0.0', 8],
      ['169.254.0.0', 16],
      ['172.16.0.0', 12],
      ['192.0.0.0', 24],
      ['192.0.2.0', 24],
      ['192.168.0.0', 16],
      ['198.18.0.0', 15],
      ['198.51.100.0', 24],
      ['203.0.113.0', 24],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4],
    ]
    return ranges.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
      return (n & mask) === (ipv4ToInt(base) & mask)
    })
  }
  if (family === 6) {
    const lower = ip.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true
    if (lower.startsWith('ff')) return true
    // Addresses that embed IPv4: mapped (::ffff:a.b.c.d or ::ffff:7f00:1),
    // compatible (::a.b.c.d), NAT64 (64:ff9b::) and 6to4 (2002:).
    const groups = expandIpv6(lower)
    if (!groups) return true
    const embedded = (high, low) => isPrivateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
    const leadingZeros = groups.slice(0, 5).every((group) => group === 0)
    if (leadingZeros && (groups[5] === 0xffff || groups[5] === 0)) return embedded(groups[6], groups[7])
    if (groups[0] === 0x64 && groups[1] === 0xff9b) return embedded(groups[6], groups[7])
    if (groups[0] === 0x2002) return embedded(groups[1], groups[2])
    return false
  }
  return false
}

export function assertHttpUrl(value, { allowPrivate = false, label = 'URL' } = {}) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw httpError(400, 'invalid_url', `${label} is not a valid URL.`)
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw httpError(400, 'invalid_url', `${label} must use http:// or https://.`)
  }
  if (url.username || url.password) {
    throw httpError(400, 'invalid_url', `${label} must not contain embedded credentials.`)
  }
  if (!allowPrivate) {
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      throw httpError(400, 'url_not_public', `${label} must point to a public internet host.`)
    }
    if (net.isIP(host) && isPrivateAddress(host)) {
      throw httpError(400, 'url_not_public', `${label} must point to a public internet host.`)
    }
  }
  return url
}

/** Resolve DNS and reject URLs that target private or link-local networks (SSRF guard). */
export async function assertPublicHttpUrl(value, { label = 'URL' } = {}) {
  const url = assertHttpUrl(value, { label })
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw httpError(400, 'url_not_public', `${label} must point to a public internet host.`)
    return url
  }
  let records
  try {
    records = await dns.lookup(host, { all: true, verbatim: true })
  } catch {
    throw httpError(400, 'url_unresolvable', `Could not resolve the host for ${label}.`)
  }
  if (!records.length || records.some((entry) => isPrivateAddress(entry.address))) {
    throw httpError(400, 'url_not_public', `${label} resolves to a private or reserved address.`)
  }
  return url
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000, fetchImpl = fetch) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs)
  const outer = options.signal
  const onOuterAbort = () => controller.abort(outer.reason)
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason)
    else outer.addEventListener('abort', onOuterAbort, { once: true })
  }
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    if (outer) outer.removeEventListener('abort', onOuterAbort)
  }
}

function codePoint(value) {
  return Number.isInteger(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '\uFFFD'
}

export function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => codePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => codePoint(Number(dec)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

export function stripHtml(text) {
  return decodeEntities(String(text ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

export function truncate(text, max = 160) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…` : value
}

/** Free bytes on the filesystem that holds `dir`, or null when unknown. */
export async function freeBytes(dir) {
  try {
    const stats = await fs.statfs(dir)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

/** Refuse work that would fill the disk; a full SD card breaks every app at once. */
export async function assertFreeSpace(dir, neededBytes, what, reserveBytes = 512 * 1024 * 1024) {
  const free = await freeBytes(dir)
  if (free === null || !(neededBytes > 0) || neededBytes + reserveBytes <= free) return
  throw httpError(507, 'insufficient_storage', `${what} needs about ${formatBytes(neededBytes)} plus ${formatBytes(reserveBytes)} of headroom, but only ${formatBytes(free)} is free.`)
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n
  let index = -1
  do {
    value /= 1024
    index += 1
  } while (value >= 1024 && index < units.length - 1)
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[index]}`
}

export function parseSemver(value) {
  const match = String(value ?? '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || null,
  }
}

export function compareSemver(a, b) {
  const left = typeof a === 'string' ? parseSemver(a) : a
  const right = typeof b === 'string' ? parseSemver(b) : b
  if (!left || !right) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.prerelease === right.prerelease) return 0
  if (!left.prerelease) return 1
  if (!right.prerelease) return -1
  return left.prerelease > right.prerelease ? 1 : -1
}

/** True when `next` is a minor or patch update over `current` (same major). */
export function isMinorOrPatch(current, next) {
  const a = parseSemver(current)
  const b = parseSemver(next)
  if (!a || !b) return false
  return a.major === b.major && compareSemver(b, a) > 0
}

/** Window may wrap past midnight (for example 23:00 -> 04:00). Times are HH:MM. */
export function withinWindow(start, end, date = new Date()) {
  const parse = (value) => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''))
    if (!match) return null
    return Number(match[1]) * 60 + Number(match[2])
  }
  const from = parse(start)
  const to = parse(end)
  if (from === null || to === null) return false
  const minutes = date.getHours() * 60 + date.getMinutes()
  if (from === to) return true
  return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to
}

export function chunkText(text, { size = 900, overlap = 120 } = {}) {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!clean) return []
  if (clean.length <= size) return [clean]
  const chunks = []
  let cursor = 0
  while (cursor < clean.length) {
    let end = Math.min(clean.length, cursor + size)
    if (end < clean.length) {
      const boundary = Math.max(clean.lastIndexOf('\n\n', end), clean.lastIndexOf('\n', end), clean.lastIndexOf('. ', end))
      if (boundary > cursor + Math.floor(size * 0.55)) end = boundary + 1
    }
    chunks.push(clean.slice(cursor, end).trim())
    if (end >= clean.length) break
    cursor = Math.max(cursor + 1, end - overlap)
  }
  return chunks.filter(Boolean)
}
