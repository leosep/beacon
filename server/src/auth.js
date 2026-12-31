import crypto from 'node:crypto'
import { promisify } from 'node:util'
import { httpError, nowIso } from './util.js'

const scrypt = promisify(crypto.scrypt)
const SCRYPT = { N: 16384, r: 8, p: 1 } // About 16 MB per hash: affordable on a Pi 3.
const KEY_BYTES = 32
const MIN_PASSWORD = 10
const MAX_PASSWORD = 200
const IDLE_MS = 7 * 24 * 60 * 60_000
const ABSOLUTE_MS = 30 * 24 * 60 * 60_000
const TOUCH_MS = 60 * 60_000
const MAX_SESSIONS = 20
const ATTEMPT_WINDOW_MS = 15 * 60_000
const MAX_ATTEMPTS = 10
const MAX_TRACKED_CLIENTS = 1000
const MAX_PENDING_HASHES = 6
const TICKET_MS = 60_000
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest()

function safeEqual(a, b) {
  return crypto.timingSafeEqual(digest(a), digest(b))
}

function normalizeCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

export function generateSetupCode() {
  const pick = () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
  return `${Array.from({ length: 5 }, pick).join('')}-${Array.from({ length: 5 }, pick).join('')}`
}

export function authDefaults() {
  return { password: null, sessions: {} }
}

/**
 * Single-administrator authentication. Clients hold a random bearer token and
 * the server stores only its hash. No cookies are used on purpose: browsers send
 * cookies to every port of a host, so any app installed on this device would
 * otherwise receive the administrator's session.
 */
export class AuthService {
  constructor({ store, logger = null, setupCode = '', now = () => Date.now() }) {
    this.store = store
    this.logger = logger
    this.now = now
    this.attempts = new Map()
    this.tickets = new Map()
    this.hashChain = Promise.resolve()
    this.pendingHashes = 0
    this.setupCode = setupCode || generateSetupCode()
    this.setupCodeGenerated = !setupCode
  }

  configured() {
    return Boolean(this.store.data.password?.hash)
  }

  // ── Password hashing ───────────────────────────────────────────────────────

