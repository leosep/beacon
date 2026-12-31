import { EventEmitter } from 'node:events'
import { httpError, nowIso, uid } from './util.js'

const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const MAX_AUTO_RESUMES = 3

/**
 * Persistent job queue for background work (content downloads, map extraction,
 * model pulls, RAG indexing). One queue serves the whole appliance; handlers are
 * registered by feature modules at startup.
 */
export class JobService extends EventEmitter {
  constructor({ store, logger = null, concurrency = 2, persistIntervalMs = 5000 }) {
    super()
    this.store = store
    this.logger = logger
    this.concurrency = Math.max(1, concurrency)
    this.persistIntervalMs = persistIntervalMs
    this.handlers = new Map()
    this.resumable = new Set()
    this.controllers = new Map()
    this.running = 0
    this.lastPersistAt = 0
    this.pumpScheduled = false
    this.paused = false
  }

  get jobs() {
    return this.store.data.jobs
  }

  /** `resumable` jobs are safe to run again and restart by themselves after a power cut. */
  register(type, handler, { resumable = false } = {}) {
    this.handlers.set(type, handler)
    if (resumable) this.resumable.add(type)
    return this
  }

  /** Recover jobs left behind by a previous process. Call after handlers are registered. */
  init() {
    let changed = false
    for (const job of this.jobs) {
      if (job.status === 'running' && job.cancelRequested) {
        job.status = 'cancelled'
        job.message = 'Cancelled'
        job.finishedAt = nowIso()
        delete job.cancelRequested
        changed = true
      } else if (job.status === 'running' && this.resumable.has(job.type) && (job.resumes || 0) < MAX_AUTO_RESUMES) {
        job.status = 'queued'
        job.resumes = (job.resumes || 0) + 1
        job.message = 'Resuming after a restart'
        changed = true
      } else if (job.status === 'running') {
        job.status = 'failed'
        job.error = 'Interrupted by a server restart. Retry the job to continue.'
        job.finishedAt = nowIso()
        delete job.cancelRequested
        changed = true
      }
      if (job.status === 'queued' && !this.handlers.has(job.type)) {
        job.status = 'failed'
        job.error = `No handler is registered for job type "${job.type}".`
        job.finishedAt = nowIso()
        changed = true
      }
    }
    if (changed) this.#persist(true)
    this.#schedulePump()
  }

  list({ status = null, type = null } = {}) {
    return this.jobs
      .filter((job) => (!status || job.status === status) && (!type || job.type === type))
      .slice()
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  }

  get(id) {
    return this.jobs.find((job) => job.id === id) || null
  }

  require(id) {
    const job = this.get(id)
    if (!job) throw httpError(404, 'job_not_found', 'That job does not exist.')
    return job
  }

  create({ type, title, meta = {}, totalBytes = 0, createdBy = 'admin' }) {
    if (!this.handlers.has(type)) {
      throw httpError(500, 'job_type_unknown', `No handler is registered for job type "${type}".`)
    }
    const job = {
      id: uid('job'),
      type,
      title: String(title || type),
      status: 'queued',
      progress: 0,
      bytes: 0,
      totalBytes: Number(totalBytes) || 0,
      message: 'Waiting in queue',
      error: null,
      meta: meta && typeof meta === 'object' ? meta : {},
      createdBy,
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
    }
    this.jobs.push(job)
    this.#persist(true)
    this.#schedulePump()
    return job
  }

  async cancel(id) {
    const job = this.require(id)
    if (TERMINAL.has(job.status)) return this.publicJob(job)
    if (job.status === 'queued') {
      job.status = 'cancelled'
      job.message = 'Cancelled before starting'
      job.finishedAt = nowIso()
      this.#persist(true)
      this.#schedulePump()
      return this.publicJob(job)
    }
    job.cancelRequested = true
    job.message = 'Cancelling…'
    const controller = this.controllers.get(job.id)
    controller?.abort(new Error('Cancelled by user'))
    this.#persist(true)
    return this.publicJob(job)
  }

  async retry(id) {
    const job = this.require(id)
    if (!TERMINAL.has(job.status)) throw httpError(409, 'job_not_finished', 'Only finished jobs can be retried.')
    if (!this.handlers.has(job.type)) throw httpError(409, 'job_type_unknown', 'This job type is no longer available.')
    job.status = 'queued'
    job.progress = 0
    job.bytes = 0
    job.message = 'Waiting in queue'
    job.error = null
    job.startedAt = null
    job.finishedAt = null
    delete job.cancelRequested
    delete job.resumes
    this.#persist(true)
    this.#schedulePump()
    return this.publicJob(job)
  }

  async remove(id) {
    const job = this.require(id)
    if (!TERMINAL.has(job.status)) throw httpError(409, 'job_active', 'Stop the job before removing it.')
    this.jobs.splice(this.jobs.indexOf(job), 1)
    this.#persist(true)
    return { removed: true, id }
  }

