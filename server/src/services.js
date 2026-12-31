import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  httpError,
  nowIso,
  uid,
  slugify,
  resolveInside,
  assertHttpUrl,
  parseSemver,
  writeFileAtomic,
} from './util.js'
import { normalizeArch } from './docker.js'

const execFileAsync = promisify(execFile)
const BUSY = new Set(['installing', 'updating', 'uninstalling'])
const ICONS = new Set([
  'book', 'spark', 'flask', 'note', 'school', 'file', 'folder', 'wrench', 'pencil', 'radio', 'antenna',
  'box', 'lock', 'film', 'globe', 'heart', 'shield', 'leaf', 'terminal', 'database', 'link', 'grid', 'compass', 'music',
])
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

export function replaceImageTag(image, tag) {
  const withoutDigest = String(image).split('@')[0]
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  const base = lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest
  return `${base}:${tag}`
}

export function mergeEnv(baseEnv, overrides) {
  const result = {}
  for (const item of baseEnv || []) {
    const index = String(item).indexOf('=')
    if (index > 0) result[String(item).slice(0, index)] = String(item).slice(index + 1)
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === null || value === undefined) delete result[key]
    else result[key] = String(value)
  }
  return result
}

/** Split a command string into argv without invoking a shell. */
export function splitCommand(input) {
  if (Array.isArray(input)) return input.map((part) => String(part))
  const text = String(input ?? '').trim()
  if (!text) return []
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (const char of text) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        parts.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (escaped) current += '\\'
  if (current) parts.push(current)
  if (quote) throw httpError(400, 'invalid_command', 'The command has an unclosed quote.')
  return parts
}

function parseEnvInput(input) {
  if (input === undefined || input === null) return {}
  const entries = []
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        const index = item.indexOf('=')
        if (index > 0) entries.push([item.slice(0, index), item.slice(index + 1)])
      } else if (item && typeof item === 'object' && item.key) {
        entries.push([item.key, item.value ?? ''])
      }
    }
  } else if (typeof input === 'object') {
    entries.push(...Object.entries(input))
  } else if (typeof input === 'string') {
    for (const line of input.split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith('#')) continue
      const index = line.indexOf('=')
      if (index > 0) entries.push([line.slice(0, index).trim(), line.slice(index + 1)])
    }
  }
  if (entries.length > 60) throw httpError(400, 'too_many_env', 'Use 60 environment variables or fewer.')
  const result = {}
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw httpError(400, 'invalid_env', `Invalid environment variable name: ${key || '(empty)'}`)
    }
    const value = String(rawValue ?? '')
    if (value.length > 8192 || value.includes('\0')) {
      throw httpError(400, 'invalid_env', `The value of ${key} is too long or contains a null byte.`)
    }
    result[key] = value
  }
  return result
}

function normalizePorts(input, { allowEmpty = false } = {}) {
  if (!Array.isArray(input) || (!input.length && !allowEmpty)) {
    throw httpError(400, 'invalid_ports', 'Add at least one port mapping, for example 8600 → 8080.')
  }
  if (input.length > 16) throw httpError(400, 'invalid_ports', 'Use 16 port mappings or fewer.')
  const ports = []
  const seen = new Set()
  for (const raw of input) {
    const host = Number(raw?.host)
    const container = Number(raw?.container)
    const protocol = String(raw?.protocol || 'tcp').toLowerCase()
    if (!Number.isInteger(host) || host < 1024 || host > 65535) {
      throw httpError(400, 'invalid_ports', 'Host ports must be whole numbers between 1024 and 65535.')
    }
    if (!Number.isInteger(container) || container < 1 || container > 65535) {
      throw httpError(400, 'invalid_ports', 'Container ports must be whole numbers between 1 and 65535.')
    }
    if (!['tcp', 'udp'].includes(protocol)) throw httpError(400, 'invalid_ports', 'Port protocol must be tcp or udp.')
    const key = `${host}/${protocol}`
    if (seen.has(key)) throw httpError(400, 'invalid_ports', `Port ${host}/${protocol} is listed twice.`)
    seen.add(key)
    ports.push({ host, container, protocol })
  }
  return ports
}

function normalizeVolumes(input) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw httpError(400, 'invalid_volumes', 'Volumes must be a list.')
  if (input.length > 12) throw httpError(400, 'invalid_volumes', 'Use 12 storage mounts or fewer.')
  const volumes = []
  for (const raw of input) {
    const source = String(raw?.source ?? '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(source) || source.length > 120) {
      throw httpError(400, 'invalid_volumes', 'Storage source must be a simple relative folder name such as "config" or "data/notes".')
    }
    const target = String(raw?.target ?? '').trim()
    const forbidden = /^\/(?:$|(?:etc|boot)\/?$|(?:proc|sys|dev)(?:\/|$)|(?:var\/)?run\/docker\.sock$)/
    // A colon would be read by Docker as the start of mount options.
    if (!/^\/[A-Za-z0-9._/@+-]*$/.test(target) || target.length > 200 || forbidden.test(target) || target.includes('..')) {
      throw httpError(400, 'invalid_volumes', 'Container target must be an absolute path such as /data or /config.')
    }
    volumes.push({ source, target, readOnly: Boolean(raw?.readOnly) })
  }
  return volumes
}

export class ServiceManager {
  constructor({ config, store, catalog, docker, logger = null, registry = null, execCommand = null, arch = null }) {
    this.config = config
    this.store = store
    this.catalog = catalog
    this.docker = docker
    this.logger = logger
    this.registry = registry
    this.execCommand = execCommand || (async (file, args) => execFileAsync(file, args, { windowsHide: true }))
    this.archOverride = arch
    this.chain = Promise.resolve()
    this.preinstallHooks = new Map()
    this.onFirstInstall = null
    this.interrupted = []
    this.hostArchCache = null
    this.hostArchAt = 0
  }

  registerPreinstall(name, fn) {
    this.preinstallHooks.set(name, fn)
  }

  // ── Runtime state helpers ──────────────────────────────────────────────────

  runtime(id) {
    const services = this.store.data.services
    if (!services[id]) {
      services[id] = {
        installed: false,
        installationStatus: 'idle',
        autoUpdateEnabled: false,
        customUrl: null,
        imageOverride: null,
        availableUpdateVersion: null,
        availableUpdateCheckedAt: null,
        updateCheckError: null,
        lastError: null,
        installedAt: null,
        installedImage: null,
        status: 'not_installed',
      }
    }
    const runtime = services[id]
    if (runtime.availableUpdateCheckedAt === undefined) runtime.availableUpdateCheckedAt = null
    if (runtime.updateCheckError === undefined) runtime.updateCheckError = null
    if (runtime.imageOverride === undefined) runtime.imageOverride = null
    if (runtime.autoUpdateEnabled === undefined) runtime.autoUpdateEnabled = false
    if (runtime.customUrl === undefined) runtime.customUrl = null
    if (runtime.availableUpdateVersion === undefined) runtime.availableUpdateVersion = null
    if (runtime.lastError === undefined) runtime.lastError = null
    if (runtime.installedImage === undefined) runtime.installedImage = null
    if (runtime.installedAt === undefined) runtime.installedAt = null
    if (runtime.status === undefined) runtime.status = runtime.installed ? 'unknown' : 'not_installed'
    return runtime
  }

