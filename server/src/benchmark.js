import crypto from 'node:crypto'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setImmediate as breathe } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { httpError, nowIso, ensureDir } from './util.js'

/** Rough hardware classes used only to interpret the benchmark score. */
export function classifyTier({ hashMBs }) {
  if (hashMBs < 75) return { id: 'pi3', label: 'Raspberry Pi 3 class' }
  if (hashMBs < 260) return { id: 'pi4', label: 'Raspberry Pi 4 class' }
  if (hashMBs < 700) return { id: 'small-pc', label: 'Small PC / mini PC class' }
  return { id: 'desktop', label: 'Fast x86_64 desktop class' }
}

// Round figures that define 100 points, chosen near a Raspberry Pi 4 with an SD card.
const REFERENCE = { cpuSingle: 200, cpuMulti: 750, memory: 2500, diskWrite: 30, diskRead: 80, tokens: 5 }
const HISTORY = 20
const AI_PROMPT = 'Explain in plain words how to store drinking water safely at home.'

/** Geometric mean against the reference, so no single part can dominate the score. */
export function scoreResults(values) {
  const ratios = Object.entries(values).filter(([key, value]) => REFERENCE[key] && value > 0).map(([key, value]) => value / REFERENCE[key])
  if (!ratios.length) return null
  return Math.round(100 * Math.exp(ratios.reduce((sum, ratio) => sum + Math.log(ratio), 0) / ratios.length))
}