  publicJob(job) {
    const { cancelRequested, ...rest } = job
    return { ...rest, meta: { ...(job.meta || {}) } }
  }

  #persist(force = false) {
    const now = Date.now()
    if (force || now - this.lastPersistAt >= this.persistIntervalMs) {
      this.lastPersistAt = now
      this.store.scheduleSave().catch(() => {})
    }
  }

  /** Pause starting new jobs (used while restoring a backup). */
  pause() {
    this.paused = true
  }

  resume() {
    this.paused = false
    this.#schedulePump()
  }

  #trim() {
    const terminal = this.jobs.filter((job) => TERMINAL.has(job.status))
    if (terminal.length <= 180) return
    const remove = new Set(terminal.slice(0, terminal.length - 180).map((job) => job.id))
    for (let i = this.jobs.length - 1; i >= 0; i -= 1) {
      if (remove.has(this.jobs[i].id)) this.jobs.splice(i, 1)
    }
  }

  #schedulePump() {
    if (this.pumpScheduled || this.paused) return
    this.pumpScheduled = true
    setImmediate(() => {
      this.pumpScheduled = false
      this.#pump()
    })
  }

  #pump() {
    if (this.paused) return
    while (this.running < this.concurrency) {
      const next = this.jobs.find((job) => job.status === 'queued' && this.handlers.has(job.type))
      if (!next) break
      this.#start(next)
    }
    if (this.running === 0 && !this.jobs.some((job) => job.status === 'queued')) {
      this.emit('idle')
    }
  }

  #start(job) {
    const handler = this.handlers.get(job.type)
    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    this.running += 1
    job.status = 'running'
    job.startedAt = nowIso()
    job.message = 'Starting…'
    this.#persist(true)

    const ctx = {
      signal: controller.signal,
      progress: (update = {}) => {
        if (job.status !== 'running') return
        if (typeof update.bytes === 'number') job.bytes = Math.max(0, update.bytes)
        if (typeof update.totalBytes === 'number' && update.totalBytes > 0) job.totalBytes = update.totalBytes
        if (typeof update.progress === 'number') {
          job.progress = Math.max(0, Math.min(100, Math.round(update.progress)))
        } else if (job.totalBytes > 0) {
          job.progress = Math.max(0, Math.min(100, Math.floor((job.bytes / job.totalBytes) * 100)))
        }
        if (typeof update.message === 'string') job.message = update.message
        this.#persist(false)
      },
      setMeta: (patch) => {
        job.meta = { ...(job.meta || {}), ...(patch || {}) }
        this.#persist(false)
      },
    }

    Promise.resolve()
      .then(() => handler(job, ctx))
      .then((result) => {
        if (controller.signal.aborted || job.cancelRequested) {
          job.status = 'cancelled'
          job.message = 'Cancelled'
        } else {
          job.status = 'completed'
          job.progress = 100
          job.message = result?.message || 'Completed'
          if (result?.meta) job.meta = { ...job.meta, ...result.meta }
          if (typeof result?.totalBytes === 'number' && result.totalBytes > 0) {
            job.totalBytes = result.totalBytes
            job.bytes = job.totalBytes
          }
        }
      })
      .catch((error) => {
        if (controller.signal.aborted || job.cancelRequested || error?.name === 'AbortError') {
          job.status = 'cancelled'
          job.message = 'Cancelled'
          job.error = null
        } else {
          job.status = 'failed'
          job.error = error?.message || 'The job failed for an unknown reason.'
          job.message = 'Failed'
          this.logger?.warn(`Job failed: ${job.title}`, { id: job.id, type: job.type, error: job.error })
        }
      })
      .finally(() => {
        delete job.cancelRequested
        if (job.status !== 'failed' && job.status !== 'cancelled') job.error = job.error || null
        job.finishedAt = nowIso()
        this.controllers.delete(job.id)
        this.running = Math.max(0, this.running - 1)
        this.#trim()
        this.#persist(true)
        this.emit('finished', this.publicJob(job))
        this.#schedulePump()
      })
  }

  /** Resolve once the queue is empty. Useful for tests and graceful shutdown. */
  waitForIdle(timeoutMs = 10_000) {
    if (this.running === 0 && !this.jobs.some((job) => job.status === 'queued')) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('idle', onIdle)
        reject(new Error('Timed out waiting for jobs to finish.'))
      }, timeoutMs)
      const onIdle = () => {
        clearTimeout(timer)
        resolve()
      }
      this.once('idle', onIdle)
    })
  }

  findActive(type, predicate = () => true) {
    return this.jobs.find((job) => job.type === type && ['queued', 'running'].includes(job.status) && predicate(job)) || null
  }
}
