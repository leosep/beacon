import { httpError, nowIso, fetchWithTimeout } from './util.js'

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$/

export function isValidModelName(name) {
  return MODEL_NAME.test(String(name || '')) && !/\.\.|\/\//.test(String(name))
}

/** Iterate newline-delimited JSON objects from a fetch Response body. */
export async function readNdjson(response, onObject, signal = null) {
  if (!response.body) throw new Error('The server returned an empty stream.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const onAbort = () => reader.cancel(new Error('Cancelled')).catch(() => {})
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (signal?.aborted) {
        const error = new Error('Cancelled')
        error.name = 'AbortError'
        throw error
      }
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        // Event streams prefix every JSON object with "data:".
        const line = buffer.slice(0, index).trim().replace(/^data:\s*/, '')
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        await onObject(parsed)
      }
    }
    const tail = (buffer + decoder.decode()).trim()
    if (tail) {
      try {
        await onObject(JSON.parse(tail))
      } catch {
        // Ignore a truncated trailing line.
      }
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
}

function toOpenAiMessage({ role, content, images }) {
  if (!images?.length) return { role, content }
  return { role, content: [{ type: 'text', text: content }, ...images.map((data) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${data}` } }))] }
}

async function errorDetail(response) {
  try {
    const text = await response.text()
    try {
      const parsed = JSON.parse(text)
      return String(parsed.error?.message || parsed.error || parsed.message || text.slice(0, 300))
    } catch {
      return text.slice(0, 300)
    }
  } catch {
    return ''
  }
}

/**
 * Client for a local or remote Ollama server. Every method tolerates the
 * service being offline and raises plain Errors with actionable messages.
 */
export class OllamaService {
  constructor({ config, store, stateStore, catalog, jobs, logger = null, fetchImpl = fetch, profile = 'generic' }) {
    this.config = config
    this.store = store
    this.stateStore = stateStore
    this.catalog = catalog
    this.jobs = jobs
    this.logger = logger
    this.fetch = fetchImpl
    this.profile = profile
    this.availableCache = null
    this.availableAt = 0
    this.versionCache = null
    this.retryDelayMs = 3000
  }

  init() {
    this.registerJobs()
    if (!this.store.data.models || typeof this.store.data.models !== 'object') this.store.data.models = { pulled: [] }
    if (!Array.isArray(this.store.data.models.pulled)) this.store.data.models.pulled = []
  }

  remoteUrl() {
    const value = String(this.stateStore.data.settings?.aiRemoteUrl || '').trim()
    return value || null
  }

  #usesSmallApp() {
    const installed = (id) => Boolean(this.stateStore.data.services?.[id]?.installed)
    return installed('ollama-mini') && !installed('ollama') && Boolean(this.catalog.getService('ollama-mini'))
  }

  /** The app on this device: the full assistant when it is installed, else the small one. */
  localUrl() {
    const url = this.#usesSmallApp() && this.config.dockerMode !== 'simulation' ? this.catalog.getService('ollama-mini').internalUrl : this.config.ollamaUrl
    return String(url || 'http://beacon_ollama:11434').replace(/\/+$/, '')
  }

  baseUrl() {
    return (this.remoteUrl() || this.localUrl()).replace(/\/+$/, '')
  }

  /** Remote servers may speak the OpenAI-compatible protocol instead of Ollama's. */
  openAi() {
    return Boolean(this.remoteUrl()) && this.stateStore.data.settings?.aiRemoteType === 'openai'
  }

  options() {
    const ai = this.stateStore.data.settings?.ai || {}
    const contextSize = Number(ai.contextSize) || 4096
    // The small app is made for 1 GB of memory, where a longer context would push everything to swap.
    return { contextSize: !this.remoteUrl() && this.#usesSmallApp() ? Math.min(contextSize, 2048) : contextSize, thinking: Boolean(ai.thinking) }
  }

  embeddingModel() {
    return this.catalog.models.embeddingModel || 'nomic-embed-text'
  }

  registerJobs() {
    this.jobs.register('ollama.pull', (job, ctx) => this.#runPull(job, ctx), { resumable: true })
  }

  async #fetch(path, { method = 'GET', body = null, signal = null, timeoutMs = 10_000, base = this.baseUrl() } = {}) {
    const headers = { Accept: 'application/json' }
    const key = this.stateStore.data.settings?.aiRemoteKey
    if (key && this.remoteUrl() && base === this.baseUrl()) headers.Authorization = `Bearer ${key}`
    if (body !== null) headers['Content-Type'] = 'application/json'
    return fetchWithTimeout(
      `${base}${path}`,
      { method, headers, body: body === null ? undefined : JSON.stringify(body), signal },
      timeoutMs,
      this.fetch,
    )
  }

  async #json(path, options = {}) {
    const response = await this.#fetch(path, options)
    if (!response.ok) {
      throw new Error((await errorDetail(response)) || `Ollama returned HTTP ${response.status}.`)
    }
    return response.json()
  }

  invalidate() {
    this.availableCache = null
    this.availableAt = 0
  }

  /** Cheap reachability probe; results are cached for a few seconds. */
  async probe() {
    const now = Date.now()
    if (this.availableCache !== null && now - this.availableAt < 8_000) {
      return { available: this.availableCache, version: this.versionCache }
    }
    let available = false
    let version = null
    try {
      const response = await this.#fetch(this.openAi() ? '/v1/models' : '/api/version', { timeoutMs: this.remoteUrl() ? 5000 : 2500 })
      if (response.ok) {
        const body = await response.json().catch(() => ({}))
        version = this.openAi() ? 'OpenAI-compatible' : body.version || null
        available = true
      }
    } catch {
      available = false
    }
    this.availableCache = available
    this.versionCache = version
    this.availableAt = now
    return { available, version }
  }

  async available() {
    return (await this.probe()).available
  }

  async status() {
    const probe = await this.probe()
    return {
      available: probe.available,
      version: probe.version,
      baseUrl: this.baseUrl(),
      remote: Boolean(this.remoteUrl()),
      type: this.openAi() ? 'openai' : 'ollama',
      embeddingModel: this.embeddingModel(),
    }
  }

  async tags() {
    try {
      if (this.openAi()) {
        const body = await this.#json('/v1/models', { timeoutMs: 8000 })
        return (body.data || []).filter((model) => isValidModelName(model.id)).map((model) => ({ name: model.id, sizeBytes: 0, modifiedAt: null, family: null, parameterSize: null, quantization: null }))
      }
      const body = await this.#json('/api/tags', { timeoutMs: 5000 })
      return (body.models || []).map((model) => ({
        name: model.name,
        sizeBytes: Number(model.size) || 0,
        modifiedAt: model.modified_at || null,
        family: model.details?.family || null,
        parameterSize: model.details?.parameter_size || null,
        quantization: model.details?.quantization_level || null,
      }))
    } catch {
      return null
    }
  }

  currentProfile() {
    const stored = this.stateStore.data.setup?.profile
    if (stored) return stored
    return typeof this.profile === 'function' ? this.profile() : this.profile
  }

  #isSupported(piClass, hostArch) {
    if (!piClass || piClass === 'pi3') return true
    if (piClass === 'x86') return hostArch === 'amd64' || hostArch === 'x64' || hostArch === 'x86_64'
    if (piClass === 'pi4') return this.currentProfile() !== 'pi3' && hostArch !== 'arm'
    return true
  }

  async listModels({ hostArch = 'arm64' } = {}) {
    const tagList = await this.tags()
    // Ollama reports "nomic-embed-text" as "nomic-embed-text:latest".
    const installed = new Map((tagList || []).map((model) => [String(model.name).replace(/:latest$/, ''), model]))
    const loaded = new Set(await this.loadedModels())
    const models = []
    const seen = new Set()
    for (const entry of this.openAi() ? [] : this.catalog.models.models || []) {
      seen.add(entry.name)
      const live = installed.get(entry.name) || null
      models.push({
        name: entry.name,
        label: entry.label || entry.name,
        description: entry.description || '',
        sizeMB: entry.sizeMB || 0,
        minMemoryMB: entry.minMemoryMB || 0,
        piClass: entry.piClass || 'pi4',
        tags: entry.tags || [],
        recommended: Boolean(entry.recommended),
        fromCatalog: true,
        loaded: loaded.has(entry.name),
        supported: this.#isSupported(entry.piClass, hostArch),
        installed: Boolean(live),
        sizeBytes: live?.sizeBytes || null,
        modifiedAt: live?.modifiedAt || null,
        parameterSize: live?.parameterSize || null,
        quantization: live?.quantization || null,
        pulling: Boolean(this.jobs.findActive('ollama.pull', (job) => job.meta?.model === entry.name)),
      })
    }
    for (const [name, live] of installed) {
      if (seen.has(name) || name === this.embeddingModel()) continue
      models.push({
        name,
        label: name,
        description: this.openAi() ? 'Model offered by your AI server.' : 'Model already present in Ollama.',
        loaded: loaded.has(name),
        sizeMB: Math.round((live.sizeBytes || 0) / (1024 * 1024)),
        minMemoryMB: 0,
        piClass: 'pi4',
        tags: [],
        recommended: false,
        fromCatalog: false,
        supported: this.currentProfile() !== 'pi3',
        installed: true,
        sizeBytes: live.sizeBytes,
        modifiedAt: live.modifiedAt,
        parameterSize: live.parameterSize,
        quantization: live.quantization,
        pulling: Boolean(this.jobs.findActive('ollama.pull', (job) => job.meta?.model === name)),
      })
    }
    return {
      models,
      available: tagList !== null,
      remote: Boolean(this.remoteUrl()),
      type: this.openAi() ? 'openai' : 'ollama',
      embeddingModel: this.embeddingModel(),
      embeddingInstalled: installed.has(this.embeddingModel()),
    }
  }

  async loadedModels() {
    if (this.openAi()) return []
    try {
      const body = await this.#json('/api/ps', { timeoutMs: 3000 })
      return (body.models || []).map((model) => String(model.name).replace(/:latest$/, ''))
    } catch {
      return []
    }
  }

  /** Free the memory held by loaded models. */
  async unload() {
    const names = await this.loadedModels()
    for (const model of names) {
      try {
        await this.#json('/api/generate', { method: 'POST', body: { model, keep_alive: 0 }, timeoutMs: 20_000 })
      } catch (error) {
        throw httpError(502, 'ollama_error', `The model could not be unloaded: ${error.message}`)
      }
    }
    return { unloaded: names }
  }

  /** Generate a fixed answer and report its speed. */
  async measure(prompt, { model, signal }) {
    if (!isValidModelName(model)) throw new Error('Choose a default AI model first.')
    if (this.openAi()) throw new Error('The AI benchmark needs an Ollama server.')
    let body
    try {
      body = await this.#json('/api/generate', { method: 'POST', body: { model, prompt, stream: false, options: { num_predict: 96, temperature: 0, seed: 1 } }, signal, timeoutMs: 15 * 60_000 })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new Error(`The AI model could not be measured: ${error.message}`)
    }
    const rate = (count, nanoseconds) => (count && nanoseconds ? Number((count / (nanoseconds / 1e9)).toFixed(1)) : 0)
    return {
      model,
      tokens: body.eval_count || 0,
      tokensPerSecond: rate(body.eval_count, body.eval_duration),
      promptTokensPerSecond: rate(body.prompt_eval_count, body.prompt_eval_duration),
      loadMs: Math.round((body.load_duration || 0) / 1e6),
      firstTokenMs: Math.round(((body.load_duration || 0) + (body.prompt_eval_duration || 0)) / 1e6),
    }
  }

  /** A short answer that is not part of any conversation. Returns null when no model can help. */
  async quick(prompt, { model, signal = null } = {}) {
    if (!(await this.available())) return null
    try {
      let text = ''
      await this.chatStream([{ role: 'user', content: prompt }], { model, signal, maxTokens: 160, thinking: false, onToken: (piece) => { text += piece } })
      return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim() || null
    } catch (error) {
      if (signal?.aborted) throw error
      return null
    }
  }

  async pull(name) {
    if (this.openAi()) throw httpError(409, 'remote_managed', 'Your AI server manages its own models.')
    if (!isValidModelName(name)) throw httpError(400, 'invalid_model', 'That model name is not valid. Use a name like llama3.2:1b.')
    const entry = (this.catalog.models.models || []).find((model) => model.name === name)
    const profile = this.currentProfile()
    if (entry && ((entry.piClass === 'x86' && profile !== 'generic') || (entry.piClass === 'pi4' && profile === 'pi3'))) {
      throw httpError(409, 'model_not_supported', 'This model is not recommended for this device profile.')
    }
    if (this.jobs.findActive('ollama.pull', (job) => job.meta?.model === name)) {
      throw httpError(409, 'pull_in_progress', 'That model is already downloading.')
    }
    const job = this.jobs.create({
      type: 'ollama.pull',
      title: `Pulling model ${name}`,
      meta: { model: name },
      totalBytes: 0,
    })
    return this.jobs.publicJob(job)
  }

  /** Download the model an app comes with, so that it can answer right after the install. */
  pullStarter(name) {
    if (this.remoteUrl() || !isValidModelName(name) || this.jobs.findActive('ollama.pull', (job) => job.meta?.model === name)) return null
    this.invalidate()
    return this.jobs.publicJob(this.jobs.create({ type: 'ollama.pull', title: `Pulling model ${name}`, meta: { model: name, starter: true }, totalBytes: 0 }))
  }

  /** Ollama continues a partial download, so a lost connection is worth another try. */
  async #runPull(job, ctx) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#pullOnce(job, ctx)
      } catch (error) {
        if (!error.connectionLost || ctx.signal.aborted || attempt >= 4) throw error
        ctx.progress({ message: 'The connection was lost. Trying again.' })
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs))
        await this.#waitUntilReady(ctx.signal)
      }
    }
  }

  /** The container of an app that just started needs a moment before it answers. */
  async #waitUntilReady(signal) {
    for (let attempt = 0; attempt < 30 && !signal.aborted; attempt += 1) {
      this.invalidate()
      if (await this.available()) return
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }

  async #pullOnce(job, ctx) {
    const name = job.meta?.model
    if (!isValidModelName(name)) throw new Error('The model name is not valid.')
    if (job.meta.starter) await this.#waitUntilReady(ctx.signal)
    let response
    try {
      response = await this.#fetch('/api/pull', {
        method: 'POST',
        body: { name, stream: true },
        signal: ctx.signal,
        timeoutMs: 20 * 60_000,
      })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw new Error(`Could not reach Ollama at ${this.baseUrl()}. Is the AI Assistant installed and running? (${error.message})`)
    }
    if (!response.ok) {
      throw new Error((await errorDetail(response)) || `Ollama returned HTTP ${response.status}.`)
    }
    const digests = new Map()
    let lastStatus = 'Starting'
    const onEvent = async (event) => {
      if (event.error) throw Object.assign(new Error(String(event.error)), { reported: true })
      if (event.digest) {
        digests.set(event.digest, {
          total: Number(event.total) || digests.get(event.digest)?.total || 0,
          completed: Number(event.completed) || digests.get(event.digest)?.completed || 0,
        })
        let total = 0
        let completed = 0
        for (const entry of digests.values()) {
          total += entry.total
          completed += entry.completed
        }
        ctx.progress({
          bytes: completed,
          totalBytes: total,
          progress: total > 0 ? Math.min(99, Math.floor((completed / total) * 100)) : 0,
          message: event.status ? String(event.status).slice(0, 90) : 'Downloading layers…',
        })
      } else if (event.status) {
        lastStatus = String(event.status)
        ctx.progress({ message: lastStatus.slice(0, 90) })
      }
    }
    try {
      await readNdjson(response, onEvent, ctx.signal)
    } catch (error) {
      if (error.reported || error.name === 'AbortError' || ctx.signal.aborted) throw error
      throw Object.assign(new Error(`The connection to Ollama was lost during the download. (${error.message})`), { connectionLost: true })
    }

    this.store.data.models.pulled = this.store.data.models.pulled.filter((entry) => entry.name !== name)
    this.store.data.models.pulled.push({ name, pulledAt: nowIso() })
    this.store.scheduleSave()
    if (job.meta.starter) {
      this.stateStore.data.settings.aiModel = name
      this.stateStore.scheduleSave()
    }
    this.invalidate()
    this.logger?.info('Model pulled.', { model: name })
    return { message: `${name} is ready` }
  }

  async deleteModel(name, { remote = false } = {}) {
    if (!isValidModelName(name)) throw httpError(400, 'invalid_model', 'That model name is not valid.')
    if (this.openAi()) throw httpError(409, 'remote_managed', 'Your AI server manages its own models.')
    if (this.remoteUrl() && !remote) throw httpError(409, 'remote_model', 'This model is stored on your remote AI server. Confirm that it should be deleted there.')
    if (this.jobs.findActive('ollama.pull', (job) => job.meta?.model === name)) {
      throw httpError(409, 'pull_in_progress', 'Wait for the model download to finish or cancel it first.')
    }
    try {
      const response = await this.#fetch('/api/delete', { method: 'DELETE', body: { name }, timeoutMs: 20_000 })
      if (!response.ok) throw new Error((await errorDetail(response)) || `Ollama returned HTTP ${response.status}.`)
    } catch (error) {
      throw httpError(502, 'ollama_error', `Could not delete the model from Ollama: ${error.message}`)
    }
    this.store.data.models.pulled = this.store.data.models.pulled.filter((entry) => entry.name !== name)
    this.store.scheduleSave()
    this.invalidate()
    return { deleted: true, name }
  }

  /** Embed a batch of texts. Returns null instead of throwing when unavailable. */
  async embed(texts, { signal = null, timeoutMs = 120_000 } = {}) {
    if (!Array.isArray(texts) || !texts.length) return null
    try {
      const body = await this.#json('/api/embed', {
        // Embeddings stay on the local Ollama when chat uses an OpenAI-compatible server.
        ...(this.openAi() ? { base: this.localUrl() } : {}),
        method: 'POST',
        body: { model: this.embeddingModel(), input: texts },
        signal,
        timeoutMs,
      })
      const vectors = body.embeddings || (body.embedding ? [body.embedding] : null)
      if (!Array.isArray(vectors) || vectors.length !== texts.length) return null
      return vectors
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      this.logger?.debug('Embedding request failed.', { error: error.message })
      return null
    }
  }

  /**
   * Stream a chat completion. Calls onToken for each content fragment and
   * returns the full answer text.
   */
  async chatStream(messages, { model, signal = null, onToken = null, onThinking = null, maxTokens = null, thinking = this.options().thinking } = {}) {
    if (!isValidModelName(model)) throw httpError(400, 'invalid_model', 'Choose a valid model first.')
    const openAi = this.openAi()
    const request = (think) => this.#fetch(openAi ? '/v1/chat/completions' : '/api/chat', {
      method: 'POST',
      body: openAi
        ? { model, stream: true, temperature: 0.3, ...(maxTokens ? { max_tokens: maxTokens } : {}), messages: messages.map(toOpenAiMessage) }
        : { model, messages, stream: true, ...(think ? { think: true } : {}), options: { temperature: 0.3, num_ctx: this.options().contextSize, ...(maxTokens ? { num_predict: maxTokens } : {}) } },
      signal,
      timeoutMs: 10 * 60_000,
    })
    let response
    try {
      response = await request(thinking)
      // Models without a thinking mode refuse the option instead of ignoring it.
      if (!openAi && thinking && response.status === 400) response = await request(false)
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      throw new Error(`Could not reach Ollama at ${this.baseUrl()}. (${error.message})`)
    }
    if (!response.ok) {
      throw new Error((await errorDetail(response)) || `Ollama returned HTTP ${response.status}.`)
    }
    let full = ''
    let failed = null
    await readNdjson(response, async (event) => {
      if (event.error) {
        failed = new Error(String(event.error.message || event.error))
        return
      }
      const delta = openAi ? event.choices?.[0]?.delta : event.message
      const thought = delta?.thinking || delta?.reasoning_content
      if (thought) onThinking?.(thought)
      const piece = delta?.content
      if (piece) {
        full += piece
        onToken?.(piece)
      }
    }, signal)
    if (failed) throw failed
    return full
  }
}