  /** Hash one password at a time so a login flood cannot exhaust a 1 GB board. */
  async #hash(password, salt, params = SCRYPT) {
    if (this.pendingHashes >= MAX_PENDING_HASHES) throw httpError(429, 'too_many_attempts', 'Too many sign-in attempts at once. Try again in a moment.')
    this.pendingHashes += 1
    const run = this.hashChain.then(() => scrypt(password, salt, KEY_BYTES, { N: params.N, r: params.r, p: params.p }))
    this.hashChain = run.catch(() => {})
    try {
      return await run
    } finally {
      this.pendingHashes -= 1
    }
  }

  async #storePassword(password) {
    const salt = crypto.randomBytes(16)
    const hash = await this.#hash(password, salt)
    this.store.data.password = { ...SCRYPT, salt: salt.toString('base64'), hash: hash.toString('base64'), updatedAt: nowIso() }
  }

  async #passwordMatches(password) {
    const stored = this.store.data.password
    if (typeof password !== 'string' || password.length > MAX_PASSWORD) return false
    const actual = await this.#hash(password, Buffer.from(stored.salt, 'base64'), stored)
    const expected = Buffer.from(stored.hash, 'base64')
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  }

  #validatePassword(password) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
      throw httpError(400, 'weak_password', `Use a password between ${MIN_PASSWORD} and ${MAX_PASSWORD} characters.`)
    }
    if (new Set(password).size < 4) throw httpError(400, 'weak_password', 'That password is too repetitive. Try a short sentence instead.')
  }

  // ── Attempt limiting ───────────────────────────────────────────────────────

  /** Count the attempt before checking it, so parallel guesses cannot slip through. */
  #registerAttempt(client) {
    const now = this.now()
    let entry = this.attempts.get(client)
    if (!entry || now >= entry.resetAt) entry = { count: 0, resetAt: now + ATTEMPT_WINDOW_MS }
    if (entry.count >= MAX_ATTEMPTS) {
      const minutes = Math.max(1, Math.ceil((entry.resetAt - now) / 60_000))
      throw httpError(429, 'too_many_attempts', `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`)
    }
    entry.count += 1
    this.attempts.delete(client)
    this.attempts.set(client, entry)
    if (this.attempts.size > MAX_TRACKED_CLIENTS) this.attempts.delete(this.attempts.keys().next().value)
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  #createSession() {
    const token = crypto.randomBytes(32).toString('base64url')
    const now = this.now()
    const sessions = this.store.data.sessions
    sessions[digest(token).toString('hex')] = { createdAt: now, lastSeenAt: now }
    this.#prune()
    const ids = Object.keys(sessions)
    if (ids.length > MAX_SESSIONS) {
      ids.sort((a, b) => sessions[a].lastSeenAt - sessions[b].lastSeenAt)
      for (const id of ids.slice(0, ids.length - MAX_SESSIONS)) delete sessions[id]
    }
    this.store.scheduleSave()
    return token
  }

  #expired(session) {
    const now = this.now()
    return now - session.lastSeenAt > IDLE_MS || now - session.createdAt > ABSOLUTE_MS
  }

  #prune() {
    for (const [id, session] of Object.entries(this.store.data.sessions)) {
      if (this.#expired(session)) delete this.store.data.sessions[id]
    }
  }

  verifyToken(token) {
    if (!token || !this.configured()) return false
    const id = digest(token).toString('hex')
    if (!Object.hasOwn(this.store.data.sessions, id)) return false
    const session = this.store.data.sessions[id]
    if (this.#expired(session)) {
      delete this.store.data.sessions[id]
      this.store.scheduleSave()
      return false
    }
    if (this.now() - session.lastSeenAt > TOUCH_MS) {
      session.lastSeenAt = this.now()
      this.store.scheduleSave()
    }
    return true
  }

  // ── Operations ─────────────────────────────────────────────────────────────

  status(token) {
    return { configured: this.configured(), authenticated: this.verifyToken(token), minPasswordLength: MIN_PASSWORD }
  }

  /** Claim a new device. The one-time code proves access to the host itself. */
  async setup({ code, password } = {}, client = 'unknown') {
    if (this.configured()) throw httpError(409, 'password_already_set', 'An administrator password is already set. Sign in instead.')
    this.#validatePassword(password)
    this.#registerAttempt(client)
    if (!safeEqual(normalizeCode(code), normalizeCode(this.setupCode))) {
      this.logger?.warn('Rejected an incorrect setup code.', { client })
      throw httpError(403, 'invalid_setup_code', 'That setup code is not correct. Run "beacon setup-code" on the device to see it.')
    }
    await this.#storePassword(password)
    this.attempts.delete(client)
    this.logger?.info('Administrator password created.')
    const token = this.#createSession()
    await this.store.flush()
    return { token }
  }

  async login({ password } = {}, client = 'unknown') {
    if (!this.configured()) throw httpError(409, 'password_not_set', 'Create the administrator password first.')
    this.#registerAttempt(client)
    if (!(await this.#passwordMatches(password))) {
      this.logger?.warn('Failed sign-in attempt.', { client })
      throw httpError(401, 'invalid_password', 'That password is not correct.')
    }
    this.attempts.delete(client)
    return { token: this.#createSession() }
  }

  logout(token) {
    delete this.store.data.sessions[digest(token || '').toString('hex')]
    this.store.scheduleSave()
    return { signedOut: true }
  }

  /** Changing the password signs out every other device. */
  async changePassword({ currentPassword, newPassword } = {}, client = 'unknown') {
    this.#validatePassword(newPassword)
    this.#registerAttempt(client)
    if (!(await this.#passwordMatches(currentPassword))) throw httpError(403, 'invalid_password', 'The current password is not correct.')
    await this.#storePassword(newPassword)
    this.attempts.delete(client)
    this.store.data.sessions = {}
    const token = this.#createSession()
    await this.store.flush()
    this.logger?.info('Administrator password changed; other sessions were signed out.')
    return { token }
  }

  // ── Download tickets ───────────────────────────────────────────────────────

  /** One-time link for browser downloads, which cannot send an Authorization header. */
  issueTicket(resource) {
    const now = this.now()
    for (const [key, ticket] of this.tickets) if (now >= ticket.expiresAt) this.tickets.delete(key)
    const value = crypto.randomBytes(24).toString('base64url')
    this.tickets.set(value, { resource, expiresAt: now + TICKET_MS })
    return value
  }

  redeemTicket(value, resource) {
    const ticket = this.tickets.get(String(value || ''))
    if (!ticket || ticket.resource !== resource || this.now() >= ticket.expiresAt) return false
    this.tickets.delete(String(value))
    return true
  }
}
