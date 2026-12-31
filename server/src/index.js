import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { createLogger } from './logger.js'
import { JsonStore } from './store.js'
import { loadCatalog } from './catalog.js'
import { DockerClient } from './docker.js'
import { RegistryService } from './registry.js'
import { JobService } from './jobs.js'
import { ServiceManager } from './services.js'
import { ZimService } from './zim.js'
import { MapsService } from './maps.js'
import { OllamaService } from './ollama.js'
import { RagService } from './rag.js'
import { ChatService } from './chat.js'
import { ContentService } from './content.js'
import { LibrarySearch } from './librarysearch.js'
import { HealthService } from './health.js'
import { RadioService } from './radio.js'
import { HouseholdService } from './household.js'
import { BenchmarkService } from './benchmark.js'
import { SystemService } from './system.js'
import { createRouter } from './routes.js'
import { createServer } from './http.js'
import { AuthService, authDefaults } from './auth.js'

function stateDefaults() {
  return {
    setup: { completed: false, profile: null, deviceName: null, completedAt: null },
    settings: {
      theme: 'dark',
      deviceName: null,
      publicPortal: true,
      aiRemoteUrl: '',
      aiModel: 'llama3.2:1b',
      hostArch: null,
      autoUpdate: {
        enabled: false,
        windowStart: '03:00',
        windowEnd: '05:00',
        includeApps: true,
        lastRunAt: null,
        lastCheckAt: null,
      },
      coreUpdate: {
        latestVersion: null,
        latestNotes: null,
        checkedAt: null,
        requestedAt: null,
        error: null,
      },
      benchmark: { last: null, history: [] },
      customApps: [],
      linkTiles: [],
    },
    services: {},
  }
}

function libraryDefaults() {
  return {
    zims: {},
    collections: [],
    maps: { world: null, regions: {}, markers: [] },
    radio: { location: null, log: [] },
    household: { people: 1, plan: {}, checked: [], items: [] },
  }
}

function aiDefaults() {
  return {
    documents: [],
    chats: [],
    models: { pulled: [] },
  }
}

function jobsDefaults() {
  return { jobs: [] }
}

function resolveConfig(env, overrides = {}) {
  const base = loadConfig(env)
  const config = { ...base, ...overrides }
  const derive = (key, ...segments) => {
    if (overrides[key] !== undefined) return
    const baseDefault = path.join(base.homeDir, ...segments)
    if (!base[key] || base[key] === baseDefault) config[key] = path.join(config.homeDir, ...segments)
  }
  derive('dataDir', 'data')
  derive('storageDir', 'storage')
  if (overrides.updateRequestPath === undefined) config.updateRequestPath = path.join(config.homeDir, 'update.requested')
  if (overrides.updateStatusPath === undefined) config.updateStatusPath = path.join(config.homeDir, 'updates', 'status.json')
  if (overrides.updateLogPath === undefined) config.updateLogPath = path.join(config.homeDir, 'updates', 'update.log')
  return config
}

/**
 * Assemble the whole backend without opening a network port. Tests and the
 * launcher share this function so the wiring is exercised by the test suite.
 */