const round = (value) => Number(value.toFixed(1))
const seconds = (start) => Number(process.hrtime.bigint() - start) / 1e9

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
const crypto = require('node:crypto')
const block = crypto.randomBytes(256 * 1024)
const start = process.hrtime.bigint()
let rounds = 0
while (Number(process.hrtime.bigint() - start) < workerData.ms * 1e6) {
  crypto.createHash('sha256').update(block).digest()
  rounds += 1
}
parentPort.postMessage(rounds * block.length / 1048576 / (Number(process.hrtime.bigint() - start) / 1e9))
`

/** On-device benchmark. The system part takes a few seconds and is safe on a Pi 3. */
export class BenchmarkService {
  constructor({ config, store, ollama = null, defaultModel = () => null, logger = null, cpuMs = 700, fileMB = 6 }) {
    this.config = config
    this.store = store
    this.ollama = ollama
    this.defaultModel = defaultModel
    this.logger = logger
    this.cpuMs = cpuMs
    this.fileMB = fileMB
    this.running = false
    this.stage = null
    this.error = null
    this.controller = null
  }

  #bucket() {
    const settings = this.store.data.settings
    if (!settings.benchmark || typeof settings.benchmark !== 'object') {
      settings.benchmark = { last: null, history: [] }
    }
    if (!Array.isArray(settings.benchmark.history)) settings.benchmark.history = []
    return settings.benchmark
  }

  last() {
    const bucket = this.#bucket()
    return { last: bucket.last, history: bucket.history, running: this.running, stage: this.stage, error: this.error }
  }

  clear() {
    this.store.data.settings.benchmark = { last: null, history: [] }
    this.store.scheduleSave()
    return { cleared: true }
  }

  cancel() {
    if (!this.running) throw httpError(409, 'benchmark_idle', 'No benchmark is running.')
    this.controller?.abort()
    return { cancelling: true }
  }

  /** Start in the background; a slow model can take minutes to answer. */
  start(options = {}) {
    const mode = this.#mode(options.mode)
    if (this.running) throw httpError(409, 'benchmark_running', 'A benchmark is already running.')
    this.run({ mode }).catch((error) => {
      this.error = error?.name === 'AbortError' ? 'The benchmark was cancelled.' : error.message
      this.logger?.info('Benchmark stopped.', { error: error.message })
    })
    return { running: true, mode }
  }

  #mode(mode = 'system') {
    if (!['system', 'ai', 'full'].includes(mode)) throw httpError(400, 'invalid_mode', 'Choose the system, ai or full benchmark.')
    return mode
  }

  #step(stage) {
    this.controller.signal.throwIfAborted()
    this.stage = stage
  }

  async #cpu() {
    const block = crypto.randomBytes(256 * 1024)
    const start = process.hrtime.bigint()
    let rounds = 0
    while (seconds(start) * 1000 < this.cpuMs) {
      crypto.createHash('sha256').update(block).digest()
      rounds += 1
      // Let other requests through: this process also serves the interface.
      if (rounds % 32 === 0) await breathe()
    }
    return { hashMBs: round((rounds * block.length) / 1048576 / seconds(start)), rounds }
  }

  async #allCores() {
    const count = Math.max(1, Math.min(os.cpus().length, 32))
    const rates = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
      const worker = new Worker(WORKER, { eval: true, workerData: { ms: this.cpuMs } })
      worker.once('message', resolve)
      worker.once('error', reject)
    })))
    return round(rates.reduce((sum, rate) => sum + rate, 0))
  }

  #memory() {
    const size = 16 * 1024 * 1024
    const source = Buffer.alloc(size, 1)
    const target = Buffer.alloc(size)
    const start = process.hrtime.bigint()
    let copies = 0
    while (copies < 4 || (seconds(start) < 0.2 && copies < 200)) {
      source.copy(target)
      copies += 1
    }
    return round((copies * size) / 1048576 / seconds(start))
  }

  async #disk() {
    await ensureDir(this.config.storageDir)
    const file = path.join(this.config.storageDir, `.benchmark-${process.pid}-${Date.now()}.tmp`)
    const block = crypto.randomBytes(1024 * 1024)
    const blocks = Math.max(1, Math.round(this.fileMB))
    try {
      const handle = await fs.open(file, 'w+')
      try {
        let start = process.hrtime.bigint()
        for (let index = 0; index < blocks; index += 1) await handle.write(block, 0, block.length, index * block.length)
        await handle.sync()
        const writeMBs = round(blocks / seconds(start))
        start = process.hrtime.bigint()
        for (let index = 0; index < blocks; index += 1) await handle.read(block, 0, block.length, index * block.length)
        return { fileMB: blocks, writeMBs, readMBs: round(blocks / seconds(start)) }
      } finally {
        await handle.close()
      }
    } finally {
      await fs.rm(file, { force: true }).catch(() => {})
    }
  }

  async run({ mode: requested } = {}) {
    const mode = this.#mode(requested)
    if (this.running) throw httpError(409, 'benchmark_running', 'A benchmark is already running.')
    this.running = true
    this.error = null
    this.controller = new AbortController()
    try {
      const started = Date.now()
      const result = {
        ranAt: nowIso(),
        mode,
        memoryBytes: os.totalmem(),
        cpus: os.cpus().length,
        engineVersion: this.config.version,
      }
      if (mode !== 'ai') {
        this.#step('Measuring the processor')
        result.cpu = await this.#cpu()
        this.#step('Measuring all processor cores')
        result.cpu.allCoresMBs = await this.#allCores()
        this.#step('Measuring memory')
        result.memory = { copyMBs: this.#memory() }
        this.#step('Measuring storage')
        result.disk = await this.#disk()
        result.tier = classifyTier(result.cpu)
      }
      if (mode !== 'system') {
        this.#step('Asking the AI model')
        const model = this.defaultModel()
        try {
          result.ai = await this.ollama.measure(AI_PROMPT, { model, signal: this.controller.signal })
        } catch (error) {
          if (mode === 'ai' || this.controller.signal.aborted) throw error
          result.ai = { model, error: error.message }
        }
      }
      this.controller.signal.throwIfAborted()
      result.score = scoreResults({
        cpuSingle: result.cpu?.hashMBs, cpuMulti: result.cpu?.allCoresMBs, memory: result.memory?.copyMBs,
        diskWrite: result.disk?.writeMBs, diskRead: result.disk?.readMBs, tokens: result.ai?.tokensPerSecond,
      })
      result.durationMs = Date.now() - started
      const bucket = this.#bucket()
      bucket.last = result
      bucket.history = [result, ...bucket.history].slice(0, HISTORY)
      this.store.scheduleSave()
      this.logger?.info('Benchmark finished.', { mode, score: result.score })
      return result
    } finally {
      this.running = false
      this.stage = null
      this.controller = null
    }
  }
}
