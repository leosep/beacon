import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  isMinorOrPatch,
  httpError,
  nowIso,
  parseSemver,
  compareSemver,
  withinWindow,
  fetchWithTimeout,
  assertHttpUrl,
  resolveInside,
  ensureDir,
  readJsonFile,
  pathExists,
  writeJsonAtomic,
  stripHtml,
  assertFreeSpace,
} from './util.js'
import { isValidModelName } from './ollama.js'
import { runStreaming } from './maps.js'
import { RESPONSE_STYLES } from './chat.js'

const execFileAsync = promisify(execFile)
const BACKUP_NAME = /^beacon-(backup|upload)-\d{8}-\d{6}\.tar\.gz$/
const TIME_PATTERN = /^([01]?\d|2[0-3]):[0-5]\d$/
const REBUILDABLE = ['ollama', 'ollama-mini', 'qdrant']
const PROFILE_IDS = ['pi3', 'pi4', 'generic']

function utcStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
}

async function tailFile(file, lines = 60) {
  try {
    const handle = await fs.open(file, 'r')
    let text
    try {
      const { size } = await handle.stat()
      const length = Math.min(size, 64 * 1024)
      const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length)
      text = buffer.toString('utf8')
    } finally {
      await handle.close()
    }
    return text.split(/\r?\n/).slice(-lines).join('\n').trim()
  } catch {
    return ''
  }
}

async function directorySize(dir, depth = 2) {
  let total = 0
  let entries = []
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    try {
      if (entry.isDirectory()) {
        total += depth > 0 ? await directorySize(full, depth - 1) : 0
      } else if (entry.isFile()) {
        total += (await fs.lstat(full)).size
      }
    } catch {
      // Skip entries that vanish mid-scan.
    }
  }
  return total
}

export function normalizeArch(raw) {
  const value = String(raw || '').toLowerCase()
  if (['x64', 'x86_64', 'amd64'].includes(value)) return 'amd64'
  if (['arm64', 'aarch64'].includes(value)) return 'arm64'
  return value || 'unknown'
}

export class SystemService {
  constructor({
    content = null,
    config,
    stateStore,
    libraryStore,
    aiStore,
    jobsStore,
    jobs,
    services,
    zim,
    maps,
    ollama,
    catalog,
    logger = null,
    exec = execFileAsync,
    stores = [],
    fetchImpl = fetch,
    arch = process.arch,
    hostArch = null,
    flush = async () => {},
    onRestoreApplied = null,
    onRestoreComplete = null,
  }) {
    this.content = content
    this.config = config
    this.stateStore = stateStore
    this.libraryStore = libraryStore
    this.aiStore = aiStore
    this.jobsStore = jobsStore
    this.jobs = jobs
    this.services = services
    this.zim = zim
    this.maps = maps
    this.ollama = ollama
    this.catalog = catalog
    this.logger = logger
    this.exec = exec
    this.fetch = fetchImpl
    this.arch = normalizeArch(arch)
    this.hostArchOverride = hostArch
    this.flush = flush
    this.onRestoreApplied = onRestoreApplied
    this.onRestoreComplete = onRestoreComplete
    this.autoUpdateRunning = false
    this.stores = stores
    this.restoring = false
    this.breakdown = { at: 0, value: null }
  }

  init() {
    this.jobs.register('system.backup', async (job, ctx) => {
      ctx.progress({ message: 'Creating the archive…' })
      const { backup } = await this.createBackup({ ...job.meta, signal: ctx.signal })
      return { message: `${backup.name} is ready`, totalBytes: backup.sizeBytes, meta: { name: backup.name } }
    })
  }

  // ── Profile ────────────────────────────────────────────────────────────────

  detectProfile(memoryBytes = os.totalmem()) {
    const arch = this.hostArchOverride || this.arch
    if (arch !== 'arm64') return 'generic'
    const gb = memoryBytes / (1024 * 1024 * 1024)
    return gb < 1.5 ? 'pi3' : 'pi4'
  }

  effectiveProfile() {
    const configured = this.stateStore.data.setup?.profile
    return PROFILE_IDS.includes(configured) ? configured : this.detectProfile()
  }

  // ── Info and logs ──────────────────────────────────────────────────────────

