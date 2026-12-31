import { promises as fs } from 'node:fs'
import { Router, respond, startSse, serveFileRange, sendError } from './http.js'
import { httpError } from './util.js'
import { buildMapStyle } from './maps.js'
import { zimSeries } from './zim.js'
import { listDocs, getDoc } from './docs.js'
import { buildOpenApi } from './openapi.js'

function requestOrigin(req, config) {
  const host = String(req.headers.host || '').replace(/[^A-Za-z0-9.:_\-[\]]/g, '') || 'localhost'
  const forwarded = config.trustProxy ? String(req.headers['x-forwarded-proto'] || '') : ''
  const secure = Boolean(req.socket.encrypted) || forwarded === 'https'
  return `${secure ? 'https' : 'http'}://${host}`
}

function uploadFile(body) {
  const file = Array.isArray(body?.files) ? body.files[0] : null
  if (!file) throw httpError(400, 'file_required', 'Choose a file to upload.')
  return file
}

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

export function createRouter(app) {
  const router = new Router()

  // ── Health and bootstrap ───────────────────────────────────────────────────

  router.get('/api/health', async () => {
    const dockerAvailable = await app.system.dockerAvailable().catch(() => false)
    return {
      status: 'ok',
      product: app.config.productName,
      version: app.config.version,
      uptimeSec: Math.floor(process.uptime()),
      docker: { available: dockerAvailable, simulated: Boolean(app.docker.simulated) },
    }
  }, { access: 'public' })

  // ── Sign-in ────────────────────────────────────────────────────────────────

  router.get('/api/auth/status', async (ctx) => app.auth.status(ctx.token), { access: 'public' })
  router.post('/api/auth/setup', async (ctx) => respond(201, await app.auth.setup(ctx.body, ctx.client)), { access: 'public' })
  router.post('/api/auth/login', async (ctx) => app.auth.login(ctx.body, ctx.client), { access: 'public' })
  router.post('/api/auth/logout', async (ctx) => app.auth.logout(ctx.token))
  router.post('/api/auth/password', async (ctx) => app.auth.changePassword(ctx.body, ctx.client))

  // Visitors only learn which running apps they can open; nothing else is exposed.
  router.get('/api/portal', async () => {
    const settings = app.stateStore.data.settings
    if (settings.publicPortal === false) return { enabled: false, deviceName: '', apps: [] }
    const { services } = await app.services.listServices()
    return {
      enabled: true,
      deviceName: settings.deviceName || '',
      apps: services
        .filter((service) => service.isLinkTile || (service.installed && service.status === 'running'))
        .filter((service) => service.customUrl || (service.uiLocation && !service.uiLocation.startsWith('/')))
        .map(({ id, friendlyName, description, icon, category, uiLocation, customUrl, isLinkTile }) => ({
          id, friendlyName, description, icon, category, uiLocation, customUrl, isLinkTile,
        })),
    }
  }, { access: 'public' })

  router.get('/api/bootstrap', async () => {
    const list = await app.services.listServices({ includeHidden: true })
    const setup = app.stateStore.data.setup || {}
    const settings = app.stateStore.data.settings || {}
    const active = app.jobs.jobs.filter((job) => ['queued', 'running'].includes(job.status))
    return {
      product: { name: app.config.productName, tagline: app.config.tagline, version: app.config.version },
      setup: {
        completed: Boolean(setup.completed),
        profile: app.system.effectiveProfile(),
        deviceName: setup.deviceName || settings.deviceName || '',
      },
      docker: {
        available: await app.system.dockerAvailable().catch(() => false),
        simulated: Boolean(app.docker.simulated),
      },
      runtime: app.config.runtime,
      hostArch: list.hostArch,
      theme: settings.theme === 'light' ? 'light' : 'dark',
      aiModel: settings.aiModel || 'llama3.2:1b',
      jobs: {
        active: active.length,
        running: active.filter((job) => job.status === 'running').length,
        queued: active.filter((job) => job.status === 'queued').length,
      },
      counts: {
        appsInstalled: list.summary.installed,
        appsRunning: list.summary.running,
        updatesAvailable: list.summary.updatesAvailable,
        zims: Object.keys(app.libraryStore.data.zims || {}).length,
        documents: (app.aiStore.data.documents || []).length,
        maps: (await app.maps.listFiles()).length,
        chats: (app.aiStore.data.chats || []).length,
      },
    }
  })

  router.get('/api/dashboard', async () => {
    const list = await app.services.listServices()
    const info = await app.system.info()
    const jobs = app.jobs.list().slice(0, 6).map((job) => app.jobs.publicJob(job))
    const library = await app.zim.list()
    const maps = await app.maps.status()
    return {
      services: list.services,
      summary: list.summary,
      hostArch: list.hostArch,
      info,
      jobs,
      library: {
        zims: library.items.length,
        downloads: library.downloads.length,
        kiwixInstalled: library.kiwixInstalled,
        world: maps.world.installed,
        mapRegions: maps.installedRegions,
        markers: maps.markers.length,
        documents: (app.aiStore.data.documents || []).length,
        chats: (app.aiStore.data.chats || []).length,
      },
    }
  })

  // ── Setup ──────────────────────────────────────────────────────────────────

  router.get('/api/setup', async () => app.system.setupOptions())
  router.post('/api/setup', async (ctx) => app.system.completeSetup(ctx.body))

  // ── Settings ───────────────────────────────────────────────────────────────

  router.get('/api/settings', async () => app.system.getSettings())
  router.patch('/api/settings', async (ctx) => {
    if (!ctx.body || typeof ctx.body !== 'object' || Array.isArray(ctx.body)) {
      throw httpError(400, 'invalid_body', 'A JSON object is required.')
    }
    return app.system.updateSettings(ctx.body)
  })

  // ── Services (catalog apps) ────────────────────────────────────────────────

  router.get('/api/services', async (ctx) => {
    const installedOnly = ['1', 'true'].includes(String(ctx.query.installed || ctx.query.installedOnly || ''))
    const includeHidden = ['1', 'true'].includes(String(ctx.query.includeHidden || ''))
    const customOnly = ['1', 'true'].includes(String(ctx.query.customOnly || ''))
    return app.services.listServices({ installedOnly, includeHidden, customOnly })
  })

  router.get('/api/services/suggest-port', async () => ({ port: await app.services.suggestPort() }))

  router.post('/api/services/update-check-all', async () => {
    const results = await app.services.checkAllUpdates()
    return { results }
  })

  router.post('/api/services/auto-update-all', async (ctx) => {
    const enabled = Boolean(ctx.body?.enabled)
    const list = await app.services.listServices()
    const changed = []
    for (const service of list.services) {
      if (service.isCustom || service.isLinkTile) continue
      if (!service.installed || service.autoUpdateEligible === false) continue
      await app.services.setAutoUpdate(service.id, enabled)
      changed.push(service.id)
    }
    return { enabled, changed }
  })

  router.post('/api/services/:id/preflight', async (ctx) => app.services.preflightService(ctx.params.id))
  router.get('/api/services/:id/preflight', async (ctx) => app.services.preflightService(ctx.params.id))
  router.get('/api/services/:id/logs', async (ctx) => app.services.getLogs(ctx.params.id, ctx.query.tail))
  router.get('/api/services/:id/stats', async (ctx) => app.services.getStats(ctx.params.id))
  router.get('/api/services/:id/update-check', async (ctx) => app.services.checkUpdate(ctx.params.id))
  router.get('/api/services/:id/versions', async (ctx) => app.services.getAvailableVersions(ctx.params.id))

  router.post('/api/services/:id/install', async (ctx) => respond(202, { service: await app.services.installService(ctx.params.id) }))
  router.post('/api/services/:id/update', async (ctx) => {
    const version = typeof ctx.body?.version === 'string' && ctx.body.version.trim() ? ctx.body.version.trim() : null
    return respond(202, { service: await app.services.updateService(ctx.params.id, { version }) })
  })
  router.post('/api/services/:id/uninstall', async (ctx) => {
    const purge = Boolean(ctx.body?.purge)
    return respond(202, await app.services.uninstallService(ctx.params.id, { purge }))
  })
  for (const action of ['start', 'stop', 'restart']) {
    router.post(`/api/services/:id/${action}`, async (ctx) => {
      const service = await app.services.controlService(ctx.params.id, action)
      return respond(202, { service })
    })
  }
  router.post('/api/services/:id/discard', async (ctx) => {
    const id = ctx.params.id
    const entry = app.services.customApps().find((item) => item.id === id)
    if (!entry) throw httpError(404, 'service_not_found', 'That custom app does not exist.')
    if (entry.installed || ['installing', 'updating', 'uninstalling'].includes(entry.installationStatus)) {
      throw httpError(409, 'service_busy', 'Use uninstall to remove an installed custom app.')
    }
    await app.services.removeCustomAppFailed(id)
    return { removed: true, id }
  })

  router.get('/api/services/:id', async (ctx) => app.services.getService(ctx.params.id))

  router.put('/api/services/:id/custom-url', async (ctx) => {
    const value = ctx.body?.customUrl ?? ctx.body?.url ?? null
    return app.services.setCustomUrl(ctx.params.id, value)
  })
  router.put('/api/services/:id/auto-update', async (ctx) => app.services.setAutoUpdate(ctx.params.id, Boolean(ctx.body?.enabled)))
  router.put('/api/services/:id/env', async (ctx) => {
    const env = ctx.body?.env ?? ctx.body?.envOverride ?? ''
    return app.services.setEnvOverride(ctx.params.id, env)
  })

  // ── Custom apps ────────────────────────────────────────────────────────────

  router.post('/api/custom-apps/preflight', async (ctx) => {
    const data = app.services.validateCustomApp(ctx.body)
    const preflight = await app.services.preflight(data, { ports: data.ports, architectures: ['all'] })
    return { valid: true, preflight }
  })
  router.post('/api/custom-apps', async (ctx) => respond(201, await app.services.createCustomApp(ctx.body)))
  router.put('/api/custom-apps/:id', async (ctx) => app.services.updateCustomApp(ctx.params.id, ctx.body))
  router.delete('/api/custom-apps/:id', async (ctx) => {
    const id = ctx.params.id
    const entry = app.services.customApps().find((item) => item.id === id)
    if (!entry) throw httpError(404, 'service_not_found', 'That custom app does not exist.')
    if (entry.installed || ['installing', 'updating', 'uninstalling'].includes(entry.installationStatus)) {
      throw httpError(409, 'service_busy', 'Use uninstall to remove an installed custom app.')
    }
    await app.services.removeCustomAppFailed(id)
    return { removed: true, id }
  })

  // ── Link tiles ─────────────────────────────────────────────────────────────

  router.get('/api/tiles', async () => ({ tiles: app.services.linkTiles().map((tile) => app.services.publicLinkTile(tile)) }))
  router.post('/api/tiles', async (ctx) => respond(201, await app.services.createLinkTile(ctx.body)))
  router.put('/api/tiles/:id', async (ctx) => app.services.updateLinkTile(ctx.params.id, ctx.body))
  router.delete('/api/tiles/:id', async (ctx) => app.services.deleteLinkTile(ctx.params.id))

  // ── ZIM library ────────────────────────────────────────────────────────────

  router.get('/api/zim', async () => app.zim.list())

  router.get('/api/zim/curated', async () => {
    const { found } = await app.zim.syncLibraryXml()
    const installed = new Set(found.map((entry) => zimSeries(entry.filename)))
    const active = new Set(
      app.jobs.jobs
        .filter((job) => job.type === 'zim.download' && ['queued', 'running'].includes(job.status))
        .map((job) => zimSeries(job.meta?.filename)),
    )
    const categories = (app.catalog.curated.categories || []).map((category) => ({
      name: category.name,
      slug: category.slug,
      icon: category.icon || 'book',
      description: category.description || '',
      tiers: (category.tiers || []).map((tier) => {
        const resources = (tier.resources || []).map((resource) => {
          const filename = resource.url.split('/').pop()
          return {
            ...resource,
            filename,
            installed: installed.has(zimSeries(filename)),
            downloading: active.has(zimSeries(filename)),
          }
        })
        return {
          id: tier.slug,
          slug: tier.slug,
          name: tier.name,
          description: tier.description || '',
          recommended: Boolean(tier.recommended),
          totalSizeMb: resources.reduce((sum, resource) => sum + (Number(resource.sizeMb) || 0), 0),
          resources,
        }
      }),
    }))
    return {
      manifestVersion: app.catalog.curated.manifestVersion || null,
      licenseNotice: app.catalog.curated.licenseNotice || '',
      wikipedia: app.catalog.curated.wikipediaOptions || [],
      categories,
    }
  })

  router.get('/api/zim/explorer', async (ctx) =>
    app.zim.explore({
      q: ctx.query.q || '',
      lang: ctx.query.lang || '',
      tag: ctx.query.tag || '',
      count: ctx.query.count,
      start: ctx.query.start,
    }))

  router.get('/api/zim/collections', async () => app.zim.collections())
  router.post('/api/zim/collections', async (ctx) => respond(201, await app.zim.createCollection(ctx.body)))
  router.post('/api/zim/collections/:id/install', async (ctx) => respond(202, await app.zim.installCollection(ctx.params.id)))
  router.delete('/api/zim/collections/:id', async (ctx) => app.zim.deleteCollection(ctx.params.id))

  router.post('/api/zim/curated/:resourceId/install', async (ctx) => respond(202, { job: await app.zim.installCurated(ctx.params.resourceId) }))
  router.post('/api/zim/wikipedia/:optionId/install', async (ctx) => {
    const result = await app.zim.installWikipedia(ctx.params.optionId)
    if (result?.skipped) {
      return { skipped: true, message: 'This Wikipedia option has no download available yet.' }
    }
    return respond(202, { job: result })
  })
  router.post('/api/zim/remote', async (ctx) => respond(202, { job: await app.zim.installRemote(ctx.body) }))

  router.delete('/api/zim/:filename', async (ctx) => app.zim.deleteZim(ctx.params.filename))

  router.get('/api/zim/updates', async () => app.content.updates())
  router.post('/api/zim/updates/check', async () => app.content.checkUpdates())
  router.post('/api/zim/updates/apply', async (ctx) => respond(202, ctx.body?.filename
    ? { queued: [(await app.content.applyUpdate(String(ctx.body.filename))).id], failed: [] }
    : await app.content.applyAll()))
  router.post('/api/zim/rescan', async () => {
    await app.zim.syncLibraryXml()
    return app.zim.list()
  })
  router.post('/api/zim/uploads/:filename', async (ctx) => app.content.receivePart(ctx.params.filename, ctx.query, ctx.req), { stream: true })
  router.get('/api/zim/sources', async () => ({ sources: app.content.sources() }))
  router.post('/api/zim/sources', async (ctx) => respond(201, app.content.addSource(ctx.body)))
  router.delete('/api/zim/sources/:id', async (ctx) => app.content.removeSource(ctx.params.id))
  router.get('/api/zim/sources/:id/browse', async (ctx) => app.content.browse(ctx.params.id, ctx.query.folder))
  router.post('/api/zim/sources/:id/download', async (ctx) => respond(202, { job: await app.content.download(ctx.params.id, ctx.body) }))

  /** One search over articles, books, documents and places. */
  router.get('/api/search', async (ctx) => {
    const q = String(ctx.query.q || '').trim()
    const library = await app.librarySearch.search(q, { limit: 30 })
    const documents = await app.rag.keywordSearch(q, { limit: 8 })
    const text = q.toLowerCase()
    const { items } = await app.zim.list()
    return {
      library,
      documents: documents.map((hit) => ({ id: hit.docId, title: hit.title || hit.filename, excerpt: hit.chunk.slice(0, 280) })),
      guides: app.household.searchGuides(text),
      books: items.filter((item) => `${item.title} ${item.description || ''}`.toLowerCase().includes(text)).slice(0, 8).map(({ filename, title, description }) => ({ filename, title, description })),
      markers: app.maps.data().markers.filter((marker) => `${marker.name} ${marker.description}`.toLowerCase().includes(text)).slice(0, 8),
    }
  })

  // ── Health reference ───────────────────────────────────────────────────────

  router.get('/api/medicine', async () => app.health.status())
  router.post('/api/medicine', async () => respond(202, { job: app.health.install() }))
  router.delete('/api/medicine', async () => app.health.remove())
  router.get('/api/medicine/conditions', async () => app.health.conditions())
  router.get('/api/medicine/drugs', async (ctx) => app.health.search(ctx.query))
  router.get('/api/medicine/drug', async (ctx) => app.health.drug(ctx.query.name))
  router.post('/api/medicine/interactions', async (ctx) => app.health.interactions(ctx.body?.drugs))

  // ── Survival, radio and hardware guides ────────────────────────────────────

  router.get('/api/survival', async () => app.catalog.survival)
  router.get('/api/survival/household', async () => app.household.get())
  router.put('/api/survival/household', async (ctx) => app.household.update(ctx.body))
  router.post('/api/survival/items', async (ctx) => respond(201, app.household.addItem(ctx.body)))
  router.put('/api/survival/items/:id', async (ctx) => app.household.updateItem(ctx.params.id, ctx.body))
  router.delete('/api/survival/items/:id', async (ctx) => app.household.removeItem(ctx.params.id))

  router.get('/api/radio', async () => app.radio.status())
  router.put('/api/radio/location', async (ctx) => app.radio.setLocation(ctx.body))
  router.get('/api/radio/frequencies', async () => app.catalog.radio)
  router.get('/api/radio/log', async () => app.radio.log())
  router.post('/api/radio/log', async (ctx) => respond(201, app.radio.addLog(ctx.body)))
  router.delete('/api/radio/log/:id', async (ctx) => app.radio.removeLog(ctx.params.id))
  router.get('/api/hardware', async () => app.catalog.hardware)

  // ── Maps ───────────────────────────────────────────────────────────────────

  router.get('/api/maps/status', async () => {
    const status = await app.maps.status()
    const toolsReady = app.docker.simulated ? true : await exists(app.config.pmtilesBin)
    return { ...status, toolsReady, pmtilesBinary: app.config.pmtilesBin }
  })

  router.get('/api/maps/style/:theme', async (ctx) => {
    const theme = String(ctx.params.theme || '').toLowerCase()
    if (!['light', 'dark'].includes(theme)) throw httpError(400, 'invalid_theme', 'Map theme must be light or dark.')
    const worldName = app.catalog.maps.world.filename
    let file = typeof ctx.query.file === 'string' ? ctx.query.file.trim() : ''
    if (file) {
      if (!app.maps.isKnownFile(file)) throw httpError(404, 'map_not_found', 'That map file is not part of the catalog.')
      if (!(await exists(app.maps.resolveTileFile(file)))) {
        throw httpError(404, 'map_not_installed', 'That map has not been prepared yet.')
      }
    } else {
      const installed = await app.maps.listFiles()
      if (!installed.length) throw httpError(409, 'no_map_installed', 'Install the world overview or a region map first.')
      file = installed.some((entry) => entry.filename === worldName) ? worldName : installed[0].filename
    }
    const origin = requestOrigin(ctx.req, app.config)
    return buildMapStyle(theme, `pmtiles://${origin}/api/maps/files/${encodeURIComponent(file)}`, {
      glyphsUrl: `${origin}/map-assets/fonts/{fontstack}/{range}.pbf`,
      spriteUrl: `${origin}/map-assets/sprites/${theme}`,
    })
  })

  router.post('/api/maps/areas', async (ctx) => respond(202, await app.maps.createArea(ctx.body)))
  router.post('/api/maps/areas/estimate', async (ctx) => app.maps.estimateArea(ctx.body))
  router.post('/api/maps/remote', async (ctx) => respond(202, await app.maps.addRemoteMap(ctx.body)))
  router.post('/api/maps/layers', async (ctx) => respond(201, app.maps.createLayer(ctx.body)))
  router.patch('/api/maps/layers/:id', async (ctx) => app.maps.updateLayer(ctx.params.id, ctx.body))
  router.delete('/api/maps/layers/:id', async (ctx) => app.maps.deleteLayer(ctx.params.id, { deleteMarkers: ctx.query.markers === '1' }))
  router.get('/api/maps/markers/export', async (ctx) => app.maps.exportMarkers(ctx.query.layer || null))
  router.post('/api/maps/markers/import', async (ctx) => app.maps.importMarkers(ctx.body))
  router.post('/api/maps/markers/move', async (ctx) => app.maps.moveMarkers(ctx.body))

  // Public: map tiles are open data, and the map library cannot attach a session.
  router.get('/api/maps/files/:file', async (ctx) => {
    const filename = String(ctx.params.file || '')
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.pmtiles$/.test(filename)) {
      throw httpError(404, 'map_not_found', 'That map file is not part of the catalog.')
    }
    const file = app.maps.resolveTileFile(filename)
    await serveFileRange(ctx.req, ctx.res, {
      file,
      contentType: 'application/vnd.pmtiles',
      cacheControl: 'public, max-age=3600',
    })
    return undefined
  }, { access: 'public' })

  router.post('/api/maps/world/install', async () => respond(202, { job: await app.maps.installWorld() }))
  router.delete('/api/maps/world', async () => app.maps.removeMap('world'))
  router.post('/api/maps/regions/:id/install', async (ctx) => respond(202, { job: await app.maps.installRegion(ctx.params.id) }))
  router.delete('/api/maps/regions/:id', async (ctx) => app.maps.removeMap(ctx.params.id))

  router.post('/api/maps/markers', async (ctx) => respond(201, await app.maps.createMarker(ctx.body)))
  router.put('/api/maps/markers/:id', async (ctx) => app.maps.updateMarker(ctx.params.id, ctx.body))
  router.delete('/api/maps/markers/:id', async (ctx) => app.maps.deleteMarker(ctx.params.id))

  // ── AI assistant ───────────────────────────────────────────────────────────

  router.get('/api/ai/status', async () => {
    const hostArch = await app.services.hostArch()
    return {
      ollama: await app.ollama.status(),
      qdrant: await app.rag.qdrantStatus(),
      stats: app.rag.stats(),
      defaultModel: app.chat.defaultModel(),
      embeddingModel: app.ollama.embeddingModel(),
      profile: app.system.effectiveProfile(),
      hostArch,
      remoteUrl: app.stateStore.data.settings.aiRemoteUrl || '',
    }
  })

  router.get('/api/ai/models', async () => {
    const hostArch = await app.services.hostArch()
    const result = await app.ollama.listModels({ hostArch })
    return { ...result, profile: app.system.effectiveProfile() }
  })

  router.post('/api/ai/models/pull', async (ctx) => {
    const name = typeof ctx.body?.name === 'string' ? ctx.body.name : typeof ctx.body?.model === 'string' ? ctx.body.model : ''
    return respond(202, { job: await app.ollama.pull(name.trim()) })
  })

  router.post('/api/ai/models/embedding/install', async () => {
    const name = app.ollama.embeddingModel()
    return respond(202, { job: await app.ollama.pull(name), model: name })
  })

  router.delete('/api/ai/models', async (ctx) => {
    const name = typeof ctx.query.name === 'string' ? ctx.query.name : ''
    return app.ollama.deleteModel(name, { remote: ctx.query.remote === '1' })
  })

  router.post('/api/ai/models/unload', async () => app.ollama.unload())
  router.get('/api/ai/suggestions', async () => app.chat.suggestions())

  router.post('/api/ai/chat', async (ctx) => {
    const { req, res, body } = ctx
    const message = typeof body?.message === 'string' ? body.message.trim() : ''
    if (!message) throw httpError(400, 'empty_message', 'Write a question first.')
    const sse = startSse(res)
    const controller = new AbortController()
    let finished = false
    const onClose = () => {
      if (!finished) controller.abort(new Error('Client disconnected'))
    }
    res.on('close', onClose)
    const ping = setInterval(() => sse.comment('keep-alive'), 15_000)
    ping.unref?.()
    try {
      await app.chat.answer({
        sessionId: typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : null,
        content: message,
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null,
        useKnowledge: body.useKnowledge !== false,
        useLibrary: body.useLibrary !== false,
        collection: typeof body.collection === 'string' && body.collection ? body.collection : null,
        images: body.images,
        signal: controller.signal,
        emit: (event, data) => sse.send(event, data),
      })
    } catch (error) {
      if (!sse.isClosed()) {
        sse.send('error', {
          code: error?.code || 'chat_failed',
          message: error?.message || 'The assistant could not answer that question.',
        })
      }
    } finally {
      finished = true
      clearInterval(ping)
      res.off?.('close', onClose)
      sse.close()
    }
    return undefined
  })

  router.get('/api/ai/chats', async () => ({ chats: app.chat.listSessions() }))
  router.post('/api/ai/chats', async (ctx) => respond(201, app.chat.createSession(ctx.body || {})))
  router.delete('/api/ai/chats', async () => app.chat.deleteAll())
  router.post('/api/ai/chats/:id/title', async (ctx) => app.chat.suggestTitle(ctx.params.id))
  router.get('/api/ai/chats/:id', async (ctx) => app.chat.getSession(ctx.params.id))
  router.patch('/api/ai/chats/:id', async (ctx) => app.chat.renameSession(ctx.params.id, ctx.body?.title))
  router.delete('/api/ai/chats/:id', async (ctx) => app.chat.deleteSession(ctx.params.id))

  router.get('/api/ai/documents', async () => ({ documents: app.rag.listDocuments(), stats: app.rag.stats(), collections: app.rag.collections() }))
  router.post('/api/ai/documents', async (ctx) => {
    const file = uploadFile(ctx.body)
    const result = await app.rag.addDocument({ filename: file.filename, buffer: file.data, mime: file.contentType, collection: ctx.body.fields?.collection })
    return respond(202, result)
  })
  router.post('/api/ai/documents/reindex', async () => respond(202, await app.rag.reindexAll()))
  router.post('/api/ai/documents/:id/reindex', async (ctx) => respond(202, await app.rag.reindexDocument(ctx.params.id)))
  router.patch('/api/ai/documents/:id', async (ctx) => app.rag.updateDocument(ctx.params.id, ctx.body))
  router.get('/api/ai/documents/:id/text', async (ctx) => app.rag.documentText(ctx.params.id))
  router.get('/api/ai/documents/:id/file', async (ctx) => {
    const doc = app.rag.getDocument(ctx.params.id)
    await serveFileRange(ctx.req, ctx.res, { file: app.rag.documentFilePath(doc), downloadName: doc.filename })
    return undefined
  })
  router.delete('/api/ai/documents/:id', async (ctx) => app.rag.deleteDocument(ctx.params.id))

  router.get('/api/ai/search', async (ctx) => {
    const q = String(ctx.query.q || '').trim()
    if (!q) throw httpError(400, 'missing_query', 'Provide a search query with ?q=.')
    const result = await app.rag.search(q, { limit: Math.min(Math.max(Number.parseInt(ctx.query.limit, 10) || 5, 1), 20) })
    return { query: q, ...result }
  })

  // ── Jobs ───────────────────────────────────────────────────────────────────

  router.get('/api/jobs', async (ctx) => {
    let jobs = app.jobs.list({ status: ctx.query.status || null, type: ctx.query.type || null })
    if (['1', 'true'].includes(String(ctx.query.active || ''))) {
      jobs = jobs.filter((job) => ['queued', 'running'].includes(job.status))
    }
    const limit = Math.min(Math.max(Number.parseInt(ctx.query.limit, 10) || 100, 1), 200)
    const counts = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 }
    for (const job of app.jobs.jobs) {
      if (counts[job.status] !== undefined) counts[job.status] += 1
    }
    return {
      jobs: jobs.slice(0, limit).map((job) => app.jobs.publicJob(job)),
      counts,
      concurrency: app.jobs.concurrency,
    }
  })
  router.get('/api/jobs/:id', async (ctx) => app.jobs.publicJob(app.jobs.require(ctx.params.id)))
  router.post('/api/jobs/:id/cancel', async (ctx) => app.jobs.cancel(ctx.params.id))
  router.post('/api/jobs/:id/retry', async (ctx) => app.jobs.retry(ctx.params.id))
  router.delete('/api/jobs/:id', async (ctx) => app.jobs.remove(ctx.params.id))

  // ── Benchmark ──────────────────────────────────────────────────────────────

  router.get('/api/benchmark', async () => app.benchmark.last())
  router.post('/api/benchmark', async (ctx) => respond(202, app.benchmark.start(ctx.body)))
  router.post('/api/benchmark/cancel', async () => app.benchmark.cancel())
  router.delete('/api/benchmark', async () => app.benchmark.clear())

  // ── System ─────────────────────────────────────────────────────────────────

  router.get('/api/system/info', async () => app.system.info())
  router.get('/api/system/logs', async (ctx) => app.system.logs({ limit: ctx.query.limit }))

  router.get('/api/system/internet', async () => app.system.internetStatus())
  router.get('/api/system/debug', async () => app.system.debugReport())

  router.get('/api/system/update', async () => app.system.coreUpdateStatus())
  router.post('/api/system/update/check', async () => app.system.checkCoreUpdate())
  router.post('/api/system/update/request', async () => app.system.requestCoreUpdate())

  router.post('/api/system/app-updates/check', async () => app.system.runAppUpdateCheck({ apply: false }))
  router.post('/api/system/app-updates/apply', async (ctx) =>
    app.system.runAppUpdateCheck({ apply: true, ignoreWindow: Boolean(ctx.body?.ignoreWindow) }))

  router.get('/api/system/backups', async () => ({
    backups: await app.system.listBackups(),
    backupDir: app.system.backupsDir(),
    runtime: app.config.runtime,
  }))

  router.post('/api/system/backups', async (ctx) =>
    respond(202, {
      job: await app.system.queueBackup({
        includeContent: ctx.body?.includeContent !== false,
        stopApps: Boolean(ctx.body?.stopApps),
        label: typeof ctx.body?.label === 'string' ? ctx.body.label : '',
      }),
    }))

  router.post('/api/system/backups/upload', async (ctx) => {
    const file = uploadFile(ctx.body)
    const saved = await app.system.saveUploadedBackup(file.data)
    return respond(201, { backup: { ...saved, uploaded: true } })
  })

  router.delete('/api/system/backups/:name', async (ctx) => app.system.deleteBackup(ctx.params.name))

  router.post('/api/system/backups/:name/ticket', async (ctx) => {
    app.system.backupPath(ctx.params.name)
    const ticket = app.auth.issueTicket(`backup:${ctx.params.name}`)
    return { url: `/api/system/backups/${encodeURIComponent(ctx.params.name)}/download?ticket=${ticket}` }
  })

  // Public route, but it only answers to a one-time ticket or an admin session.
  router.get('/api/system/backups/:name/download', async (ctx) => {
    if (!app.auth.verifyToken(ctx.token) && !app.auth.redeemTicket(ctx.query.ticket, `backup:${ctx.params.name}`)) {
      sendError(ctx.res, 401, 'auth_required', 'This download link has expired. Start the download again from Settings.')
      return undefined
    }
    const file = app.system.backupPath(ctx.params.name)
    await serveFileRange(ctx.req, ctx.res, {
      file,
      contentType: 'application/gzip',
      downloadName: ctx.params.name,
    })
    return undefined
  }, { access: 'public' })

  router.post('/api/system/backups/:name/restore', async (ctx) => app.system.restoreBackup(ctx.params.name))

  // ── Documentation ──────────────────────────────────────────────────────────

  router.get('/api/docs', async () => ({ docs: listDocs(app.config.docsDir) }))
  router.get('/api/docs/:slug', async (ctx) => getDoc(app.config.docsDir, ctx.params.slug))
  router.get('/api/openapi.json', async () => buildOpenApi(router, { version: app.config.version }))

  return router
}
