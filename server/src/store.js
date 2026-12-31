import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ensureDir, writeFileAtomic } from './util.js'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Fill in keys missing from the persisted data, recursing into plain objects. */
function applyDefaults(target, defaults) {
  if (!isPlainObject(defaults)) return target
  if (!isPlainObject(target)) target = {}
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in target)) target[key] = structuredClone(value)
    else if (isPlainObject(value) && isPlainObject(target[key])) applyDefaults(target[key], value)
  }
  return target
}

async function readDocument(file) {
  const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
  if (!isPlainObject(parsed)) throw new Error('The root JSON value is not an object.')
  return parsed
}

/**
 * A small, dependency-free JSON document store. It keeps one document in memory
 * and persists it atomically with coalesced writes. That is more than enough for
 * a single-node appliance, avoids a database daemon on 1 GB Raspberry Pis and
 * keeps backups human-readable.
 *
 * Files are owner-only because state can hold app credentials. The last document
 * that loaded cleanly is kept beside it as `.bak` and used if the file is damaged.
 */
export class JsonStore {
  constructor({ name, file, defaults = {}, logger = null, onCorrupt = null }) {
    this.name = name
    this.file = file
    this.backupFile = `${file}.bak`
    this.defaults = defaults
    this.logger = logger
    this.onCorrupt = onCorrupt
    this.data = structuredClone(defaults)
    this.dirty = false
    this.frozen = false
    this.savePromise = null
    this.lastError = null
  }

  async init() {
    await ensureDir(path.dirname(this.file))
    try {
      this.data = applyDefaults(await readDocument(this.file), this.defaults)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // First start: make sure a valid document exists on disk.
        await this.saveNow()
        return this
      }
      if (error?.code) throw error // Permission or I/O problem: never overwrite.
      await this.#recover(error)
    }
    await fs.chmod(this.file, 0o600).catch(() => {})
    await writeFileAtomic(this.backupFile, this.#serialize(), { mode: 0o600 }).catch((error) => {
      this.logger?.warn(`Could not refresh the safety copy of ${this.name}.`, { error: error.message })
    })
    return this
  }

  async #recover(error) {
    const corruptPath = `${this.file}.corrupt-${Date.now()}`
    await fs.rename(this.file, corruptPath).catch(() => {})
    let source = 'defaults'
    try {
      this.data = applyDefaults(await readDocument(this.backupFile), this.defaults)
      source = 'the last good copy'
    } catch {
      this.data = structuredClone(this.defaults)
    }
    this.logger?.warn(`State file ${this.name} was unreadable; starting from ${source}.`, { error: error.message, corruptPath })
    await this.saveNow()
    await this.onCorrupt?.(error, corruptPath)
  }

  #serialize() {
    return `${JSON.stringify(this.data, null, 2)}\n`
  }

  /** Mutate the in-memory document and schedule a write. */
  update(mutator) {
    const result = mutator(this.data)
    this.scheduleSave()
    return result
  }

  /**
   * Queue a write. The returned promise never rejects, so callers may ignore it;
   * a failure is logged, kept in `lastError`, and surfaced by `flush()`.
   */
  scheduleSave() {
    if (this.frozen) return Promise.resolve()
    this.dirty = true
    if (!this.savePromise) {
      this.savePromise = this.#drain().finally(() => {
        this.savePromise = null
      })
    }
    return this.savePromise
  }

  async #drain() {
    // Let every mutation in the current tick land in the same write.
    await null
    while (this.dirty && !this.frozen) {
      this.dirty = false
      try {
        await this.saveNow()
        this.lastError = null
      } catch (error) {
        this.dirty = true // Retried by the next save or flush.
        this.lastError = error
        this.logger?.error(`Failed to persist ${this.name}.`, { error: error.message })
        return
      }
    }
  }

  async saveNow() {
    await writeFileAtomic(this.file, this.#serialize(), { mode: 0o600 })
  }

  async flush() {
    while (this.savePromise) await this.savePromise
    if (this.dirty && !this.frozen) await this.scheduleSave()
    if (this.lastError) throw this.lastError
  }

  /** Stop writing. Used while a restore replaces the files under this process. */
  freeze() {
    this.frozen = true
  }

  unfreeze() {
    this.frozen = false
    if (this.dirty) this.scheduleSave()
  }
}