  async storageInfo(dir) {
    try {
      const stats = await fs.statfs(dir)
      const totalBytes = Number(stats.blocks) * Number(stats.bsize)
      const freeBytes = Number(stats.bavail) * Number(stats.bsize)
      return { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) }
    } catch {
      return null
    }
  }

  async info() {
    const dockerAvailable = await this.dockerAvailable()
    const dockerInfo = dockerAvailable ? await this.services.docker.info() : null
    // Walking storage is slow on SD cards and the dashboard polls; reuse the result.
    if (!this.breakdown.value || Date.now() - this.breakdown.at > 60_000) {
      const value = {}
      for (const name of ['zim', 'maps', 'kb_uploads', 'kb_index', 'ollama', 'ollama-mini', 'qdrant', 'custom']) {
        value[name] = await directorySize(path.join(this.config.storageDir, name), 4)
      }
      this.breakdown = { at: Date.now(), value }
    }
    const storageBreakdown = this.breakdown.value
    const addresses = []
    // Inside a container these are Docker addresses that nobody on the LAN can open.
    const interfaces = this.config.runtime === 'docker' ? {} : os.networkInterfaces()
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries || []) {
        if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address)
      }
    }
    const profile = this.effectiveProfile()
    return {
      productName: this.config.productName,
      tagline: this.config.tagline,
      version: this.config.version,
      profile,
      detectedProfile: this.detectProfile(os.totalmem()),
      host: {
        hostname: os.hostname(),
        platform: process.platform,
        osRelease: os.release(),
        arch: this.hostArchOverride || this.arch,
        node: process.version,
        uptimeSec: Math.floor(os.uptime()),
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model?.trim() || 'Unknown CPU',
        loadAverage: os.loadavg().map((value) => Number(value.toFixed(2))),
        memoryTotalBytes: os.totalmem(),
        memoryFreeBytes: os.freemem(),
      },
      process: {
        pid: process.pid,
        uptimeSec: Math.floor(process.uptime()),
        rssBytes: process.memoryUsage().rss,
        heapUsedBytes: process.memoryUsage().heapUsed,
      },
      docker: {
        available: dockerAvailable,
        simulated: Boolean(this.services.docker.simulated),
        info: dockerInfo,
      },
      storage: {
        dir: this.config.storageDir,
        ...(await this.storageInfo(this.config.storageDir)),
      },
      home: {
        dir: this.config.homeDir,
        ...(await this.storageInfo(this.config.homeDir)),
      },
      storageBreakdown,
      library: {
        zims: Object.keys(this.libraryStore.data.zims || {}).length,
        mapsInstalled: (await this.maps.listFiles()).length,
        markers: (this.libraryStore.data.maps?.markers || []).length,
        documents: (this.aiStore.data.documents || []).length,
      },
      addresses,
      urls: addresses.map((address) => `http://${address}:${this.config.port}`),
      updateManifestConfigured: Boolean(this.config.updateManifestUrl),
      runtime: this.config.runtime,
    }
  }

  async dockerAvailable() {
    try {
      return await this.services.docker.available()
    } catch {
      return false
    }
  }

  async logs({ limit = 200 } = {}) {
    const count = Math.min(Math.max(Number.parseInt(limit, 10) || 200, 1), 600)
    return {
      entries: this.logger?.recent(count) || [],
      updateLog: await tailFile(this.config.updateLogPath, 80),
    }
  }

  // ── Setup ──────────────────────────────────────────────────────────────────

  async setupOptions() {
    const hostArch = await this.services.hostArch()
    const memoryBytes = (await this.services.docker.info())?.memoryBytes || os.totalmem()
    const detectedProfile = this.detectProfile(memoryBytes)
    const setup = this.stateStore.data.setup
    const profiles = this.catalog.setup.profiles
    const allowedClasses = (profile) => (profile === 'pi3' ? ['pi3'] : profile === 'pi4' ? ['pi3', 'pi4'] : ['pi3', 'pi4', 'x86'])
    const appsFor = (profile) => {
      const classes = allowedClasses(profile)
      const recommended = new Set(profiles[profile]?.apps || [])
      return this.catalog.services
        .filter((service) => !service.hidden && !service.isDependency)
        .filter((service) => this.catalog.isArchSupported(service, hostArch))
        .filter((service) => classes.includes(service.piClass || 'pi4'))
        .map((service) => ({
          id: service.id,
          friendlyName: service.friendlyName,
          poweredBy: service.poweredBy || null,
          description: service.description || '',
          icon: service.icon || 'grid',
          category: service.category,
          minMemoryMB: service.minMemoryMB || 128,
          minDiskMB: service.minDiskMB || 64,
          piClass: service.piClass || 'pi4',
          recommended: recommended.has(service.id),
        }))
        .sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.friendlyName.localeCompare(b.friendlyName))
    }
    const resources = []
    for (const category of this.catalog.curated.categories || []) {
      for (const tier of category.tiers || []) {
        resources.push({
          id: tier.slug,
          name: `${category.name}: ${tier.name}`,
          category: category.name,
          categoryIcon: category.icon || 'book',
          description: tier.description || '',
          recommended: Boolean(tier.recommended),
          totalSizeMb: (tier.resources || []).reduce((sum, resource) => sum + (Number(resource.sizeMb) || 0), 0),
          resourceIds: (tier.resources || []).map((resource) => resource.id),
          titles: (tier.resources || []).map((resource) => resource.title),
        })
      }
    }
    return {
      completed: Boolean(setup.completed),
      profile: this.effectiveProfile(),
      detectedProfile,
      deviceName: setup.deviceName || '',
      host: {
        arch: hostArch,
        memoryBytes,
        cpus: os.cpus().length,
        hostname: os.hostname(),
        dockerAvailable: await this.dockerAvailable(),
        simulated: Boolean(this.services.docker.simulated),
      },
      profiles: PROFILE_IDS.map((id) => ({ id, ...profiles[id], apps: (profiles[id]?.apps || []).filter((appId) => appsFor(id).some((app) => app.id === appId)) })),
      apps: Object.fromEntries(PROFILE_IDS.map((id) => [id, appsFor(id)])),
      resources,
      wikipedia: this.catalog.curated.wikipediaOptions || [],
    }
  }

  async completeSetup(payload = {}) {
    if (this.stateStore.data.setup.completed) {
      throw httpError(409, 'setup_already_completed', 'Setup is already complete. Change settings from the Settings page.')
    }
    const memoryBytes = (await this.services.docker.info())?.memoryBytes || os.totalmem()
    const detectedProfile = this.detectProfile(memoryBytes)
    const profile = PROFILE_IDS.includes(payload.profile) ? payload.profile : detectedProfile
    const hostArch = await this.services.hostArch()
    const allowedClasses = profile === 'pi3' ? ['pi3'] : profile === 'pi4' ? ['pi3', 'pi4'] : ['pi3', 'pi4', 'x86']
    const profiles = this.catalog.setup.profiles

    const deviceName = payload.deviceName === undefined || payload.deviceName === null
      ? null
      : String(payload.deviceName).trim().slice(0, 40) || null

    const warnings = []
    const queuedApps = []
    const appIds = Array.isArray(payload.apps) ? [...new Set(payload.apps.map(String))] : []
    for (const appId of appIds) {
      const service = this.catalog.getService(appId)
      if (!service) {
        warnings.push(`Unknown app skipped: ${appId}`)
        continue
      }
      if (service.hidden || service.isDependency) {
        warnings.push(`${service.friendlyName} is installed automatically with its parent app and was skipped.`)
        continue
      }
      if (!this.catalog.isArchSupported(service, hostArch)) {
        warnings.push(`${service.friendlyName} is not available for ${hostArch} and was skipped.`)
        continue
      }
      if (!allowedClasses.includes(service.piClass || 'pi4')) {
        warnings.push(`${service.friendlyName} is not recommended for the ${profile} profile and was skipped.`)
        continue
      }
      try {
        await this.services.installService(appId)
        queuedApps.push(appId)
      } catch (error) {
        warnings.push(`${service.friendlyName}: ${error.message}`)
      }
    }

    const queuedDownloads = []
    const resourceIds = Array.isArray(payload.resources) ? [...new Set(payload.resources.map(String))] : []
    for (const resourceId of resourceIds) {
      try {
        // The wizard offers packs; single files are accepted as well.
        if (this.zim.collectionsFromCatalog().some((pack) => pack.id === resourceId)) {
          const { queued, skipped } = await this.zim.installCollection(resourceId)
          queuedDownloads.push(...queued.map((entry) => ({ resourceId: entry.resourceId, jobId: entry.jobId })))
          for (const entry of skipped) {
            if (!['already_installed', 'download_in_progress'].includes(entry.reason)) warnings.push(`Library file ${entry.resourceId}: ${entry.reason}`)
          }
          continue
        }
        const job = await this.zim.installCurated(resourceId)
        queuedDownloads.push({ resourceId, jobId: job.id })
      } catch (error) {
        warnings.push(`Library resource ${resourceId}: ${error.message}`)
      }
    }
    let wikipedia = null
    if (payload.wikipedia && payload.wikipedia !== 'none') {
      try {
        const job = await this.zim.installWikipedia(String(payload.wikipedia))
        if (!job.skipped) {
          wikipedia = { optionId: String(payload.wikipedia), jobId: job.id }
          queuedDownloads.push({ resourceId: `wikipedia-${payload.wikipedia}`, jobId: job.id })
        }
      } catch (error) {
        warnings.push(`Wikipedia: ${error.message}`)
      }
    }

    this.stateStore.data.setup = {
      completed: true,
      profile,
      deviceName,
      completedAt: nowIso(),
    }
    if (deviceName) this.stateStore.data.settings.deviceName = deviceName
    if (this.stateStore.data.settings.aiModel && profile === 'pi3' && queuedApps.includes('ollama')) {
      warnings.push('Local AI models are not recommended on a Raspberry Pi 3. The AI Assistant can be removed from the Apps page if you change your mind.')
    }
    this.stateStore.scheduleSave()
    this.logger?.info('Setup completed.', { profile, apps: queuedApps.length, downloads: queuedDownloads.length })
    return {
      completed: true,
      profile,
      queued: { apps: queuedApps, downloads: queuedDownloads, wikipedia },
      warnings,
    }
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  getSettings() {
    const settings = this.stateStore.data.settings
    return {
      theme: settings.theme === 'light' ? 'light' : 'dark',
      publicPortal: settings.publicPortal !== false,
      deviceName: settings.deviceName || this.stateStore.data.setup?.deviceName || '',
      aiRemoteUrl: settings.aiRemoteUrl || '',
      aiModel: settings.aiModel || 'llama3.2:1b',
      aiRemoteType: settings.aiRemoteType === 'openai' ? 'openai' : 'ollama',
      aiRemoteKeySet: Boolean(settings.aiRemoteKey),
      ai: { instructions: '', style: 'balanced', contextSize: 4096, thinking: false, ...settings.ai },
      autoUpdate: { ...settings.autoUpdate },
      updateManifestConfigured: Boolean(this.config.updateManifestUrl),
      hostArch: settings.hostArch || null,
    }
  }

  async updateSettings(patch = {}) {
    if (!patch || typeof patch !== 'object') throw httpError(400, 'invalid_body', 'A JSON object is required.')
    // Work on a copy so an invalid field cannot leave half of the change applied.
    const settings = { ...this.stateStore.data.settings }
    let setupName
    if ('publicPortal' in patch) settings.publicPortal = Boolean(patch.publicPortal)
    if ('theme' in patch) {
      if (!['dark', 'light'].includes(patch.theme)) throw httpError(400, 'invalid_theme', 'Theme must be dark or light.')
      settings.theme = patch.theme
    }
    if ('deviceName' in patch) {
      const name = String(patch.deviceName ?? '').trim()
      if (name.length > 40) throw httpError(400, 'invalid_device_name', 'Device name must be 40 characters or fewer.')
      settings.deviceName = name || null
      setupName = name || null
    }
    if ('aiModel' in patch) {
      if (!isValidModelName(patch.aiModel)) throw httpError(400, 'invalid_model', 'Choose a valid model name.')
      settings.aiModel = patch.aiModel
    }
    if ('aiRemoteType' in patch) {
      if (!['ollama', 'openai'].includes(patch.aiRemoteType)) throw httpError(400, 'invalid_ai_server', 'The AI server type must be ollama or openai.')
      settings.aiRemoteType = patch.aiRemoteType
    }
    if ('aiRemoteKey' in patch) {
      const key = String(patch.aiRemoteKey ?? '').trim()
      if (key.length > 400 || /[^\x21-\x7e]/.test(key)) throw httpError(400, 'invalid_key', 'That access key contains invalid characters.')
      settings.aiRemoteKey = key
    }
    if ('ai' in patch) {
      const ai = { ...settings.ai }
      const next = patch.ai && typeof patch.ai === 'object' ? patch.ai : {}
      if ('instructions' in next) {
        ai.instructions = String(next.instructions ?? '').trim()
        if (ai.instructions.length > 2000) throw httpError(400, 'invalid_instructions', 'Instructions can be at most 2000 characters.')
      }
      if ('style' in next) {
        if (!Object.hasOwn(RESPONSE_STYLES, next.style)) throw httpError(400, 'invalid_style', 'Choose one of the listed answer styles.')
        ai.style = next.style
      }
      if ('contextSize' in next) {
        ai.contextSize = Number(next.contextSize)
        if (![2048, 4096, 8192, 16384, 32768].includes(ai.contextSize)) throw httpError(400, 'invalid_context', 'Choose one of the listed context sizes.')
      }
      if ('thinking' in next) ai.thinking = Boolean(next.thinking)
      settings.ai = ai
    }
    if ('aiRemoteUrl' in patch) {
      const raw = String(patch.aiRemoteUrl ?? '').trim()
      if (!raw) {
        settings.aiRemoteUrl = ''
      } else {
        let url
        try {
          url = assertHttpUrl(raw, { allowPrivate: true, label: 'Ollama URL' })
        } catch (error) {
          throw httpError(400, 'invalid_ollama_url', error.message)
        }
        // The client adds /v1 itself.
        url.pathname = url.pathname.replace(/\/v1\/?$/, '/')
        if (url.username || url.password || url.search || url.hash) {
          throw httpError(400, 'invalid_ollama_url', 'Enter only the base URL, for example http://192.168.1.20:11434.')
        }
        settings.aiRemoteUrl = url.toString().replace(/\/+$/, '')
      }
    }
    if ('autoUpdate' in patch) {
      if (!patch.autoUpdate || typeof patch.autoUpdate !== 'object') throw httpError(400, 'invalid_auto_update', 'autoUpdate must be an object.')
      const next = { ...settings.autoUpdate }
      if ('enabled' in patch.autoUpdate) next.enabled = Boolean(patch.autoUpdate.enabled)
      if ('includeContent' in patch.autoUpdate) next.includeContent = Boolean(patch.autoUpdate.includeContent)
      if ('includeCore' in patch.autoUpdate) next.includeCore = Boolean(patch.autoUpdate.includeCore)
      if ('includeApps' in patch.autoUpdate) next.includeApps = Boolean(patch.autoUpdate.includeApps)
      for (const key of ['windowStart', 'windowEnd']) {
        if (key in patch.autoUpdate) {
          const value = String(patch.autoUpdate[key] ?? '').trim()
          if (!TIME_PATTERN.test(value)) throw httpError(400, 'invalid_window', 'Window times must use 24-hour HH:MM format.')
          next[key] = value.length === 4 ? `0${value}` : value
        }
      }
      settings.autoUpdate = next
    }
    Object.assign(this.stateStore.data.settings, settings)
    if (setupName !== undefined && this.stateStore.data.setup?.completed) this.stateStore.data.setup.deviceName = setupName
    if ('aiRemoteUrl' in patch || 'aiRemoteType' in patch || 'aiRemoteKey' in patch) this.ollama.invalidate()
    if ('autoUpdate' in patch) this.syncAutoUpdateFlags()
    this.stateStore.scheduleSave()
    return this.getSettings()
  }

  /**
   * The global auto-update switch is authoritative: enabling it (with app
   * updates included) opts every installed, clean-tag app in, and disabling it
   * opts them out. Individual apps can still be toggled from their detail view.
   */
  syncAutoUpdateFlags() {
    const auto = this.stateStore.data.settings.autoUpdate || {}
    const enabled = Boolean(auto.enabled && auto.includeApps)
    for (const service of this.catalog.services) {
      if (service.autoUpdateEligible === false) continue
      if (!this.stateStore.data.services[service.id]) continue
      this.stateStore.data.services[service.id].autoUpdateEnabled = enabled
    }
    return enabled
  }

  // ── Core updates ───────────────────────────────────────────────────────────

  async coreUpdateStatus() {
    const settings = this.stateStore.data.settings
    const request = await readJsonFile(this.config.updateRequestPath, null)
    const hostStatus = await readJsonFile(this.config.updateStatusPath, null)
    const current = parseSemver(this.config.version)
    const latest = parseSemver(settings.coreUpdate?.latestVersion || '')
    return {
      currentVersion: this.config.version,
      manifestUrl: this.config.updateManifestUrl || null,
      manifestConfigured: Boolean(this.config.updateManifestUrl),
      info: { ...settings.coreUpdate },
      updateAvailable: Boolean(current && latest && compareSemver(latest, current) > 0),
      pendingRequest: request,
      hostStatus,
      logTail: await tailFile(this.config.updateLogPath, 40),
      runtime: this.config.runtime,
    }
  }

  async checkCoreUpdate() {
    if (!this.config.updateManifestUrl) {
      throw httpError(409, 'manifest_not_configured', 'No update manifest URL is configured. Set BEACON_UPDATE_MANIFEST_URL in /opt/beacon/.env, then run "beacon update".')
    }
    let response
    try {
      response = await fetchWithTimeout(this.config.updateManifestUrl, { headers: { Accept: 'application/json' } }, 15_000, this.fetch)
    } catch (error) {
      const message = `Could not reach the update manifest: ${error.message}`
      this.#setCoreUpdateError(message)
      throw httpError(502, 'update_check_failed', message)
    }
    if (!response.ok) {
      const message = `The update manifest returned HTTP ${response.status}.`
      this.#setCoreUpdateError(message)
      throw httpError(502, 'update_check_failed', message)
    }
    let body
    try {
      body = await response.json()
    } catch {
      const message = 'The update manifest is not valid JSON.'
      this.#setCoreUpdateError(message)
      throw httpError(502, 'update_check_failed', message)
    }
    const version = String(body?.version ?? '').trim().replace(/^v/i, '')
    if (!parseSemver(version)) {
      const message = 'The update manifest does not contain a valid semantic version.'
      this.#setCoreUpdateError(message)
      throw httpError(502, 'update_check_failed', message)
    }
    let downloadUrl = null
    if (body.url) {
      try {
        downloadUrl = assertHttpUrl(String(body.url), { label: 'Update download URL' }).toString()
      } catch {
        downloadUrl = null
      }
    }
    this.stateStore.data.settings.coreUpdate = {
      ...this.stateStore.data.settings.coreUpdate,
      latestVersion: version,
      latestNotes: body.notes ? stripHtml(String(body.notes)).slice(0, 2000) : null,
      downloadUrl,
      checkedAt: nowIso(),
      error: null,
    }
    this.stateStore.scheduleSave()
    return this.coreUpdateStatus()
  }

  #setCoreUpdateError(message) {
    this.stateStore.data.settings.coreUpdate = {
      ...this.stateStore.data.settings.coreUpdate,
      checkedAt: nowIso(),
      error: message,
    }
    this.stateStore.scheduleSave()
  }

  async requestCoreUpdate() {
    const info = this.stateStore.data.settings.coreUpdate || {}
    const request = {
      requestedAt: nowIso(),
      currentVersion: this.config.version,
      targetVersion: info.latestVersion || null,
      source: 'admin-ui',
    }
    await ensureDir(path.dirname(this.config.updateRequestPath))
    await writeJsonAtomic(this.config.updateRequestPath, request)
    this.stateStore.data.settings.coreUpdate = { ...info, requestedAt: request.requestedAt }
    this.stateStore.scheduleSave()
    this.logger?.info('Core update requested from the admin interface.')
    return {
      requested: true,
      request,
      note: this.config.runtime === 'docker'
        ? 'The host update watcher will rebuild and restart Beacon shortly. The interface may be unavailable for a few minutes.'
        : 'Request recorded. Run "beacon update" on the host to rebuild and restart Beacon.',
    }
  }

  // ── App updates ────────────────────────────────────────────────────────────

  async runAppUpdateCheck({ apply = false, ignoreWindow = false } = {}) {
    if (this.autoUpdateRunning) throw httpError(409, 'update_check_running', 'An app update check is already running.')
    this.autoUpdateRunning = true
    try {
      const results = await this.services.checkAllUpdates()
      const updated = []
      const failed = []
      const settings = this.stateStore.data.settings
      if (apply) {
        if (!ignoreWindow && !withinWindow(settings.autoUpdate.windowStart, settings.autoUpdate.windowEnd)) {
          return { checked: results, updated, failed, skipped: 'outside_window' }
        }
        await this.services.syncStatuses()
        for (const service of this.catalog.services) {
          if (service.autoUpdateEligible === false) continue
          const runtime = this.services.runtime(service.id)
          if (!runtime.installed || !runtime.autoUpdateEnabled || !runtime.availableUpdateVersion) continue
          if (this.services.runtime(service.id).installationStatus !== 'idle') continue
          try {
            await this.services.updateService(service.id, { version: runtime.availableUpdateVersion })
            await this.services.whenIdle()
            if (runtime.lastError) failed.push({ id: service.id, error: runtime.lastError })
            else updated.push(service.id)
          } catch (error) {
            failed.push({ id: service.id, error: error.message })
          }
        }
        settings.autoUpdate.lastRunAt = nowIso()
      }
      settings.autoUpdate.lastCheckAt = nowIso()
      this.stateStore.scheduleSave()
      return { checked: results, updated, failed }
    } finally {
      this.autoUpdateRunning = false
    }
  }

  /** Called periodically by the scheduler in index.js. */
  async #autoCoreUpdate() {
    const { currentVersion, info, updateAvailable, pendingRequest } = await this.checkCoreUpdate()
    if (!updateAvailable || pendingRequest) return
    if (!isMinorOrPatch(currentVersion, info.latestVersion)) {
      this.logger?.info('A new major version is available. Install it from Settings when it suits you.', { version: info.latestVersion })
      return
    }
    // Never retry a version that already failed on its own.
    const auto = this.stateStore.data.settings.autoUpdate
    if (auto.lastCoreAttempt === info.latestVersion) return
    auto.lastCoreAttempt = info.latestVersion
    await this.requestCoreUpdate()
  }

  /** Whether the outside world can be reached; everything local keeps working without it. */
  async internetStatus() {
    if (this.internet && Date.now() - this.internet.at < 60_000) return this.internet.value
    this.internet = { at: Date.now(), value: { online: false } }
    for (const url of ['https://download.kiwix.org/', 'https://build-metadata.protomaps.dev/']) {
      try {
        const response = await fetchWithTimeout(url, { method: 'HEAD', redirect: 'manual' }, 5000, this.fetch)
        await response.body?.cancel().catch(() => {})
        this.internet.value = { online: true }
        break
      } catch {
        // Try the next server.
      }
    }
    return this.internet.value
  }

  /** Everything needed to ask for help, without addresses, names, keys or file contents. */
  async debugReport() {
    const info = await this.info()
    const redact = (value) => String(value)
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[address]')
      .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, '[address]')
      .replace(/https?:\/\/[^\s"')]+/gi, (url) => {
        try {
          return `[url at ${['kiwix.org', 'fda.gov', 'protomaps.com', 'protomaps.dev'].find((host) => new URL(url).hostname.endsWith(host)) || 'other host'}]`
        } catch {
          return '[url]'
        }
      })
      .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
      .replace(/\b(password|token|secret|key|code)\b["']?\s*[:=]\s*["']?[^\s"',}]+/gi, '$1=[hidden]')
      .replaceAll(info.host.hostname || '\u0000', '[host]')
    const { services } = await this.services.listServices({ includeHidden: true })
    return {
      createdAt: nowIso(),
      version: info.version,
      runtime: info.runtime,
      profile: info.profile,
      host: { platform: info.host.platform, osRelease: info.host.osRelease, arch: info.host.arch, node: info.host.node, cpus: info.host.cpus, cpuModel: info.host.cpuModel, memoryTotalBytes: info.host.memoryTotalBytes, memoryFreeBytes: info.host.memoryFreeBytes, uptimeSec: info.host.uptimeSec, loadAverage: info.host.loadAverage },
      docker: { available: info.docker.available, simulated: info.docker.simulated, version: info.docker.info?.serverVersion || null, gpu: info.docker.info?.gpu || null },
      storage: { freeBytes: info.storage.freeBytes, totalBytes: info.storage.totalBytes, breakdown: info.storageBreakdown },
      library: info.library,
      internet: await this.internetStatus(),
      apps: services.filter((service) => service.installed && !service.isCustom).map((service) => ({ id: service.id, image: service.image, status: service.status, lastError: service.lastError ? redact(service.lastError) : null })),
      customApps: services.filter((service) => service.isCustom).length,
      failedJobs: this.jobs.jobs.filter((job) => job.status === 'failed').slice(-10).map((job) => ({ type: job.type, error: redact(job.error || '') })),
      logs: (this.logger?.recent(200) || []).map((entry) => redact(JSON.stringify(entry))),
    }
  }

  async schedulerTick() {
    const settings = this.stateStore.data.settings
    const auto = settings.autoUpdate
    const now = Date.now()
    const lastCheck = auto.lastCheckAt ? Date.parse(auto.lastCheckAt) : 0
    const lastRun = auto.lastRunAt ? Date.parse(auto.lastRunAt) : 0
    // The window is local time, so "today" must be too.
    const ranToday = lastRun > 0 && new Date(lastRun).toDateString() === new Date().toDateString()
    if (auto.enabled && withinWindow(auto.windowStart, auto.windowEnd)) {
      if (auto.includeApps && !ranToday && now - lastCheck > 30 * 60_000) {
        await this.runAppUpdateCheck({ apply: true })
        return
      }
      const today = new Date().toDateString()
      if (auto.includeContent && this.content && auto.contentRunOn !== today) {
        auto.contentRunOn = today
        this.stateStore.scheduleSave()
        await this.content.checkUpdates()
        await this.content.applyAll()
        return
      }
      // Last, because updating Beacon restarts it.
      if (auto.includeCore && this.config.updateManifestUrl && auto.coreRunOn !== today && !this.jobs.findActive('zim.download')) {
        auto.coreRunOn = today
        this.stateStore.scheduleSave()
        await this.#autoCoreUpdate()
        return
      }
    }
    if (now - lastCheck > 24 * 60 * 60_000) {
      await this.runAppUpdateCheck({ apply: false })
    }
  }

  // ── Backups ────────────────────────────────────────────────────────────────

  backupsDir() {
    return path.join(this.config.homeDir, 'backups')
  }

  backupPath(name) {
    if (typeof name !== 'string' || !BACKUP_NAME.test(name)) {
      throw httpError(400, 'invalid_backup_name', 'That backup name is not valid.')
    }
    return resolveInside(this.backupsDir(), name)
  }

  async listBackups() {
    await ensureDir(this.backupsDir())
    const names = await fs.readdir(this.backupsDir())
    const backups = []
    for (const name of names) {
      if (!BACKUP_NAME.test(name)) continue
      try {
        const stat = await fs.stat(path.join(this.backupsDir(), name))
        if (!stat.isFile()) continue
        backups.push({ name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString(), uploaded: name.startsWith('beacon-upload-') })
      } catch {
        // skip
      }
    }
    backups.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    return backups
  }

  /** Run tar inside the home folder. UTF-8 keeps accented file names readable in listings. */
  async #tar(args, options = {}) {
    try {
      const result = await this.exec('tar', args, {
        cwd: this.config.homeDir,
        env: { ...process.env, LC_ALL: 'C.UTF-8' },
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        ...options,
      })
      return { code: 0, ...result }
    } catch (error) {
      const wrapped = new Error(String(error?.stderr || error?.stdout || error?.message || 'tar failed').trim().slice(0, 500))
      wrapped.code = error?.code
      wrapped.stdout = error?.stdout
      wrapped.stderr = error?.stderr
      throw wrapped
    }
  }

  async #contentBytes() {
    let total = 0
    for (const entry of await fs.readdir(this.config.storageDir, { withFileTypes: true }).catch(() => [])) {
      if (REBUILDABLE.includes(entry.name)) continue
      total += await directorySize(path.join(this.config.storageDir, entry.name), 32)
    }
    return total
  }

  async queueBackup({ includeContent = true, stopApps = false, label = '' } = {}) {
    if (this.jobs.findActive('system.backup')) throw httpError(409, 'backup_running', 'A backup is already being created.')
    if (includeContent) await assertFreeSpace(this.config.homeDir, await this.#contentBytes(), 'This backup')
    return this.jobs.publicJob(this.jobs.create({
      type: 'system.backup',
      title: includeContent ? 'Creating full backup' : 'Creating settings backup',
      meta: { includeContent, stopApps, label },
    }))
  }

  async createBackup({ includeContent = true, stopApps = false, label = '', signal = undefined } = {}) {
    const backupsDir = this.backupsDir()
    await ensureDir(backupsDir)
    let name = `beacon-backup-${utcStamp()}.tar.gz`
    while (await pathExists(path.join(backupsDir, name)) || await pathExists(path.join(backupsDir, `${name}.part`))) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      name = `beacon-backup-${utcStamp()}.tar.gz`
    }
    await this.flush()
    const manifest = {
      product: 'Beacon',
      version: this.config.version,
      createdAt: nowIso(),
      includeContent: Boolean(includeContent),
      label: String(label || '').slice(0, 80),
      profile: this.effectiveProfile(),
    }
    await writeJsonAtomic(path.join(this.config.homeDir, 'backup-manifest.json'), manifest)
    const dest = path.join(backupsDir, name)
    const part = `${dest}.part`
    // Sign-in data belongs to the device, not to the backup.
    const args = ['-czf', `backups/${name}.part`]
    for (const pattern of ['data/auth.json*', 'data/*.bak', 'data/*.corrupt-*', '*.part', '*.tmp', '*.tmp-*']) args.push(`--exclude=${pattern}`)
    // Models and vector indexes can be downloaded or rebuilt; skip them.
    if (includeContent) for (const skip of REBUILDABLE) args.push(`--exclude=storage/${skip}`)
    args.push('backup-manifest.json', 'data')
    if (includeContent && await pathExists(path.join(this.config.homeDir, 'storage'))) args.push('storage')

    const startApps = includeContent && stopApps ? await this.services.stopRunning() : async () => {}
    try {
      // Owner-only from the first byte: archives contain app data and credentials.
      await (await fs.open(part, 'w', 0o600)).close()
      await this.#tar(args, { signal }).catch((error) => {
        // GNU tar exits with 1 when a file changed while it was read; the archive is complete.
        if (Number(error.code) !== 1 || !/changed as we read it|file removed before we read it/i.test(error.message)) throw error
        this.logger?.warn('Some files changed while the backup was running.', { error: error.message })
      })
      await fs.rename(part, dest)
    } catch (error) {
      await fs.rm(part, { force: true }).catch(() => {})
      if (signal?.aborted) throw Object.assign(new Error('Backup cancelled'), { name: 'AbortError' })
      throw httpError(500, 'backup_failed', `Backup could not be created: ${error.message}`)
    } finally {
      await startApps()
    }
    const stat = await fs.stat(dest)
    this.logger?.info('Backup created.', { name, bytes: stat.size, includeContent })
    return {
      backup: { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString(), includeContent: Boolean(includeContent) },
      manifest,
    }
  }

  async deleteBackup(name) {
    const file = this.backupPath(name)
    try {
      await fs.access(file)
    } catch {
      throw httpError(404, 'backup_not_found', 'That backup does not exist.')
    }
    await fs.rm(file, { force: true })
    return { removed: true, name }
  }

  async saveUploadedBackup(buffer) {
    if (!buffer || buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
      throw httpError(400, 'invalid_backup', 'Upload a .tar.gz backup archive created by Beacon.')
    }
    if (buffer.length > this.config.maxUploadBytes) {
      throw httpError(413, 'file_too_large', `Backup uploads are limited to ${Math.round(this.config.maxUploadBytes / (1024 * 1024))} MB. Copy larger archives to /opt/beacon/backups and restore them by name.`)
    }
    await ensureDir(this.backupsDir())
    const name = `beacon-upload-${utcStamp()}.tar.gz`
    const file = path.join(this.backupsDir(), name)
    await fs.writeFile(file, buffer, { mode: 0o600 })
    return { name, sizeBytes: buffer.length }
  }

  /** Validate the archive listing before extracting anything. */
  async #validateArchive(relativePath) {
    const problems = []
    let hasState = false
    let includesContent = false
    const options = { cwd: this.config.homeDir, env: { ...process.env, LC_ALL: 'C.UTF-8' } }
    const checkName = (line, stream) => {
      if (stream !== 'stdout') return
      const name = line.replace(/^\.\//, '')
      if (!name || name === '.') return
      const known = /^(?:backup-manifest\.json$|data(?:\/|$)|storage(?:\/|$))/.test(name)
      if (!known || name.includes('\\') || name.split('/').includes('..')) problems.push(`unexpected path "${name.slice(0, 120)}"`)
      if (name === 'data/state.json') hasState = true
      if (name.startsWith('storage/')) includesContent = true
    }
    // Only regular files and folders: links and devices could reach outside the home folder.
    const checkType = (line, stream) => {
      if (stream === 'stdout' && !/^[-d]/.test(line)) problems.push('links or special files')
    }
    try {
      await runStreaming('tar', ['-tzf', relativePath], { ...options, onLine: checkName })
      await runStreaming('tar', ['-tvzf', relativePath], { ...options, onLine: checkType })
    } catch (error) {
      throw httpError(400, 'invalid_backup', `The backup archive could not be read: ${error.message}`)
    }
    if (problems.length) throw httpError(400, 'invalid_backup', `The archive is not a safe Beacon backup: it contains ${problems[0]}.`)
    if (!hasState) throw httpError(400, 'invalid_backup', 'The archive is not a Beacon backup (data/state.json is missing).')
    return { includesContent }
  }

  /**
   * Replace state (and content, for full backups) with an archive. Current files
   * are moved to `restore-previous/` rather than deleted, so every step can be
   * undone, and folders that the archive does not contain are left alone.
   */
  async restoreBackup(name) {
    if (this.restoring) throw httpError(409, 'restore_running', 'A restore is already in progress.')
    if (this.jobs.list().some((job) => ['queued', 'running'].includes(job.status))) {
      throw httpError(409, 'jobs_active', 'Wait for active background jobs to finish or cancel them before restoring a backup.')
    }
    const file = this.backupPath(name)
    const archive = await fs.stat(file).catch(() => null)
    if (!archive) throw httpError(404, 'backup_not_found', 'That backup does not exist.')
    this.restoring = true
    this.jobs.pause()
    const home = this.config.homeDir
    const stagingName = `.restore-${utcStamp()}`
    const staging = path.join(home, stagingName)
    const previous = path.join(home, 'restore-previous')
    const moves = []
    let startApps = async () => {}
    try {
      const { includesContent } = await this.#validateArchive(`backups/${name}`)
      await assertFreeSpace(home, archive.size, 'Restoring this backup')
      await fs.mkdir(staging, { recursive: true, mode: 0o700 })
      await this.#tar(['-xzf', `../backups/${name}`], { cwd: staging })
      const state = await readJsonFile(path.join(staging, 'data', 'state.json'), null)
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw httpError(400, 'invalid_backup', 'The backup state file is missing or unreadable.')
      }
      const safety = await this.createBackup({ includeContent: false, label: 'pre-restore' })
      await this.services.whenIdle()
      if (includesContent) startApps = await this.services.stopRunning()

      // From here on, saving in-memory state would overwrite the restored files.
      await this.flush()
      for (const store of this.stores) store.freeze()
      this.onRestoreApplied?.()
      await fs.rm(previous, { recursive: true, force: true })
      const targets = ['data']
      if (includesContent) for (const entry of await fs.readdir(path.join(staging, 'storage'))) targets.push(`storage/${entry}`)
      const move = async (from, to) => {
        await ensureDir(path.dirname(to))
        await fs.rename(from, to)
        moves.push([from, to])
      }
      for (const target of targets) {
        if (await pathExists(path.join(home, target))) await move(path.join(home, target), path.join(previous, target))
        await move(path.join(staging, target), path.join(home, target))
      }
      // Keep this device's password and sessions.
      await fs.copyFile(path.join(previous, 'data', 'auth.json'), path.join(home, 'data', 'auth.json')).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      await writeJsonAtomic(path.join(home, 'data', 'restore-pending.json'), { name, restoredAt: nowIso() })
      this.logger?.info('Backup restored; restarting.', { name, safetyBackup: safety.backup.name })
      const result = { restored: true, name, safetyBackup: safety.backup.name, previousFiles: previous, includesContent, restartRequired: true }
      this.onRestoreComplete?.(result)
      return result
    } catch (error) {
      for (const [from, to] of moves.reverse()) {
        await fs.rename(to, from).catch((undoError) => this.logger?.error('Could not undo a restore step.', { from, to, error: undoError.message }))
      }
      for (const store of this.stores) store.unfreeze()
      await startApps()
      this.restoring = false
      this.jobs.resume()
      if (error?.status) throw error
      throw httpError(500, 'restore_failed', `Restore failed and the previous state was put back: ${error.message}`)
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Remove archives and staging folders left by a power cut. */
  async #cleanLeftovers() {
    const home = this.config.homeDir
    for (const name of await fs.readdir(home).catch(() => [])) {
      if (/^\.restore-\d{8}-\d{6}$/.test(name)) await fs.rm(path.join(home, name), { recursive: true, force: true })
    }
    for (const name of await fs.readdir(this.backupsDir()).catch(() => [])) {
      if (/^beacon-backup-.*\.part$/.test(name)) await fs.rm(path.join(this.backupsDir(), name), { force: true })
    }
  }

  /** First start after a restore: bring containers in line with the restored state. */
  async finishRestore() {
    await this.#cleanLeftovers()
    const marker = path.join(this.config.homeDir, 'data', 'restore-pending.json')
    if (!(await pathExists(marker))) return
    const outcome = await this.services.reconcile()
    await fs.rm(marker, { force: true })
    this.logger?.info('Restored apps were reconnected.', outcome)
  }
}