  customApps() {
    const settings = this.store.data.settings
    if (!Array.isArray(settings.customApps)) settings.customApps = []
    return settings.customApps
  }

  linkTiles() {
    const settings = this.store.data.settings
    if (!Array.isArray(settings.linkTiles)) settings.linkTiles = []
    return settings.linkTiles
  }

  effectiveImage(service, runtime = this.runtime(service.id)) {
    return runtime.imageOverride || service.image
  }

  /** Catalog defaults, then passwords made on this device, then the user's own values. */
  effectiveEnv(service, runtime = this.runtime(service.id)) {
    return mergeEnv(service.env, { ...runtime.generatedEnv, ...runtime.envOverride })
  }

  /** A USB receiver serves one program at a time, so stop the other apps that use it. */
  async #releaseUsb(service) {
    if (!service.usb) return
    for (const other of this.catalog.services) {
      if (other.id === service.id || other.usb !== service.usb || !this.runtime(other.id).installed) continue
      await this.docker.stop(other.containerName)
        .catch((error) => this.logger?.warn(`Could not stop ${other.containerName}.`, { error: error.message }))
    }
  }

  /** Give an app its first settings. A file that already holds settings is never touched. */
  async #writeDefaultFiles(service) {
    for (const { path: relative, json } of service.defaultFiles || []) {
      const file = resolveInside(this.config.storageDir, relative)
      const current = await fs.readFile(file, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      // Images may ship an empty "{}" in place of settings.
      if (!['', '{}'].includes(current.trim())) continue
      await fs.mkdir(path.dirname(file), { recursive: true })
      await writeFileAtomic(file, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o644 })
    }
  }

  async hostArch() {
    if (this.archOverride) return this.archOverride
    const now = Date.now()
    if (this.hostArchCache && now - this.hostArchAt < 15_000) return this.hostArchCache
    const info = await this.docker.info()
    this.hostArchCache = info?.architecture || normalizeArch(os.arch())
    this.hostArchAt = now
    return this.hostArchCache
  }

  /** Run lifecycle work one at a time. Failures are recorded on the app itself. */
  enqueue(label, task) {
    this.chain = this.chain.then(task).catch((error) => {
      this.logger?.warn(`Service task failed: ${label}`, { error: error?.message || String(error) })
    })
    return this.chain
  }

  /**
   * An operation cut short by a power loss would otherwise stay "installing"
   * forever and block every later action on that app.
   */
  recoverInterrupted() {
    let changed = false
    const customs = this.customApps()
    const entries = [...Object.entries(this.store.data.services), ...customs.map((app) => [app.id, app])]
    for (const [id, entry] of entries) {
      if (!BUSY.has(entry.installationStatus)) continue
      // A first install continues once by itself. A second interruption waits for the
      // administrator, so an app that brings the device down cannot do it in a loop.
      if (!entry.installed && entry.installationStatus === 'installing' && !entry.resumed) {
        entry.resumed = true
        this.interrupted.push(id)
      }
      entry.lastError = 'The last operation was interrupted by a restart. Try it again.'
      entry.installationStatus = entry.installed ? 'idle' : 'error'
      changed = true
    }
    if (changed) this.store.scheduleSave()
  }

  /** Continue the first installs that a restart or a power cut interrupted. */
  async resumeInterrupted() {
    for (const id of this.interrupted.splice(0)) {
      await this.installService(id).catch((error) => this.logger?.warn(`Could not continue installing ${id}.`, { error: error.message }))
    }
  }

  installedTargets() {
    return [
      ...this.catalog.services.filter((service) => this.runtime(service.id).installed)
        .map((service) => ({ id: service.id, containerName: service.containerName })),
      ...this.customApps().filter((app) => app.installed).map((app) => ({ id: app.id, containerName: app.containerName })),
    ]
  }

  /** Stop running apps and return a function that starts the same ones again. */
  async stopRunning() {
    if (!(await this.docker.available())) return async () => {}
    const running = new Set((await this.docker.listContainers()).filter((container) => container.state === 'running').map((container) => container.name))
    const names = this.installedTargets().map((target) => target.containerName).filter((name) => running.has(name))
    const forEach = async (action) => {
      for (const name of names) {
        await this.docker[action](name).catch((error) => this.logger?.warn(`Could not ${action} ${name}.`, { error: error.message }))
      }
    }
    await forEach('stop')
    return () => forEach('start')
  }

  /**
   * After a restore, containers still point at the replaced folders, and on a new
   * device they do not exist at all. Restart what is there and recreate the rest.
   */
  async reconcile() {
    if (!(await this.docker.available())) return { restarted: 0, recreated: 0 }
    const containers = await this.docker.listContainers()
    const existing = new Set(containers.map((container) => container.name))
    const running = new Set(containers.filter((container) => container.state === 'running').map((container) => container.name))
    let restarted = 0
    let recreated = 0
    await this.syncStatuses()
    for (const target of this.installedTargets()) {
      // Starting a stopped radio app here would take the receiver from the one in use.
      if (existing.has(target.containerName) && this.catalog.getService(target.id)?.usb && !running.has(target.containerName)) continue
      if (existing.has(target.containerName)) {
        await this.docker.restart(target.containerName).catch((error) => this.logger?.warn(`Could not restart ${target.containerName}.`, { error: error.message }))
        restarted += 1
      } else {
        await this.installService(target.id).then(() => { recreated += 1 }, (error) => this.logger?.warn(`Could not recreate ${target.id}.`, { error: error.message }))
      }
    }
    return { restarted, recreated }
  }

  /** A missing container leaves the app installed on paper; let it be recreated. */
  #canInstall(entry) {
    return !BUSY.has(entry.installationStatus) && (!entry.installed || ['missing', 'error'].includes(entry.status))
  }

  whenIdle() {
    return this.chain
  }

  // ── Status and listing ─────────────────────────────────────────────────────

  async syncStatuses() {
    const available = await this.docker.available()
    let containers = []
    let listed = false
    if (available) {
      try {
        containers = await this.docker.listContainers()
        listed = true
      } catch (error) {
        this.logger?.debug('Could not list managed containers.', { error: error.message })
      }
    }
    const byLabel = new Map(containers.map((container) => [container.labels?.['beacon.service'], container]))
    for (const service of this.catalog.services) {
      const runtime = this.runtime(service.id)
      if (BUSY.has(runtime.installationStatus)) {
        runtime.status = runtime.installationStatus === 'uninstalling' ? 'uninstalling' : 'installing'
        continue
      }
      if (!runtime.installed) {
        runtime.status = runtime.installationStatus === 'error' ? 'error' : 'not_installed'
        continue
      }
      if (!listed) {
        runtime.status = 'unknown'
        continue
      }
      const container = byLabel.get(service.id)
      if (!container) runtime.status = 'missing'
      else if (container.state === 'running') runtime.status = 'running'
      else if (['exited', 'created', 'dead'].includes(container.state)) runtime.status = 'stopped'
      else if (container.state === 'paused') runtime.status = 'paused'
      else if (container.state === 'restarting') runtime.status = 'starting'
      else runtime.status = 'unknown'
    }
    for (const app of this.customApps()) {
      if (BUSY.has(app.installationStatus)) {
        app.status = app.installationStatus === 'uninstalling' ? 'uninstalling' : 'installing'
        continue
      }
      if (!app.installed) {
        app.status = app.installationStatus === 'error' ? 'error' : 'not_installed'
        continue
      }
      if (!listed) {
        app.status = 'unknown'
        continue
      }
      const container = byLabel.get(app.id)
      if (!container) app.status = 'missing'
      else if (container.state === 'running') app.status = 'running'
      else if (['exited', 'created', 'dead'].includes(container.state)) app.status = 'stopped'
      else if (container.state === 'restarting') app.status = 'starting'
      else app.status = 'unknown'
    }
  }

  publicCatalogService(service, runtime, hostArch) {
    const supported = this.catalog.isArchSupported(service, hostArch)
    return {
      id: service.id,
      kind: 'catalog',
      containerName: service.containerName,
      friendlyName: service.friendlyName,
      poweredBy: service.poweredBy || null,
      description: service.description || '',
      icon: service.icon || 'grid',
      category: service.category || 'utility',
      displayOrder: service.displayOrder ?? 50,
      image: this.effectiveImage(service, runtime),
      installedImage: runtime.installedImage,
      sourceRepo: service.sourceRepo || null,
      ports: service.ports || [],
      env: Object.entries(this.effectiveEnv(service, runtime)).map(([key, value]) => `${key}=${value}`),
      volumes: service.volumes || [],
      command: service.command || [],
      uiLocation: service.uiLocation || null,
      internalUrl: service.internalUrl || null,
      dependsOn: service.dependsOn || [],
      architectures: service.architectures || ['all'],
      available: supported,
      unavailableReason: supported ? null : `This app is published for ${(service.architectures || []).join(', ')} only. Your host is ${hostArch}.`,
      minMemoryMB: service.minMemoryMB || 128,
      minDiskMB: service.minDiskMB || 64,
      piClass: service.piClass || 'pi4',
      hidden: Boolean(service.hidden),
      isDependency: Boolean(service.isDependency),
      autoUpdateEligible: service.autoUpdateEligible !== false,
      notes: service.notes || '',
      installed: Boolean(runtime.installed),
      installationStatus: runtime.installationStatus || 'idle',
      status: runtime.status || 'not_installed',
      autoUpdateEnabled: Boolean(runtime.autoUpdateEnabled),
      customUrl: runtime.customUrl || null,
      availableUpdateVersion: runtime.availableUpdateVersion || null,
      updateCheckedAt: runtime.availableUpdateCheckedAt || null,
      updateCheckError: runtime.updateCheckError || null,
      lastError: runtime.lastError || null,
      installedAt: runtime.installedAt || null,
      isCustom: false,
      isLinkTile: false,
    }
  }

  publicCustomApp(app) {
    return {
      id: app.id,
      kind: 'custom',
      containerName: app.containerName,
      friendlyName: app.friendlyName,
      poweredBy: 'Custom container',
      description: app.description || '',
      icon: app.icon || 'box',
      category: 'custom',
      displayOrder: 60,
      image: app.image,
      installedImage: app.installedImage || null,
      sourceRepo: null,
      ports: app.ports || [],
      env: Object.entries(app.env || {}).map(([key, value]) => `${key}=${value}`),
      volumes: app.volumes || [],
      command: app.command || [],
      uiLocation: app.uiLocation || null,
      internalUrl: null,
      dependsOn: [],
      architectures: ['all'],
      available: true,
      unavailableReason: null,
      minMemoryMB: 128,
      minDiskMB: 64,
      piClass: 'pi3',
      hidden: false,
      isDependency: false,
      autoUpdateEligible: Boolean(parseSemver(this.#tagOf(app.image))),
      notes: '',
      installed: Boolean(app.installed),
      installationStatus: app.installationStatus || 'idle',
      status: app.status || (app.installed ? 'unknown' : 'not_installed'),
      autoUpdateEnabled: Boolean(app.autoUpdateEnabled),
      customUrl: app.customUrl || null,
      availableUpdateVersion: app.availableUpdateVersion || null,
      updateCheckedAt: app.updateCheckedAt || null,
      updateCheckError: null,
      lastError: app.lastError || null,
      installedAt: app.installedAt || null,
      createdAt: app.createdAt || null,
      isCustom: true,
      isLinkTile: false,
    }
  }

  publicLinkTile(tile) {
    return {
      id: tile.id,
      kind: 'tile',
      containerName: null,
      friendlyName: tile.friendlyName,
      poweredBy: 'Shortcut',
      description: tile.description || '',
      icon: tile.icon || 'link',
      category: 'shortcuts',
      displayOrder: 70,
      image: null,
      installedImage: null,
      sourceRepo: null,
      ports: [],
      env: [],
      volumes: [],
      command: [],
      uiLocation: tile.url,
      internalUrl: null,
      dependsOn: [],
      architectures: ['all'],
      available: true,
      unavailableReason: null,
      minMemoryMB: 0,
      minDiskMB: 0,
      piClass: 'pi3',
      hidden: false,
      isDependency: false,
      autoUpdateEligible: false,
      notes: '',
      installed: true,
      installationStatus: 'idle',
      status: 'link',
      autoUpdateEnabled: false,
      customUrl: null,
      availableUpdateVersion: null,
      updateCheckedAt: null,
      updateCheckError: null,
      lastError: null,
      installedAt: tile.createdAt || null,
      linkColor: tile.color || '#f0a63a',
      url: tile.url,
      isCustom: false,
      isLinkTile: true,
    }
  }

  async listServices({ installedOnly = false, includeHidden = false, includeTiles = true, customOnly = false } = {}) {
    await this.syncStatuses()
    const hostArch = await this.hostArch()
    const services = []
    if (!customOnly) {
      for (const service of this.catalog.services) {
        const runtime = this.runtime(service.id)
        const supported = this.catalog.isArchSupported(service, hostArch)
        if (!supported && !runtime.installed) continue
        if (service.hidden && !runtime.installed && !includeHidden) continue
        if (installedOnly && !runtime.installed && !BUSY.has(runtime.installationStatus)) continue
        services.push(this.publicCatalogService(service, runtime, hostArch))
      }
    }
    for (const app of this.customApps()) {
      if (installedOnly && !app.installed && !BUSY.has(app.installationStatus)) continue
      services.push(this.publicCustomApp(app))
    }
    if (!customOnly && includeTiles && !installedOnly) {
      for (const tile of this.linkTiles()) services.push(this.publicLinkTile(tile))
    }
    services.sort((a, b) => (a.displayOrder ?? 50) - (b.displayOrder ?? 50) || a.friendlyName.localeCompare(b.friendlyName))
    const summary = {
      installed: services.filter((service) => service.installed && !service.isLinkTile).length,
      running: services.filter((service) => service.status === 'running').length,
      stopped: services.filter((service) => ['stopped', 'missing'].includes(service.status)).length,
      updatesAvailable: services.filter((service) => service.availableUpdateVersion).length,
      total: services.filter((service) => !service.isLinkTile).length,
    }
    return { services, summary, hostArch }
  }

  async getTarget(id) {
    const catalogService = this.catalog.getService(id)
    if (catalogService) {
      const runtime = this.runtime(id)
      const hostArch = await this.hostArch()
      return {
        kind: 'catalog',
        id,
        service: catalogService,
        runtime,
        containerName: catalogService.containerName,
        image: this.effectiveImage(catalogService, runtime),
        installed: Boolean(runtime.installed),
        status: runtime.status,
        supported: this.catalog.isArchSupported(catalogService, hostArch),
        public: this.publicCatalogService(catalogService, runtime, hostArch),
      }
    }
    const app = this.customApps().find((entry) => entry.id === id)
    if (app) {
      return {
        kind: 'custom',
        id,
        app,
        containerName: app.containerName,
        image: app.image,
        installed: Boolean(app.installed),
        status: app.status,
        supported: true,
        public: this.publicCustomApp(app),
      }
    }
    throw httpError(404, 'service_not_found', 'That app does not exist in the catalog or your custom apps.')
  }

  async getService(id) {
    const catalogService = this.catalog.getService(id)
    if (catalogService) {
      await this.syncStatuses()
      const hostArch = await this.hostArch()
      return this.publicCatalogService(catalogService, this.runtime(id), hostArch)
    }
    const app = this.customApps().find((entry) => entry.id === id)
    if (app) {
      await this.syncStatuses()
      return this.publicCustomApp(app)
    }
    const tile = this.linkTiles().find((entry) => entry.id === id)
    if (tile) return this.publicLinkTile(tile)
    throw httpError(404, 'service_not_found', 'That app does not exist in the catalog or your custom apps.')
  }

  // ── Preflight ──────────────────────────────────────────────────────────────

  async capacity() {
    let info = null
    try {
      info = await this.docker.info()
    } catch {
      // ignore
    }
    let diskFreeBytes = null
    try {
      const stats = await fs.statfs(this.config.storageDir)
      diskFreeBytes = Number(stats.bavail) * Number(stats.bsize)
    } catch {
      // ignore
    }
    return {
      memoryBytes: info?.memoryBytes || os.totalmem(),
      cpus: info?.cpus || os.cpus().length,
      diskFreeBytes,
    }
  }

  async preflight(serviceOrPayload, { ports, minMemoryMB = 128, minDiskMB = 64, architectures = ['all'], excludeServiceId = null } = {}) {
    const hostArch = await this.hostArch()
    const archSupported = architectures.includes('all') || architectures.includes(hostArch)
    const portConflicts = []
    const dockerAvailable = await this.docker.available()
    if (dockerAvailable && ports?.length) {
      try {
        const published = await this.docker.publishedPorts()
        const ownContainer = excludeServiceId ? this.#containerNameFor(excludeServiceId) : null
        for (const port of ports) {
          const usedBy = published.get(Number(port.host))
          if (usedBy && usedBy !== ownContainer) {
            portConflicts.push({ port: port.host, usedBy })
          }
        }
      } catch (error) {
        this.logger?.debug('Port conflict check failed.', { error: error.message })
      }
    }
    const capacity = await this.capacity()
    const warnings = []
    if (minMemoryMB && capacity.memoryBytes && minMemoryMB > (capacity.memoryBytes / (1024 * 1024)) * 0.55) {
      warnings.push({
        code: 'memory',
        severity: 'warning',
        message: `This app asks for about ${minMemoryMB} MB RAM, which is a large share of the ${Math.round(capacity.memoryBytes / (1024 * 1024))} MB detected. It may be slow or get killed on low-memory boards.`,
      })
    }
    if (minDiskMB && capacity.diskFreeBytes !== null && minDiskMB * 1024 * 1024 > capacity.diskFreeBytes) {
      warnings.push({
        code: 'disk',
        severity: 'warning',
        message: `This app wants about ${minDiskMB >= 1024 ? `${(minDiskMB / 1024).toFixed(1)} GB` : `${minDiskMB} MB`} of free disk space, but less than that is available in the storage filesystem.`,
      })
    }
    return {
      arch: { host: hostArch, supported: archSupported, required: architectures },
      portConflicts,
      resourceWarnings: warnings,
      dockerAvailable,
      canInstall: archSupported && dockerAvailable,
    }
  }

  #containerNameFor(id) {
    const service = this.catalog.getService(id)
    if (service) return service.containerName
    return this.customApps().find((entry) => entry.id === id)?.containerName || null
  }

  async preflightService(id) {
    const target = await this.getTarget(id)
    if (target.kind === 'catalog') {
      const { service } = target
      return this.preflight(service, {
        ports: service.ports || [],
        minMemoryMB: service.minMemoryMB,
        minDiskMB: service.minDiskMB,
        architectures: service.architectures || ['all'],
        excludeServiceId: id,
      })
    }
    return this.preflight(target.app, {
      ports: target.app.ports || [],
      minMemoryMB: 128,
      minDiskMB: 64,
      excludeServiceId: id,
    })
  }

  async suggestPort() {
    const used = new Set()
    for (const service of this.catalog.services) {
      for (const port of service.ports || []) used.add(port.host)
    }
    for (const app of this.customApps()) {
      for (const port of app.ports || []) used.add(port.host)
    }
    used.add(this.config.port)
    if (await this.docker.available()) {
      try {
        for (const port of (await this.docker.publishedPorts()).keys()) used.add(port)
      } catch {
        // ignore
      }
    }
    for (let port = 8600; port <= 8999; port += 1) {
      if (!used.has(port)) return port
    }
    throw httpError(409, 'no_free_port', 'No free port was found in the custom app range (8600-8999).')
  }

  // ── Preinstall actions ─────────────────────────────────────────────────────

  hostPathFor(volume, appId = null) {
    if (appId) {
      return resolveInside(path.join(this.config.storageDir, 'custom', appId), volume.source)
    }
    return resolveInside(this.config.storageDir, volume.source)
  }

  async ensureSelfSignedCert(certDir, commonName) {
    const certPath = path.join(certDir, 'cert.pem')
    const keyPath = path.join(certDir, 'key.pem')
    await fs.mkdir(certDir, { recursive: true })
    try {
      await Promise.all([fs.access(certPath), fs.access(keyPath)])
      return { certPath, keyPath }
    } catch {
      // Generate a fresh certificate below.
    }
    await this.execCommand('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '3650',
      '-subj', `/CN=${commonName}`,
      '-addext', 'subjectAltName=DNS:beacon-meshcore,DNS:beacon-vaultwarden,DNS:localhost,IP:127.0.0.1',
    ])
    await fs.chmod(certPath, 0o644).catch(() => {})
    await fs.chmod(keyPath, 0o600).catch(() => {})
    return { certPath, keyPath }
  }

  async preinstall(service) {
    for (const volume of service.volumes || []) {
      const hostPath = this.hostPathFor(volume)
      if (volume.file) {
        await fs.mkdir(path.dirname(hostPath), { recursive: true })
      } else {
        await fs.mkdir(hostPath, { recursive: true })
      }
    }
    const hookName = service.preinstall || service.id
    const hook = this.preinstallHooks.get(hookName)
    if (hook) await hook(service)
    if (service.id === 'meshcore-web') {
      const appDir = path.join(this.config.storageDir, 'meshcore-web')
      const certDir = path.join(appDir, 'certs')
      await this.ensureSelfSignedCert(certDir, 'Beacon MeshCore Web')
      // The image only serves plain HTTP, but browsers allow Bluetooth and USB on secure pages only.
      const webServer = `# Written by Beacon
server {
  listen 443 ssl default_server;
  ssl_certificate /certs/cert.pem;
  ssl_certificate_key /certs/key.pem;
  root /usr/share/nginx/html;
  try_files $uri /index.html;
}
`
      await fs.writeFile(path.join(appDir, 'nginx-ssl.conf'), webServer, 'utf8')
    }
    if (service.id === 'vaultwarden') {
      await this.ensureSelfSignedCert(path.join(this.config.storageDir, 'vaultwarden'), 'Beacon Vaultwarden')
    }
  }

  // ── Install / update / uninstall catalog apps ──────────────────────────────

  async installService(id) {
    const target = await this.getTarget(id)
    if (target.kind === 'custom') {
      if (!this.#canInstall(target.app)) {
        throw httpError(409, 'service_busy', 'That custom app is already installed or busy.')
      }
      target.app.installationStatus = 'installing'
      target.app.status = 'installing'
      target.app.lastError = null
      this.store.scheduleSave()
      this.enqueue(`install custom ${id}`, () => this.#doInstallCustom(id))
      return this.getService(id)
    }
    if (target.kind !== 'catalog') throw httpError(409, 'service_not_container', 'Shortcuts do not need to be installed.')
    const { service, runtime } = target
    if (runtime.installed) await this.syncStatuses()
    if (!target.supported) {
      throw httpError(409, 'arch_not_supported', `This app is not available for ${await this.hostArch()} hosts.`)
    }
    if (!this.#canInstall(runtime)) {
      throw httpError(409, 'service_busy', 'That app is already installed or an operation is in progress.')
    }
    if (!(await this.docker.available())) {
      throw httpError(503, 'docker_unavailable', 'Docker is not available on this host, so apps cannot be installed.')
    }
    runtime.installationStatus = 'installing'
    runtime.status = 'installing'
    runtime.lastError = null
    this.store.scheduleSave()
    this.enqueue(`install ${id}`, async () => {
      try {
        await this.#ensureDependencies(service)
        await this.#doInstallCatalog(service)
      } catch (error) {
        this.#markFailed(runtime, error)
        throw error
      }
    })
    return this.getService(id)
  }

  /** Record a failure unless the installer already settled the app (for example by rolling back). */
  #markFailed(entry, error) {
    if (!BUSY.has(entry.installationStatus)) return
    entry.installationStatus = 'error'
    entry.status = 'error'
    entry.lastError = error.message
    this.store.scheduleSave()
  }

  /**
   * Replace a container. The image is pulled while the old container still runs,
   * and if the new one cannot start the previous image is put back.
   */
  async #replaceContainer(spec, previousImage, beforeStart = async () => {}) {
    await this.docker.pull(spec.image)
    await beforeStart()
    await this.docker.remove(spec.name)
    try {
      await this.docker.runContainer(spec)
    } catch (error) {
      // A failed start leaves a dead container behind that still owns the name.
      await this.docker.remove(spec.name).catch(() => {})
      if (!previousImage || previousImage === spec.image) throw error
      await this.docker.runContainer({ ...spec, image: previousImage })
      this.logger?.warn(`${spec.name} failed to start on ${spec.image}; restored ${previousImage}.`, { error: error.message })
      throw Object.assign(new Error(`The new version did not start, so the previous one was restored. (${error.message})`), { recovered: true })
    }
  }

  async #ensureDependencies(service) {
    for (const dependencyId of service.dependsOn || []) {
      const dependency = this.catalog.getService(dependencyId)
      if (!dependency) continue
      const runtime = this.runtime(dependencyId)
      if (!runtime.installed) await this.#doInstallCatalog(dependency)
    }
  }

  async #doInstallCatalog(service, imageOverride = undefined) {
    const runtime = this.runtime(service.id)
    const image = imageOverride || this.effectiveImage(service, runtime)
    runtime.installationStatus = runtime.installed ? 'updating' : 'installing'
    runtime.status = 'installing'
    runtime.lastError = null
    this.store.scheduleSave()
    try {
      if (!(await this.docker.available())) {
        throw httpError(503, 'docker_unavailable', 'Docker is not available on this host.')
      }
      await this.docker.ensureNetwork()
      await this.preinstall(service)
      for (const key of service.generatedEnv || []) {
        // People type passwords; keys that only the app reads can be longer, and some apps insist on 32 characters.
        runtime.generatedEnv = { [key]: randomBytes(/PASSWORD$/.test(key) ? 12 : 36).toString('base64url'), ...runtime.generatedEnv }
      }
      const binds = (service.volumes || []).map((volume) => ({
        hostPath: this.hostPathFor(volume),
        target: volume.target,
        readOnly: Boolean(volume.readOnly),
      }))
      await this.#replaceContainer({
        name: service.containerName,
        image,
        command: service.command || [],
        env: this.effectiveEnv(service, runtime),
        ports: (service.ports || []).map((port) => ({ ...port })),
        binds,
        labels: { 'beacon.service': service.id },
        user: service.user || null,
        noNewPrivileges: service.noNewPrivileges,
        gpu: service.gpu,
        usb: Boolean(service.usb),
        tmpfs: service.tmpfs || [],
        restartPolicy: 'unless-stopped',
      }, runtime.installed ? runtime.installedImage : null, async () => {
        await this.#releaseUsb(service)
        await this.#writeDefaultFiles(service)
      })
      const previousImage = runtime.installed ? runtime.installedImage : null
      const first = !runtime.installed
      runtime.installed = true
      runtime.installationStatus = 'idle'
      runtime.status = 'running'
      runtime.installedImage = image
      delete runtime.resumed
      runtime.installedAt = runtime.installedAt || nowIso()
      runtime.lastError = null
      runtime.availableUpdateVersion = imageOverride ? null : runtime.availableUpdateVersion
      if (imageOverride) runtime.imageOverride = imageOverride === service.image ? null : imageOverride
      this.store.scheduleSave()
      if (previousImage && previousImage !== image) await this.docker.removeImage(previousImage)
      if (first) this.onFirstInstall?.(service)
    } catch (error) {
      // An installed app keeps its real container state; only a first install is an error.
      runtime.installationStatus = runtime.installed ? 'idle' : 'error'
      runtime.status = error.recovered ? 'running' : runtime.installed ? 'unknown' : 'error'
      runtime.lastError = error.message
      this.store.scheduleSave()
      throw error
    }
  }

  #assertVersion(version) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(String(version))) {
      throw httpError(400, 'invalid_version', 'The version tag contains unsupported characters.')
    }
  }

  async updateService(id, { version = null } = {}) {
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Shortcuts cannot be updated.')
    if (target.kind === 'custom') {
      if (BUSY.has(target.app.installationStatus)) throw httpError(409, 'service_busy', 'That app is busy.')
      if (version) this.#assertVersion(version)
      const app = target.app
      let image = app.image
      if (version) image = replaceImageTag(app.image, version)
      else if (app.availableUpdateVersion) image = replaceImageTag(app.image, app.availableUpdateVersion)
      else {
        const result = await this.checkUpdate(id)
        if (!result.latest) throw httpError(409, 'no_update_available', 'That app is already on the newest supported version.')
        image = replaceImageTag(app.image, result.latest)
      }
      app.image = image
      app.installationStatus = 'updating'
      app.status = 'installing'
      app.lastError = null
      app.availableUpdateVersion = null
      this.store.scheduleSave()
      this.enqueue(`update custom ${id}`, () => this.#doInstallCustom(id))
      return this.getService(id)
    }

    const { service, runtime } = target
    if (!runtime.installed) throw httpError(409, 'not_installed', 'Install the app before updating it.')
    if (BUSY.has(runtime.installationStatus)) throw httpError(409, 'service_busy', 'Another operation is already in progress.')
    const currentImage = this.effectiveImage(service, runtime)
    let nextImage = null
    if (version) {
      this.#assertVersion(version)
      nextImage = replaceImageTag(currentImage, version)
    } else if (runtime.availableUpdateVersion) {
      nextImage = replaceImageTag(currentImage, runtime.availableUpdateVersion)
    } else {
      let check = null
      try {
        check = await this.checkUpdate(id)
      } catch {
        // Fall through to a catalog drift check.
      }
      if (check?.latest) nextImage = replaceImageTag(currentImage, check.latest)
      else if (runtime.installedImage && runtime.installedImage !== currentImage) nextImage = currentImage
      else throw httpError(409, 'no_update_available', 'No newer version is available for this host architecture.')
    }
    runtime.installationStatus = 'updating'
    runtime.status = 'installing'
    runtime.lastError = null
    this.store.scheduleSave()
    this.enqueue(`update ${id}`, async () => {
      try {
        await this.#ensureDependencies(service)
        await this.#doInstallCatalog(service, nextImage)
      } catch (error) {
        this.#markFailed(runtime, error)
        throw error
      }
    })
    return this.getService(id)
  }

  /** Without Docker the container would keep running although Beacon shows the app as removed. */
  async #requireDocker() {
    if (!(await this.docker.available())) throw httpError(503, 'docker_unavailable', 'Docker did not answer, so nothing was removed. Try again in a moment.')
  }

  async uninstallService(id, { purge = false } = {}) {
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Remove shortcuts from the tile editor instead.')
    if (BUSY.has(target.runtime?.installationStatus || target.app.installationStatus)) {
      throw httpError(409, 'service_busy', 'Another operation is already in progress.')
    }
    if (target.kind === 'custom') {
      const app = target.app
      app.installationStatus = 'uninstalling'
      app.status = 'uninstalling'
      app.lastError = null
      this.store.scheduleSave()
      this.enqueue(`uninstall custom ${id}`, async () => {
        try {
          await this.#requireDocker()
          await this.docker.remove(app.containerName)
          await this.docker.removeImage(app.installedImage || app.image)
          const list = this.customApps()
          const index = list.findIndex((entry) => entry.id === id)
          if (index >= 0) list.splice(index, 1)
          if (purge) {
            const dir = resolveInside(path.join(this.config.storageDir, 'custom'), id)
            await fs.rm(dir, { recursive: true, force: true })
          }
          this.store.scheduleSave()
        } catch (error) {
          app.installationStatus = 'error'
          app.status = 'error'
          app.lastError = error.message
          this.store.scheduleSave()
          throw error
        }
      })
      return { id, removing: true }
    }

    const { service, runtime } = target
    if (!runtime.installed) throw httpError(409, 'not_installed', 'That app is not installed.')
    runtime.installationStatus = 'uninstalling'
    runtime.status = 'uninstalling'
    runtime.lastError = null
    this.store.scheduleSave()
    this.enqueue(`uninstall ${id}`, async () => {
      try {
        await this.#requireDocker()
        await this.docker.remove(service.containerName)
        await this.docker.removeImage(runtime.installedImage || this.effectiveImage(service, runtime))
        if (purge) {
          for (const volume of service.volumes || []) {
            if (!volume.purge) continue
            const hostPath = this.hostPathFor(volume)
            if (volume.file) await fs.rm(hostPath, { force: true })
            else await fs.rm(hostPath, { recursive: true, force: true })
          }
          // The app forgot its accounts, so the next install starts with a new password.
          delete runtime.generatedEnv
        }
        runtime.installed = false
        runtime.installedAt = null
        runtime.installedImage = null
        runtime.imageOverride = null
        runtime.availableUpdateVersion = null
        runtime.installationStatus = 'idle'
        runtime.status = 'not_installed'
        runtime.lastError = null
        this.store.scheduleSave()
      } catch (error) {
        runtime.installationStatus = 'error'
        runtime.status = 'error'
        runtime.lastError = error.message
        this.store.scheduleSave()
        throw error
      }
    })
    return { id, removing: true }
  }

  // ── Start / stop / restart ─────────────────────────────────────────────────

  async controlService(id, action) {
    if (!['start', 'stop', 'restart'].includes(action)) {
      throw httpError(400, 'invalid_action', 'Action must be start, stop or restart.')
    }
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Shortcuts do not have a container.')
    if (!target.installed) throw httpError(409, 'not_installed', 'Install the app before controlling it.')
    if (BUSY.has(target.runtime?.installationStatus || target.app.installationStatus)) {
      throw httpError(409, 'service_busy', 'Wait for the current operation to finish.')
    }
    if (!(await this.docker.available())) {
      throw httpError(503, 'docker_unavailable', 'Docker is not available on this host.')
    }
    const name = target.containerName
    try {
      if (action === 'stop') {
        await this.docker.stop(name)
      } else {
        // Starting an app also starts its dependencies so it can reach them.
        if (target.kind === 'catalog') {
          for (const dependencyId of target.service.dependsOn || []) {
            const dependency = this.catalog.getService(dependencyId)
            const runtime = dependency ? this.runtime(dependencyId) : null
            if (dependency && runtime?.installed) {
              try {
                // Starting a running container is a no-op.
                await this.docker.start(dependency.containerName)
              } catch (error) {
                this.logger?.debug(`Could not start dependency ${dependencyId}.`, { error: error.message })
              }
            }
          }
        }
        if (target.kind === 'catalog') {
          await this.#releaseUsb(target.service)
          await this.#writeDefaultFiles(target.service)
        }
        await this.docker[action](name)
      }
      if (target.kind === 'catalog') target.runtime.status = action === 'stop' ? 'stopped' : 'running'
      else target.app.status = action === 'stop' ? 'stopped' : 'running'
      this.store.scheduleSave()
      return this.getService(id)
    } catch (error) {
      if (/no such container/i.test(error.message)) {
        throw httpError(409, 'container_missing', 'The app container no longer exists. Reinstall the app to recreate it.')
      }
      throw error
    }
  }

  // ── Custom apps ────────────────────────────────────────────────────────────

  #tagOf(image) {
    try {
      const value = String(image).split('@')[0]
      const lastSlash = value.lastIndexOf('/')
      const lastColon = value.lastIndexOf(':')
      return lastColon > lastSlash ? value.slice(lastColon + 1) : 'latest'
    } catch {
      return 'latest'
    }
  }

  validateCustomApp(payload, existing = null) {
    if (!payload || typeof payload !== 'object') throw httpError(400, 'invalid_body', 'A JSON body is required.')
    const friendlyName = String(payload.friendlyName ?? '').trim()
    if (friendlyName.length < 2 || friendlyName.length > 60) {
      throw httpError(400, 'invalid_name', 'App name must be between 2 and 60 characters.')
    }
    const image = String(payload.image ?? '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9._-]{1,128})?(?:@sha256:[a-f0-9]{64})?$/.test(image) || image.length > 300) {
      throw httpError(400, 'invalid_image', 'Enter a valid container image such as ghcr.io/owner/app:1.0.0')
    }
    const description = String(payload.description ?? '').trim().slice(0, 300)
    const icon = ICONS.has(payload.icon) ? payload.icon : 'box'
    const ports = normalizePorts(payload.ports, { allowEmpty: true })
    const env = parseEnvInput(payload.env)
    const volumes = normalizeVolumes(payload.volumes)
    let command = []
    command = splitCommand(payload.command ?? '')
    if (ports.some((port) => port.host === this.config.port)) {
      throw httpError(400, 'invalid_ports', `Port ${this.config.port} is used by Beacon itself. Choose another host port.`)
    }
    if (command.length > 24 || command.some((part) => part.length > 512 || part.includes('\0'))) {
      throw httpError(400, 'invalid_command', 'The container command has too many or overly long arguments.')
    }
    let customUrl = null
    if (payload.customUrl) {
      customUrl = assertHttpUrl(String(payload.customUrl), { allowPrivate: true, label: 'Custom URL' }).toString()
    }
    let uiLocation = null
    if (payload.uiLocation) {
      const raw = String(payload.uiLocation).trim()
      if (!/^https?:[0-9]{4,5}$/.test(raw) && raw !== '/chat') {
        throw httpError(400, 'invalid_ui_location', 'UI location must be a port, https:PORT, or a Beacon path.')
      }
      uiLocation = raw
    } else if (ports.length) {
      uiLocation = String(ports[0].host)
    }
    const autoUpdateEnabled = Boolean(payload.autoUpdateEnabled)
    const dataFolder = payload.dataFolder ? String(payload.dataFolder) : null
    if (dataFolder !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(dataFolder)) {
      throw httpError(400, 'invalid_volumes', 'Data folder must be a simple name.')
    }
    return {
      friendlyName,
      image,
      description,
      icon,
      ports,
      env,
      volumes,
      command,
      customUrl,
      uiLocation,
      autoUpdateEnabled,
      dataFolder,
      existingId: existing?.id || null,
    }
  }

  async createCustomApp(payload) {
    const data = this.validateCustomApp(payload)
    if (await this.docker.available()) {
      const preflight = await this.preflight(data, { ports: data.ports, architectures: ['all'] })
      if (preflight.portConflicts.length) {
        const conflict = preflight.portConflicts[0]
        throw httpError(409, 'port_in_use', `Port ${conflict.port} is already used by ${conflict.usedBy}. Choose another host port.`)
      }
    } else {
      throw httpError(503, 'docker_unavailable', 'Docker is not available on this host, so custom apps cannot be started.')
    }
    const suffix = uid().slice(-6)
    const id = `custom-${slugify(data.friendlyName) || 'app'}-${suffix}`
    const containerName = `beacon_custom_${slugify(data.friendlyName).replaceAll('-', '_').slice(0, 24) || 'app'}_${suffix}`
    const app = {
      id,
      containerName,
      friendlyName: data.friendlyName,
      description: data.description,
      icon: data.icon,
      image: data.image,
      ports: data.ports,
      env: data.env,
      volumes: data.volumes.map((volume) => ({ ...volume, source: volume.source, displaySource: volume.source })),
      command: data.command,
      uiLocation: data.uiLocation,
      customUrl: data.customUrl,
      autoUpdateEnabled: data.autoUpdateEnabled,
      dataFolder: data.dataFolder,
      installed: false,
      installationStatus: 'installing',
      status: 'installing',
      availableUpdateVersion: null,
      lastError: null,
      installedImage: null,
      installedAt: null,
      createdAt: nowIso(),
    }
    this.customApps().push(app)
    this.store.scheduleSave()
    this.enqueue(`create custom ${id}`, () => this.#doInstallCustom(id))
    return this.publicCustomApp(app)
  }

  async updateCustomApp(id, payload) {
    const app = this.customApps().find((entry) => entry.id === id)
    if (!app) throw httpError(404, 'service_not_found', 'That custom app does not exist.')
    if (BUSY.has(app.installationStatus)) throw httpError(409, 'service_busy', 'Wait for the current operation to finish.')
    const data = this.validateCustomApp({ ...payload, customUrl: payload.customUrl ?? app.customUrl }, app)
    if (await this.docker.available()) {
      const preflight = await this.preflight(data, {
        ports: data.ports,
        architectures: ['all'],
        excludeServiceId: id,
      })
      if (preflight.portConflicts.length) {
        const conflict = preflight.portConflicts[0]
        throw httpError(409, 'port_in_use', `Port ${conflict.port} is already used by ${conflict.usedBy}. Choose another host port.`)
      }
    }
    app.friendlyName = data.friendlyName
    app.description = data.description
    app.icon = data.icon
    app.image = data.image
    app.ports = data.ports
    app.env = data.env
    app.volumes = data.volumes
    app.command = data.command
    app.customUrl = data.customUrl
    app.uiLocation = data.uiLocation
    app.autoUpdateEnabled = data.autoUpdateEnabled
    app.dataFolder = data.dataFolder
    if (app.image !== app.installedImage) app.availableUpdateVersion = null
    app.installationStatus = 'updating'
    app.status = 'installing'
    app.lastError = null
    this.store.scheduleSave()
    this.enqueue(`update custom ${id}`, () => this.#doInstallCustom(id))
    return this.publicCustomApp(app)
  }

  async #doInstallCustom(id) {
    const app = this.customApps().find((entry) => entry.id === id)
    if (!app) return
    app.installationStatus = app.installed ? 'updating' : 'installing'
    app.status = 'installing'
    app.lastError = null
    this.store.scheduleSave()
    try {
      if (!(await this.docker.available())) throw httpError(503, 'docker_unavailable', 'Docker is not available on this host.')
      await this.docker.ensureNetwork()
      const binds = []
      for (const volume of app.volumes || []) {
        const hostPath = resolveInside(path.join(this.config.storageDir, 'custom', app.id), volume.source)
        await fs.mkdir(hostPath, { recursive: true })
        binds.push({ hostPath, target: volume.target, readOnly: Boolean(volume.readOnly) })
      }
      await this.#replaceContainer({
        name: app.containerName,
        image: app.image,
        command: app.command || [],
        env: { ...(app.env || {}) },
        ports: (app.ports || []).map((port) => ({ ...port })),
        binds,
        labels: { 'beacon.service': app.id, 'beacon.custom': 'true' },
        restartPolicy: 'unless-stopped',
      }, app.installed ? app.installedImage : null)
      app.installed = true
      app.installedImage = app.image
      app.installedAt = app.installedAt || nowIso()
      app.installationStatus = 'idle'
      app.status = 'running'
      app.lastError = null
      this.store.scheduleSave()
    } catch (error) {
      if (error.recovered) app.image = app.installedImage
      app.installationStatus = app.installed ? 'idle' : 'error'
      app.status = error.recovered ? 'running' : app.installed ? 'unknown' : 'error'
      app.lastError = error.message
      this.store.scheduleSave()
      throw error
    }
  }

  async removeCustomAppFailed(id) {
    const app = this.customApps().find((entry) => entry.id === id)
    if (!app) return
    if (app.installed || BUSY.has(app.installationStatus)) {
      throw httpError(409, 'service_busy', 'Use the regular remove action for installed apps.')
    }
    this.customApps().splice(this.customApps().indexOf(app), 1)
    this.store.scheduleSave()
  }

  // ── Link tiles ─────────────────────────────────────────────────────────────

  validateTile(payload) {
    const friendlyName = String(payload?.friendlyName ?? '').trim()
    if (friendlyName.length < 2 || friendlyName.length > 60) {
      throw httpError(400, 'invalid_name', 'Shortcut name must be between 2 and 60 characters.')
    }
    let url
    try {
      url = assertHttpUrl(String(payload?.url ?? ''), { allowPrivate: true, label: 'Shortcut URL' }).toString()
    } catch (error) {
      throw error
    }
    const color = HEX_COLOR.test(String(payload?.color || '')) ? payload.color : '#f0a63a'
    const icon = ICONS.has(payload?.icon) ? payload.icon : 'link'
    const description = String(payload?.description ?? '').trim().slice(0, 200)
    return { friendlyName, url, color, icon, description }
  }

  async createLinkTile(payload) {
    const data = this.validateTile(payload)
    const tile = { id: uid('link'), ...data, createdAt: nowIso() }
    this.linkTiles().push(tile)
    this.store.scheduleSave()
    return this.publicLinkTile(tile)
  }

  async updateLinkTile(id, payload) {
    const tile = this.linkTiles().find((entry) => entry.id === id)
    if (!tile) throw httpError(404, 'service_not_found', 'That shortcut does not exist.')
    Object.assign(tile, this.validateTile({ ...tile, ...payload }))
    this.store.scheduleSave()
    return this.publicLinkTile(tile)
  }

  async deleteLinkTile(id) {
    const tiles = this.linkTiles()
    const index = tiles.findIndex((entry) => entry.id === id)
    if (index < 0) throw httpError(404, 'service_not_found', 'That shortcut does not exist.')
    tiles.splice(index, 1)
    this.store.scheduleSave()
    return { removed: true, id }
  }

  // ── Settings on apps ───────────────────────────────────────────────────────

  async setCustomUrl(id, value) {
    const target = await this.getTarget(id)
    let customUrl = null
    if (value !== null && value !== undefined && String(value).trim() !== '') {
      customUrl = assertHttpUrl(String(value).trim(), { allowPrivate: true, label: 'Custom URL' }).toString()
    }
    if (target.kind === 'catalog') target.runtime.customUrl = customUrl
    else target.app.customUrl = customUrl
    this.store.scheduleSave()
    return this.getService(id)
  }

  async setAutoUpdate(id, enabled) {
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Shortcuts do not have updates.')
    if (target.kind === 'catalog') target.runtime.autoUpdateEnabled = Boolean(enabled)
    else target.app.autoUpdateEnabled = Boolean(enabled)
    this.store.scheduleSave()
    return this.getService(id)
  }

  /** Set or clear environment overrides for a catalog app and recreate its container. */
  async setEnvOverride(id, envInput) {
    const service = this.catalog.getService(id)
    if (!service) throw httpError(404, 'service_not_found', 'Only catalog apps can be edited here.')
    const runtime = this.runtime(id)
    if (BUSY.has(runtime.installationStatus)) throw httpError(409, 'service_busy', 'Another operation is already in progress.')
    const env = parseEnvInput(envInput || {})
    runtime.envOverride = env
    this.store.scheduleSave()
    if (runtime.installed) {
      runtime.installationStatus = 'updating'
      runtime.status = 'installing'
      this.store.scheduleSave()
      this.enqueue(`reconfigure ${id}`, async () => {
        try {
          await this.#doInstallCatalog(service)
        } catch (error) {
          this.#markFailed(runtime, error)
          throw error
        }
      })
    }
    return this.getService(id)
  }

  // ── Logs, stats and updates ────────────────────────────────────────────────

  async getLogs(id, tail = 200) {
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Shortcuts do not have logs.')
    const count = Math.min(Math.max(Number.parseInt(tail, 10) || 200, 1), 2000)
    return { id, containerName: target.containerName, logs: await this.docker.logs(target.containerName, count) }
  }

  async getStats(id) {
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Shortcuts do not have statistics.')
    return { id, containerName: target.containerName, stats: await this.docker.stats(target.containerName) }
  }

  async checkUpdate(id) {
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Shortcuts do not have updates.')
    const hostArch = await this.hostArch()
    const result = await this.registry.getAvailableUpdates(target.image, hostArch)
    if (target.kind === 'catalog') {
      target.runtime.availableUpdateVersion = result.latest || null
      target.runtime.availableUpdateCheckedAt = nowIso()
      target.runtime.updateCheckError = null
    } else {
      const app = target.app
      app.availableUpdateVersion = result.latest || null
      app.updateCheckedAt = nowIso()
    }
    this.store.scheduleSave()
    return { id, ...result }
  }

  async checkAllUpdates() {
    const hostArch = await this.hostArch()
    const results = []
    await this.syncStatuses()
    for (const service of this.catalog.services) {
      const runtime = this.runtime(service.id)
      if (!runtime.installed || service.autoUpdateEligible === false) continue
      if (service.hidden && !runtime.installed) continue
      try {
        const result = await this.checkUpdate(service.id)
        results.push({ id: service.id, ok: true, image: targetImage(service, runtime), ...result })
      } catch (error) {
        runtime.updateCheckError = error.message
        runtime.availableUpdateCheckedAt = nowIso()
        results.push({ id: service.id, ok: false, image: targetImage(service, runtime), error: error.message })
      }
    }
    for (const app of this.customApps()) {
      if (!app.installed) continue
      if (!parseSemver(this.#tagOf(app.image))) continue
      try {
        const result = await this.checkUpdate(app.id)
        results.push({ id: app.id, ok: true, image: app.image, ...result })
      } catch (error) {
        results.push({ id: app.id, ok: false, image: app.image, error: error.message })
      }
    }
    this.store.scheduleSave()
    return results
    function targetImage(service, runtime) {
      return runtime.imageOverride || service.image
    }
  }

  async getAvailableVersions(id) {
    const target = await this.getTarget(id)
    if (target.kind === 'tile') throw httpError(409, 'service_not_container', 'Shortcuts do not have versions.')
    const hostArch = await this.hostArch()
    const result = await this.registry.getAvailableUpdates(target.image, hostArch)
    return { id, ...result }
  }
}