export async function createApp(overrides = {}) {
  const config = resolveConfig(overrides.env || process.env, overrides.config || {})
  const logger = overrides.logger || createLogger({ debug: config.debug })
  const catalog = overrides.catalog || loadCatalog(config.catalogDir)
  const fetchImpl = overrides.fetchImpl || fetch

  const stateStore = new JsonStore({ name: 'state', file: path.join(config.dataDir, 'state.json'), defaults: stateDefaults(), logger })
  const libraryStore = new JsonStore({ name: 'library', file: path.join(config.dataDir, 'library.json'), defaults: libraryDefaults(), logger })
  const aiStore = new JsonStore({ name: 'ai', file: path.join(config.dataDir, 'ai.json'), defaults: aiDefaults(), logger })
  const jobsStore = new JsonStore({ name: 'jobs', file: path.join(config.dataDir, 'jobs.json'), defaults: jobsDefaults(), logger })
  const authStore = new JsonStore({ name: 'auth', file: path.join(config.dataDir, 'auth.json'), defaults: authDefaults(), logger })
  const stores = [stateStore, libraryStore, aiStore, jobsStore, authStore]
  await Promise.all(stores.map((store) => store.init()))
  const auth = new AuthService({ store: authStore, logger, setupCode: config.setupCode })

  const docker = overrides.docker || new DockerClient({
    mode: config.dockerMode,
    network: config.dockerNetwork,
    logger,
    runFile: overrides.runFile,
  })
  const registry = overrides.registry || new RegistryService({ fetchImpl, logger })
  const jobs = new JobService({ store: jobsStore, logger, concurrency: config.jobsConcurrency })
  const services = new ServiceManager({
    config,
    store: stateStore,
    catalog,
    docker,
    logger,
    registry,
    execCommand: overrides.execCommand || null,
    arch: overrides.arch || null,
  })

  let system = null
  const profileGetter = () => (system ? system.effectiveProfile() : 'generic')

  const zim = new ZimService({ config, store: libraryStore, stateStore, catalog, jobs, logger, fetchImpl, assertUrl: overrides.assertUrl })
  const maps = new MapsService({
    config,
    store: libraryStore,
    catalog,
    jobs,
    logger,
    exec: overrides.mapsExec,
    fetchImpl,
    profile: profileGetter,
  })
  const ollama = new OllamaService({
    config,
    store: aiStore,
    stateStore,
    catalog,
    jobs,
    logger,
    fetchImpl,
    profile: profileGetter,
  })
  const rag = new RagService({ config, store: aiStore, jobs, ollama, logger, fetchImpl })
  const content = new ContentService({ zim, store: libraryStore, stateStore, jobs, logger, fetchImpl })
  const librarySearch = new LibrarySearch({ config, zim, services, logger, fetchImpl })
  const health = new HealthService({ config, store: libraryStore, catalog, jobs, logger, fetchImpl })
  const radio = new RadioService({ store: libraryStore, catalog, services, docker, usbDir: overrides.usbDir })
  const household = new HouseholdService({ store: libraryStore, catalog })
  const chat = new ChatService({ config, store: aiStore, stateStore, rag, ollama, zim, catalog, librarySearch, logger })
  const benchmark = new BenchmarkService({ config, store: stateStore, ollama, defaultModel: () => chat.defaultModel(), logger, ...(overrides.benchmark || {}) })

  const flush = async () => {
    await Promise.all(stores.map((store) => store.flush()))
  }

  const app = {
    config,
    logger,
    catalog,
    docker,
    registry,
    jobs,
    services,
    zim,
    maps,
    ollama,
    rag,
    chat,
    content,
    librarySearch,
    health,
    radio,
    household,
    benchmark,
    stateStore,
    libraryStore,
    aiStore,
    jobsStore,
    authStore,
    auth,
    activeUploads: 0,
    system: null,
    requestRestart: null,
    server: null,
    url: null,
  }

  system = new SystemService({
    config,
    stateStore,
    libraryStore,
    aiStore,
    jobsStore,
    jobs,
    services,
    zim,
    content,
    maps,
    ollama,
    catalog,
    logger,
    exec: overrides.systemExec,
    fetchImpl,
    arch: overrides.arch || process.arch,
    hostArch: overrides.hostArch || null,
    flush,
    stores,
    onRestoreApplied: overrides.onRestoreApplied || null,
    onRestoreComplete: (result) => {
      overrides.onRestoreComplete?.(result)
      app.requestRestart?.()
    },
  })
  app.system = system

  // Register job handlers before recovering the queue.
  zim.init()
  maps.init()
  ollama.init()
  rag.init()
  health.init()
  system.init()
  services.onFirstInstall = (service) => {
    if (service.starterModel && !docker.simulated) ollama.pullStarter(service.starterModel)
  }
  services.recoverInterrupted()
  await zim.cleanupPartials().catch((error) => logger.warn('Could not clean up partial downloads.', { error: error.message }))
  await content.cleanupUploads().catch(() => {})
  if (overrides.paused) jobs.pause()
  jobs.init()
  if (!overrides.paused) await services.resumeInterrupted()

  await zim.syncLibraryXml().catch((error) => logger.warn('Initial library scan failed.', { error: error.message }))
  await services.syncStatuses().catch((error) => logger.warn('Initial container status sync failed.', { error: error.message }))

  await system.finishRestore().catch((error) => logger.warn('Could not finish the restore.', { error: error.message }))

  app.shutdown = async () => {
    jobs.pause()
    await Promise.race([
      services.whenIdle().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ])
    await flush().catch((error) => logger.warn('Could not flush state during shutdown.', { error: error.message }))
  }

  return app
}

/** Create the app and listen. Resolves once the socket is bound. */
export async function startServer({ overrides = {}, port = null, host = null } = {}) {
  const app = await createApp(overrides)
  const router = createRouter(app)
  const server = createServer({ router, app })
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    server.once('error', onError)
    server.listen(port ?? app.config.port, host ?? app.config.host, () => {
      server.off('error', onError)
      resolve()
    })
  })
  const address = server.address()
  app.server = server
  app.port = address.port
  app.url = `http://127.0.0.1:${address.port}`
  app.close = async () => {
    // Open chat streams never end on their own. Give requests a moment, then cut
    // them so state is always flushed inside Docker's 10-second stop window.
    const force = setTimeout(() => server.closeAllConnections?.(), 1500)
    await new Promise((resolve) => {
      server.close(() => resolve())
      server.closeIdleConnections?.()
    })
    clearTimeout(force)
    await app.shutdown()
  }
  return app
}

async function main() {
  const app = await startServer()
  let stopping = false
  let timer = null
  const shutdown = async (reason, code = 0) => {
    if (stopping) return
    stopping = true
    app.logger.info('Stopping Beacon.', { reason })
    if (timer) clearInterval(timer)
    try {
      await app.close()
    } catch (error) {
      app.logger.warn('Error while shutting down.', { error: error.message })
    }
    process.exit(code)
  }

  app.requestRestart = () => {
    setTimeout(() => {
      shutdown('restore applied')
    }, 800)
  }

  const dockerAvailable = await app.system.dockerAvailable().catch(() => false)
  const profile = app.system.effectiveProfile()
  app.logger.info(`${app.config.productName} ${app.config.version} — ${app.config.tagline}`)
  app.logger.info(`Listening on http://${app.config.host}:${app.port}`, {
    home: app.config.homeDir,
    profile,
    docker: app.docker.simulated ? 'simulation' : dockerAvailable ? 'available' : 'unavailable',
    runtime: app.config.runtime,
  })
  if (!dockerAvailable && !app.docker.simulated) {
    app.logger.warn('Docker is not reachable. Apps cannot be installed until the Docker socket is available.')
  }
  if (!app.auth.configured()) {
    // Printed, not logged: the in-app log viewer keeps logged entries.
    if (app.auth.setupCodeGenerated) console.log(`\n  First-time setup code: ${app.auth.setupCode}\n`)
    app.logger.info('No administrator password is set. Open Beacon in a browser and enter the setup code to create it.')
  }
  if (app.docker.simulated) {
    app.logger.info('Simulation mode is active: app lifecycle actions are simulated and no containers are started.')
  }

  if (app.config.schedulerEnabled) {
    timer = setInterval(() => {
      app.system.schedulerTick().catch((error) => app.logger.warn('Scheduled update check failed.', { error: error.message }))
    }, 10 * 60_000)
    timer.unref?.()
    const kickoff = setTimeout(() => {
      app.system.schedulerTick().catch(() => {})
    }, 45_000)
    kickoff.unref?.()
  }

  process.on('SIGINT', () => {
    shutdown('SIGINT')
  })
  process.on('SIGTERM', () => {
    shutdown('SIGTERM')
  })
  process.on('uncaughtException', (error) => {
    app.logger.error('Unexpected failure; restarting.', { error: error?.stack || String(error) })
    shutdown('uncaught exception', 1)
  })
  process.on('unhandledRejection', (reason) => {
    app.logger.error('Unhandled promise rejection.', { error: reason instanceof Error ? reason.message : String(reason) })
  })
}

function isEntryPoint() {
  if (!process.argv[1]) return false
  try {
    const entry = fs.realpathSync(path.resolve(process.argv[1]))
    const self = fs.realpathSync(fileURLToPath(import.meta.url))
    return entry.toLowerCase() === self.toLowerCase()
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isEntryPoint()) {
  main().catch((error) => {
    console.error(`Beacon failed to start: ${error?.message || error}`)
    process.exit(1)
  })
}
