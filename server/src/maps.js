import { spawn } from 'node:child_process'
import { createWriteStream, promises as fs } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import {
  httpError,
  nowIso,
  uid,
  ensureDir,
  fetchWithTimeout,
  truncate,
  assertFreeSpace,
  assertPublicHttpUrl,
  freeBytes,
} from './util.js'
import { isValidBbox } from './catalog.js'

const MAX_MARKERS = 2000

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/
const MARKER_ICONS = new Set(['pin', 'camp', 'water', 'medical', 'food', 'shelter', 'radio', 'warning', 'star'])

/** Run a CLI tool, streaming its output line by line. Supports cancellation. */
export function runStreaming(file, args, { signal = null, onLine = null, timeoutMs = 90 * 60_000, cwd = undefined, env = undefined } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    let stdoutTail = ''
    let stderrTail = ''
    const buffers = { stdout: '', stderr: '' }
    const onAbort = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 4000).unref?.()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => {
      onAbort()
      stderrTail += '\nTimed out.'
    }, timeoutMs)
    timer.unref?.()
    const consume = (name) => (chunk) => {
      const text = chunk.toString('utf8')
      if (name === 'stdout') stdoutTail = (stdoutTail + text).slice(-4000)
      else stderrTail = (stderrTail + text).slice(-4000)
      buffers[name] += text
      let index
      while ((index = buffers[name].indexOf('\n')) >= 0) {
        const line = buffers[name].slice(0, index).replace(/\r$/, '').trim()
        buffers[name] = buffers[name].slice(index + 1)
        if (line) onLine?.(line, name)
      }
    }
    child.stdout.on('data', consume('stdout'))
    child.stderr.on('data', consume('stderr'))
    child.on('error', (error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code, sig) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      for (const name of ['stdout', 'stderr']) {
        const rest = buffers[name].trim()
        if (rest) onLine?.(rest, name)
      }
      if (signal?.aborted) {
        const error = new Error('Cancelled')
        error.name = 'AbortError'
        reject(error)
        return
      }
      if (code === 0) {
        resolve({ stdout: stdoutTail, stderr: stderrTail })
        return
      }
      const detail = (stderrTail.trim() || stdoutTail.trim()).split(/\r?\n/).slice(-3).join(' ').slice(0, 400)
      reject(new Error(detail || `${path.basename(file)} exited with ${sig || `code ${code}`}`))
    })
  })
}

const THEMES = {
  light: {
    background: '#b9d5e4',
    earth: '#f4f1e8',
    park: '#d5e6c8',
    landuse: '#ece5d8',
    water: '#9ec6e2',
    building: '#e2dacd',
    buildingOpacity: 0.7,
    boundary: '#98a4ad',
    roadMinor: '#ffffff',
    roadMajor: '#ffffff',
    roadCasing: '#d8d2c6',
    highway: '#f7d88f',
    highwayCasing: '#d9b464',
    text: '#28333d',
    halo: '#ffffff',
    placeMuted: '#52606b',
  },
  dark: {
    background: '#091622',
    earth: '#152330',
    park: '#153128',
    landuse: '#1b2b38',
    water: '#0d2a3f',
    building: '#223444',
    buildingOpacity: 0.8,
    boundary: '#3d566b',
    roadMinor: '#2d4254',
    roadMajor: '#3b556b',
    roadCasing: '#0d1a26',
    highway: '#8f7a48',
    highwayCasing: '#0d1a26',
    text: '#dce9f2',
    halo: '#081420',
    placeMuted: '#9fb3c4',
  },
}

function roadWidths(minor, major, highway) {
  return {
    minor: ['interpolate', ['exponential', 1.5], ['zoom'], 11, 0.4, 16, minor],
    major: ['interpolate', ['exponential', 1.5], ['zoom'], 7, 0.5, 16, major],
    highway: ['interpolate', ['exponential', 1.5], ['zoom'], 5, 0.6, 16, highway],
  }
}

// The water and earth layers mix areas with lines, and MapLibre would fill the lines as if they were lakes.
const AREAS = ['in', ['geometry-type'], ['literal', ['Polygon', 'MultiPolygon']]]

/**
 * Generate a complete MapLibre style for the Protomaps vector basemap schema
 * (the PMTiles basemap layers: earth, water, roads, places...). Keeping the
 * style server-side means the frontend only needs one small JSON request.
 */
export function buildMapStyle(themeName, tileUrl, { glyphsUrl, spriteUrl } = {}) {
  const theme = THEMES[themeName] ? themeName : 'light'
  const c = THEMES[theme]
  const widths = roadWidths(5, 3.2, 2.4)

  const roadLayers = [
    {
      id: 'road-minor',
      type: 'line',
      source: 'protomaps',
      'source-layer': 'roads',
      minzoom: 12,
      filter: ['in', ['get', 'kind'], ['literal', ['minor_road', 'path', 'other', 'pier']]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': c.roadMinor,
        'line-width': widths.minor,
        'line-opacity': ['case', ['==', ['get', 'kind'], 'path'], 0.6, 0.9],
      },
    },
    {
      id: 'road-major',
      type: 'line',
      source: 'protomaps',
      'source-layer': 'roads',
      minzoom: 8,
      filter: ['in', ['get', 'kind'], ['literal', ['medium_road', 'major_road']]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': c.roadMajor,
        'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 8, 0.5, 12, 1.2, 16, widths.major ? 4.2 : 4],
        'line-opacity': 0.95,
      },
    },
    {
      id: 'road-highway',
      type: 'line',
      source: 'protomaps',
      'source-layer': 'roads',
      minzoom: 5,
      filter: ['==', ['get', 'kind'], 'highway'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': c.highway,
        'line-width': widths.highway,
      },
    },
    {
      id: 'rail',
      type: 'line',
      source: 'protomaps',
      'source-layer': 'roads',
      minzoom: 10,
      filter: ['==', ['get', 'kind'], 'rail'],
      paint: {
        'line-color': c.boundary,
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.5, 16, 1.6],
        'line-dasharray': [3, 2],
        'line-opacity': 0.7,
      },
    },
  ]

  const placeLayer = (id, kinds, { minzoom, size, font = 'Noto Sans Regular', color = c.text, halo = 1.4 }) => ({
    id,
    type: 'symbol',
    source: 'protomaps',
    'source-layer': 'places',
    minzoom,
    filter: ['in', ['get', 'kind'], ['literal', kinds]],
    layout: {
      'text-field': ['coalesce', ['get', 'name'], ['get', 'name:en']],
      'text-font': [font],
      'text-size': size,
      'text-max-width': 8,
      'text-padding': 4,
      'text-anchor': ['case', ['==', ['get', 'kind'], 'country'], 'center', 'bottom'],
      'text-optional': true,
    },
    paint: {
      'text-color': color,
      'text-halo-color': c.halo,
      'text-halo-width': halo,
    },
  })

  const style = {
    version: 8,
    name: `Beacon ${theme}`,
    metadata: { 'beacon:theme': theme },
    glyphs: glyphsUrl || 'map-assets/fonts/{fontstack}/{range}.pbf',
    sprite: spriteUrl || `map-assets/sprites/${theme}`,
    sources: {
      protomaps: {
        type: 'vector',
        url: tileUrl,
        attribution: '&copy; OpenStreetMap contributors, Protomaps',
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': c.background } },
      {
        id: 'earth',
        type: 'fill',
        source: 'protomaps',
        'source-layer': 'earth',
        filter: AREAS,
        paint: { 'fill-color': c.earth },
      },
      {
        id: 'landuse',
        type: 'fill',
        source: 'protomaps',
        'source-layer': 'landuse',
        paint: {
          'fill-color': [
            'match',
            ['get', 'kind'],
            ['park', 'garden', 'recreation_ground', 'pitch', 'playground', 'forest', 'grass'], c.park,
            c.landuse,
          ],
          'fill-opacity': 0.55,
        },
      },
      {
        id: 'landcover',
        type: 'fill',
        source: 'protomaps',
        'source-layer': 'landcover',
        paint: {
          'fill-color': c.park,
          'fill-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.15, 12, 0.45],
        },
      },
      {
        id: 'natural',
        type: 'fill',
        source: 'protomaps',
        'source-layer': 'natural',
        paint: {
          'fill-color': [
            'match',
            ['get', 'kind'],
            ['wood', 'forest', 'scrub', 'grassland', 'wetland', 'mangrove', 'fell'], c.park,
            ['sand', 'beach', 'dune'], theme === 'dark' ? '#3a3526' : '#f1e7c9',
            ['glacier', 'ice'], theme === 'dark' ? '#9fc2d4' : '#eaf3f8',
            c.earth,
          ],
          'fill-opacity': 0.6,
        },
      },
      {
        id: 'water',
        type: 'fill',
        source: 'protomaps',
        'source-layer': 'water',
        filter: AREAS,
        paint: { 'fill-color': c.water },
      },
      {
        id: 'waterway',
        type: 'line',
        source: 'protomaps',
        'source-layer': 'water',
        // Streams in pipes under a city have a negative layer.
        filter: ['all', ['!', AREAS], ['>=', ['coalesce', ['get', 'layer'], 0], 0]],
        paint: {
          'line-color': c.water,
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.4, 16, 2.2],
        },
      },
      {
        id: 'buildings',
        type: 'fill',
        source: 'protomaps',
        'source-layer': 'buildings',
        minzoom: 13,
        paint: {
          'fill-color': c.building,
          'fill-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 15, c.buildingOpacity],
        },
      },
      {
        id: 'boundaries',
        type: 'line',
        source: 'protomaps',
        'source-layer': 'boundaries',
        paint: {
          'line-color': c.boundary,
          // MapLibre accepts a zoom expression only at the outermost level.
          'line-width': [
            'interpolate', ['linear'], ['zoom'],
            2, ['match', ['get', 'kind'], 'country', 0.8, 0.4],
            9, ['match', ['get', 'kind'], 'country', 1.6, 'region', 1.1, 0.4],
          ],
          'line-dasharray': ['case', ['==', ['get', 'kind'], 'country'], ['literal', [1]], ['literal', [2, 1.5]]],
          'line-opacity': 0.75,
        },
      },
      ...roadLayers,
      placeLayer('places-country', ['country', 'macroregion'], {
        minzoom: 1,
        size: ['interpolate', ['linear'], ['zoom'], 2, 10, 6, 15],
        font: 'Noto Sans Medium',
        halo: 1.6,
      }),
      placeLayer('places-region', ['region', 'county', 'macrocounty'], {
        minzoom: 4,
        size: ['interpolate', ['linear'], ['zoom'], 4, 9.5, 9, 13],
        color: c.placeMuted,
      }),
      placeLayer('places-city', ['city', 'town', 'locality'], {
        minzoom: 5,
        size: ['interpolate', ['linear'], ['zoom'], 6, 10.5, 12, 14.5],
        font: 'Noto Sans Medium',
      }),
      placeLayer('places-other', ['village', 'hamlet', 'suburb', 'neighbourhood', 'quarter', 'island'], {
        minzoom: 11,
        size: ['interpolate', ['linear'], ['zoom'], 11, 10, 16, 12.5],
        color: c.placeMuted,
      }),
      {
        id: 'pois',
        type: 'symbol',
        source: 'protomaps',
        'source-layer': 'pois',
        minzoom: 15,
        filter: ['has', 'name'],
        layout: {
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 10.5,
          'text-max-width': 7,
          'text-padding': 3,
          'text-optional': true,
        },
        paint: {
          'text-color': c.placeMuted,
          'text-halo-color': c.halo,
          'text-halo-width': 1.1,
        },
      },
    ],
  }
  return style
}

export class MapsService {
  constructor({ config, store, catalog, jobs, logger = null, exec = runStreaming, fetchImpl = fetch, profile = 'generic', assertUrl = assertPublicHttpUrl }) {
    this.assertUrl = assertUrl
    this.config = config
    this.store = store
    this.catalog = catalog
    this.jobs = jobs
    this.logger = logger
    this.exec = exec
    this.fetch = fetchImpl
    this.profile = profile
  }

  init() {
    this.registerJobs()
    this.#ensureShape()
  }

  mapsDir() {
    return path.join(this.config.storageDir, 'maps')
  }

  #ensureShape() {
    const data = this.store.data
    if (!data.maps || typeof data.maps !== 'object') data.maps = {}
    if (!data.maps.regions || typeof data.maps.regions !== 'object') data.maps.regions = {}
    if (!Array.isArray(data.maps.markers)) data.maps.markers = []
    if (data.maps.world === undefined) data.maps.world = null
    if (!Array.isArray(data.maps.areas)) data.maps.areas = []
    if (!Array.isArray(data.maps.layers)) data.maps.layers = []
    return data.maps
  }

  /** Catalog regions plus the areas and maps the user added. */
  regions() {
    return [...(this.catalog.maps.regions || []), ...this.data().areas]
  }

  region(id) {
    return this.regions().find((region) => region.id === id) || null
  }

  isKnownFile(filename) {
    return filename === this.catalog.maps.world.filename || this.regions().some((region) => `${region.id}.pmtiles` === filename)
  }

  // ── Your own areas ─────────────────────────────────────────────────────────

  #areaInput({ bbox, maxzoom } = {}) {
    const box = Array.isArray(bbox) ? bbox.map((value) => Math.round(Number(value) * 1e4) / 1e4) : null
    if (!isValidBbox(box)) throw httpError(400, 'invalid_area', 'Choose an area with west, south, east and north limits.')
    const zoom = Number(maxzoom ?? 12)
    if (!Number.isInteger(zoom) || zoom < 5 || zoom > 15) throw httpError(400, 'invalid_zoom', 'Detail must be a zoom level between 5 and 15.')
    return { bbox: box, maxzoom: zoom }
  }

  #addArea(name, fields) {
    const label = String(name ?? '').trim()
    if (label.length < 2 || label.length > 60) throw httpError(400, 'invalid_name', 'The map name must be between 2 and 60 characters.')
    const { areas } = this.data()
    if (areas.length >= 100) throw httpError(409, 'too_many_areas', 'You can add up to 100 maps of your own.')
    const area = { id: `area-${uid().slice(-8).toLowerCase().replace(/[^a-z0-9]/g, '0')}`, name: label, group: 'custom', custom: true, sizeEstimateMb: 0, ...fields, createdAt: nowIso() }
    areas.push(area)
    this.store.scheduleSave()
    return area
  }

  async createArea({ name, sizeEstimateMb, ...input } = {}) {
    const fields = this.#areaInput(input)
    const estimate = Number(sizeEstimateMb)
    const area = this.#addArea(name, { ...fields, sizeEstimateMb: estimate > 0 && estimate < 1e6 ? Math.round(estimate) : 0 })
    return { area, job: await this.installRegion(area.id) }
  }

  /** Ask the extraction tool how large an area would be, without downloading its tiles. */
  async estimateArea(input, { signal } = {}) {
    const { bbox, maxzoom } = this.#areaInput(input)
    if (this.estimating) throw httpError(409, 'estimate_running', 'Another estimate is running. Try again in a moment.')
    this.estimating = true
    try {
      const build = await this.fetchLatestBuild()
      let sizeText = ''
      const read = (line) => {
        sizeText = /archive size of ([\d.]+\s*[kKMGT]?i?B)/.exec(line)?.[1] || sizeText
      }
      const result = await this.exec(this.config.pmtilesBin, [
        'extract', build.url, path.join(this.mapsDir(), 'estimate.pmtiles'), '--dry-run', `--bbox=${bbox.join(',')}`, `--maxzoom=${maxzoom}`,
      ], { signal, onLine: read, timeoutMs: 170_000 })
      if (!sizeText) read(`${result?.stdout || ''} ${result?.stderr || ''}`)
      const [, amount, unit] = /([\d.]+)\s*([kKMGT]?)/.exec(sizeText) || []
      if (!amount) throw new Error('the tool did not report a size')
      const bytes = Number(amount) * 1000 ** ' KMGT'.indexOf((unit || ' ').toUpperCase())
      return { sizeBytes: Math.round(bytes), freeBytes: await freeBytes(this.mapsDir()) }
    } catch (error) {
      if (error?.status) throw error
      throw httpError(502, 'estimate_failed', error?.code === 'ENOENT' ? 'The pmtiles tool is not installed in this environment.' : `The size could not be estimated: ${error.message}`)
    } finally {
      this.estimating = false
    }
  }

  /** Add a ready-made PMTiles file from the web. */
  async addRemoteMap({ name, url } = {}) {
    const parsed = await this.assertUrl(String(url ?? '').trim(), { label: 'Map URL' })
    if (!/\.pmtiles$/i.test(parsed.pathname)) throw httpError(400, 'invalid_url', 'The address must point to a .pmtiles file.')
    const area = this.#addArea(name, { bbox: [-180, -85, 180, 85], maxzoom: 15, url: parsed.toString() })
    return { area, job: await this.installRegion(area.id) }
  }

  async #downloadMap(area, dest, ctx) {
    const part = `${dest}.part`
    let url = area.url
    let response
    for (let hop = 0; ; hop += 1) {
      await this.assertUrl(url, { label: 'Map URL' })
      response = await fetchWithTimeout(url, { redirect: 'manual', signal: ctx.signal }, 30_000, this.fetch)
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
      if (!location) break
      await response.body?.cancel().catch(() => {})
      if (hop >= 5) throw new Error('The map server redirected too many times.')
      url = new URL(location, url).toString()
    }
    if (!response.ok || !response.body) throw new Error(`The map server returned HTTP ${response.status}.`)
    const total = Number(response.headers.get('content-length')) || 0
    await assertFreeSpace(path.dirname(dest), total, area.name)
    let received = 0
    try {
      await pipeline(Readable.fromWeb(response.body), async function* track(chunks) {
        for await (const chunk of chunks) {
          received += chunk.length
          ctx.progress({ bytes: received, totalBytes: total, progress: total ? Math.min(99, Math.floor((received / total) * 100)) : 0, message: 'Downloading map…' })
          yield chunk
        }
      }, createWriteStream(part), { signal: ctx.signal })
      if (total && received !== total) throw new Error('The connection closed before the download finished.')
      const header = Buffer.alloc(127)
      const handle = await fs.open(part, 'r')
      try {
        await handle.read(header, 0, 127, 0)
      } finally {
        await handle.close()
      }
      if (header.toString('latin1', 0, 7) !== 'PMTiles' || header[7] !== 3) throw new Error('That file is not a PMTiles version 3 map.')
      const box = [102, 106, 110, 114].map((offset) => header.readInt32LE(offset) / 1e7)
      if (isValidBbox(box)) area.bbox = box
      area.maxzoom = Math.min(header[101], 22)
      await fs.rename(part, dest)
    } catch (error) {
      await fs.rm(part, { force: true }).catch(() => {})
      throw error
    }
    return received
  }

  // ── Marker layers ──────────────────────────────────────────────────────────

  #layerName(value) {
    const name = String(value ?? '').trim()
    if (!name || name.length > 60) throw httpError(400, 'invalid_name', 'The layer name must be between 1 and 60 characters.')
    return name
  }

  #layer(id) {
    const layer = this.data().layers.find((entry) => entry.id === id)
    if (!layer) throw httpError(404, 'layer_not_found', 'That layer does not exist.')
    return layer
  }

  createLayer(payload) {
    const { layers } = this.data()
    if (layers.length >= 50) throw httpError(409, 'too_many_layers', 'You can create up to 50 layers.')
    const layer = { id: uid('layer'), name: this.#layerName(payload?.name), visible: true, createdAt: nowIso() }
    layers.push(layer)
    this.store.scheduleSave()
    return layer
  }

  updateLayer(id, payload = {}) {
    const layer = this.#layer(id)
    if ('name' in payload) layer.name = this.#layerName(payload.name)
    if ('visible' in payload) layer.visible = Boolean(payload.visible)
    this.store.scheduleSave()
    return layer
  }

  /** Deleting a layer keeps its markers unless asked otherwise. */
  deleteLayer(id, { deleteMarkers = false } = {}) {
    const data = this.data()
    data.layers.splice(data.layers.indexOf(this.#layer(id)), 1)
    if (deleteMarkers) data.markers = data.markers.filter((marker) => marker.layerId !== id)
    else for (const marker of data.markers) if (marker.layerId === id) marker.layerId = null
    this.store.scheduleSave()
    return { removed: true, id }
  }

  moveMarkers({ ids, layerId = null } = {}) {
    if (!Array.isArray(ids) || !ids.length) throw httpError(400, 'invalid_markers', 'Choose at least one marker.')
    const target = layerId ? this.#layer(layerId).id : null
    const wanted = new Set(ids.map(String))
    let moved = 0
    for (const marker of this.data().markers) {
      if (!wanted.has(marker.id)) continue
      marker.layerId = target
      moved += 1
    }
    this.store.scheduleSave()
    return { moved }
  }

  /** GeoJSON, so markers can be opened in any mapping tool. */
  exportMarkers(layerId = null) {
    const { markers, layers } = this.data()
    if (layerId) this.#layer(layerId)
    const names = new Map(layers.map((layer) => [layer.id, layer.name]))
    return {
      type: 'FeatureCollection',
      features: markers.filter((marker) => !layerId || marker.layerId === layerId).map((marker) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [marker.lon, marker.lat] },
        properties: { name: marker.name, description: marker.description, color: marker.color, icon: marker.icon, layer: names.get(marker.layerId) || null },
      })),
    }
  }

  importMarkers(geojson) {
    const features = geojson?.type === 'FeatureCollection' && Array.isArray(geojson.features) ? geojson.features : null
    if (!features) throw httpError(400, 'invalid_geojson', 'Choose a GeoJSON file with a FeatureCollection.')
    const data = this.data()
    const points = features.filter((feature) => feature?.geometry?.type === 'Point' && Array.isArray(feature.geometry.coordinates))
    if (data.markers.length + points.length > MAX_MARKERS) throw httpError(409, 'too_many_markers', `You can save up to ${MAX_MARKERS} markers.`)
    // Validate everything first so a bad file changes nothing.
    const parsed = points.map(({ geometry, properties }) => ({
      layer: String(properties?.layer ?? '').trim().slice(0, 60),
      marker: this.validateMarker({ ...properties, name: String(properties?.name || 'Unnamed place').slice(0, 60), lon: geometry.coordinates[0], lat: geometry.coordinates[1], layerId: null }),
    }))
    const layerIds = new Map(data.layers.map((layer) => [layer.name, layer.id]))
    for (const { layer, marker } of parsed) {
      if (layer && !layerIds.has(layer)) layerIds.set(layer, this.createLayer({ name: layer }).id)
      data.markers.push({ id: uid('mark'), ...marker, layerId: layerIds.get(layer) || null, createdAt: nowIso() })
    }
    this.store.scheduleSave()
    return { imported: parsed.length, skipped: features.length - points.length }
  }

  data() {
    return this.#ensureShape()
  }

  registerJobs() {
    this.jobs.register('maps.world', (job, ctx) => this.#runWorld(job, ctx), { resumable: true })
    this.jobs.register('maps.region', (job, ctx) => this.#runRegion(job, ctx), { resumable: true })
  }

  threads() {
    if (this.config.mapThreads > 0) return Math.min(this.config.mapThreads, 8)
    const profile = typeof this.profile === 'function' ? this.profile() : this.profile
    return profile === 'pi3' ? 1 : 2
  }

  // ── Status ─────────────────────────────────────────────────────────────────

  async status() {
    await ensureDir(this.mapsDir())
    const data = this.data()
    const fileInfo = async (filename) => {
      try {
        const stat = await fs.stat(path.join(this.mapsDir(), filename))
        return { sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() }
      } catch {
        return null
      }
    }
    const worldDef = this.catalog.maps.world
    const worldFile = await fileInfo(worldDef.filename)
    const world = {
      ...worldDef,
      file: worldFile,
      installed: Boolean(worldFile),
      record: data.world || null,
    }
    const regions = []
    for (const region of this.regions()) {
      const info = await fileInfo(`${region.id}.pmtiles`)
      regions.push({
        ...region,
        groupName: (this.catalog.maps.groups || []).find((group) => group.id === region.group)?.name || (region.custom ? 'Your maps' : region.group),
        file: info,
        installed: Boolean(info),
        record: data.regions[region.id] || null,
        downloading: Boolean(this.jobs.findActive('maps.region', (job) => job.meta?.regionId === region.id)),
      })
    }
    const activeWorld = this.jobs.findActive('maps.world')
    const totalBytes = [...(worldFile ? [worldFile.sizeBytes] : []), ...regions.filter((region) => region.file).map((region) => region.file.sizeBytes)]
      .reduce((sum, value) => sum + value, 0)
    return {
      world: { ...world, downloading: Boolean(activeWorld) },
      regions,
      groups: [...(this.catalog.maps.groups || []), ...(data.areas.length ? [{ id: 'custom', name: 'Your maps' }] : [])],
      countries: this.catalog.countries,
      layers: data.layers,
      markers: data.markers,
      installedRegions: regions.filter((region) => region.installed).length,
      totalBytes,
      threads: this.threads(),
      toolsReady: null,
    }
  }

  async listFiles() {
    const files = []
    const worldDef = this.catalog.maps.world
    for (const name of [worldDef.filename, ...this.regions().map((region) => `${region.id}.pmtiles`)]) {
      try {
        const stat = await fs.stat(path.join(this.mapsDir(), name))
        if (stat.isFile()) files.push({ filename: name, sizeBytes: stat.size })
      } catch {
        // not installed
      }
    }
    return files
  }

  // ── Source discovery ───────────────────────────────────────────────────────

  async fetchLatestBuild() {
    let response
    try {
      response = await fetchWithTimeout(this.config.protomapsBuildsUrl, { headers: { Accept: 'application/json' } }, 20_000, this.fetch)
    } catch (error) {
      throw httpError(502, 'protomaps_unreachable', `Could not reach the Protomaps build list. (${error.message})`)
    }
    if (!response.ok) throw httpError(502, 'protomaps_error', `The Protomaps build list returned HTTP ${response.status}.`)
    let builds
    try {
      builds = await response.json()
    } catch {
      throw httpError(502, 'protomaps_error', 'The Protomaps build list was not valid JSON.')
    }
    if (!Array.isArray(builds)) builds = builds?.builds || []
    const candidates = builds
      .filter((build) => build && typeof build.key === 'string' && /^[A-Za-z0-9._-]+\.pmtiles$/.test(build.key))
      .sort((a, b) => String(b.uploaded || b.key).localeCompare(String(a.uploaded || a.key)))
    if (!candidates.length) throw httpError(502, 'protomaps_empty', 'The Protomaps build list did not contain any builds.')
    const latest = candidates[0]
    return {
      key: latest.key,
      uploaded: latest.uploaded || null,
      sizeBytes: latest.size || null,
      url: `${this.config.protomapsBuildBaseUrl.replace(/\/+$/, '')}/${latest.key}`,
    }
  }

  // ── Install / remove ───────────────────────────────────────────────────────

  async installWorld() {
    if (this.jobs.findActive('maps.world')) throw httpError(409, 'already_running', 'The world overview map is already being prepared.')
    try {
      await fs.access(path.join(this.mapsDir(), this.catalog.maps.world.filename))
      throw httpError(409, 'already_installed', 'The world overview map is already installed.')
    } catch (error) {
      if (error?.status === 409) throw error
    }
    return this.jobs.publicJob(this.jobs.create({
      type: 'maps.world',
      title: 'Preparing world overview map',
      meta: {},
    }))
  }

  async installRegion(regionId) {
    const region = this.region(regionId)
    if (!region) throw httpError(404, 'region_not_found', 'That map region does not exist.')
    if (this.jobs.findActive('maps.region', (job) => job.meta?.regionId === regionId)) {
      throw httpError(409, 'already_running', `${region.name} is already being prepared.`)
    }
    try {
      await fs.access(path.join(this.mapsDir(), `${region.id}.pmtiles`))
      throw httpError(409, 'already_installed', `${region.name} is already installed.`)
    } catch (error) {
      if (error?.status === 409) throw error
    }
    return this.jobs.publicJob(this.jobs.create({
      type: 'maps.region',
      title: `Preparing map: ${region.name}`,
      meta: { regionId: region.id, regionName: region.name, maxzoom: region.maxzoom },
      totalBytes: 0,
    }))
  }

  async removeMap(key) {
    if (key === 'world') {
      if (this.jobs.findActive('maps.world')) throw httpError(409, 'job_active', 'Wait for the world map job to finish or cancel it first.')
      const filename = this.catalog.maps.world.filename
      await fs.rm(path.join(this.mapsDir(), filename), { force: true })
      delete this.data().world
      this.data().world = null
      this.store.scheduleSave()
      return { removed: true, key: 'world' }
    }
    const region = this.region(key)
    if (!region) throw httpError(404, 'region_not_found', 'That map region does not exist.')
    if (this.jobs.findActive('maps.region', (job) => job.meta?.regionId === key)) {
      throw httpError(409, 'job_active', 'Wait for the region job to finish or cancel it first.')
    }
    await fs.rm(path.join(this.mapsDir(), `${region.id}.pmtiles`), { force: true })
    delete this.data().regions[key]
    if (region.custom) this.data().areas = this.data().areas.filter((area) => area.id !== key)
    this.store.scheduleSave()
    return { removed: true, key }
  }

  // ── Markers ────────────────────────────────────────────────────────────────

  validateMarker(payload, existing = {}) {
    const merged = { ...existing, ...payload }
    const name = String(merged.name ?? '').trim()
    if (name.length < 1 || name.length > 60) throw httpError(400, 'invalid_name', 'Marker name must be between 1 and 60 characters.')
    const lat = Number(merged.lat)
    const lon = Number(merged.lon)
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw httpError(400, 'invalid_coordinates', 'Latitude must be between -90 and 90.')
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw httpError(400, 'invalid_coordinates', 'Longitude must be between -180 and 180.')
    const description = String(merged.description ?? '').trim().slice(0, 400)
    const color = HEX_COLOR.test(String(merged.color || '')) ? merged.color : '#f0a63a'
    const icon = MARKER_ICONS.has(merged.icon) ? merged.icon : 'pin'
    const layerId = merged.layerId ? this.#layer(String(merged.layerId)).id : null
    return { name, description, lat, lon, color, icon, layerId }
  }

  async createMarker(payload) {
    const marker = { id: uid('mark'), ...this.validateMarker(payload), createdAt: nowIso() }
    const markers = this.data().markers
    if (markers.length >= MAX_MARKERS) throw httpError(409, 'too_many_markers', `You can save up to ${MAX_MARKERS} markers.`)
    markers.push(marker)
    this.store.scheduleSave()
    return marker
  }

  async updateMarker(id, payload) {
    const markers = this.data().markers
    const index = markers.findIndex((marker) => marker.id === id)
    if (index < 0) throw httpError(404, 'marker_not_found', 'That marker does not exist.')
    markers[index] = { ...markers[index], ...this.validateMarker(payload, markers[index]), updatedAt: nowIso() }
    this.store.scheduleSave()
    return markers[index]
  }

  async deleteMarker(id) {
    const markers = this.data().markers
    const index = markers.findIndex((marker) => marker.id === id)
    if (index < 0) throw httpError(404, 'marker_not_found', 'That marker does not exist.')
    markers.splice(index, 1)
    this.store.scheduleSave()
    return { removed: true, id }
  }

  // ── File lookup + style ────────────────────────────────────────────────────

  resolveTileFile(filename) {
    if (!this.isKnownFile(filename)) {
      throw httpError(404, 'map_not_found', 'That map file is not part of the catalog.')
    }
    return path.join(this.mapsDir(), filename)
  }

  // ── Job handlers ───────────────────────────────────────────────────────────

  async #runExtract(ctx, sourceUrl, destPath, extraArgs, label, estimateMb = 0) {
    const partPath = `${destPath}.part`
    await ensureDir(path.dirname(destPath))
    await fs.rm(partPath, { force: true })
    await assertFreeSpace(path.dirname(destPath), estimateMb * 1024 * 1024, label)
    const args = ['extract', sourceUrl, partPath, ...extraArgs]
    let lastLine = ''
    try {
      await this.exec(this.config.pmtilesBin, args, {
        signal: ctx.signal,
        onLine: (line) => {
          const text = truncate(line.replace(/^\d+:\s*/, ''), 110)
          if (text && text !== lastLine) {
            lastLine = text
            ctx.progress({ message: text })
          }
        },
      })
    } catch (error) {
      await fs.rm(partPath, { force: true }).catch(() => {})
      if (error?.code === 'ENOENT') {
        throw new Error('The pmtiles tool is not installed in this environment.')
      }
      throw new Error(`${label} failed: ${error.message}`)
    }
    const stat = await fs.stat(partPath).catch(() => null)
    if (!stat || stat.size < 1024) {
      await fs.rm(partPath, { force: true }).catch(() => {})
      throw new Error(`${label} produced an empty map file.`)
    }
    await fs.rm(destPath, { force: true })
    await fs.rename(partPath, destPath)
    return stat.size
  }

  async #runWorld(job, ctx) {
    ctx.progress({ message: 'Finding the newest Protomaps build…' })
    const build = await this.fetchLatestBuild()
    const dest = path.join(this.mapsDir(), this.catalog.maps.world.filename)
    const sizeBytes = await this.#runExtract(
      ctx,
      build.url,
      dest,
      [`--maxzoom=${this.catalog.maps.world.maxzoom}`, `--download-threads=${this.threads()}`],
      'World map',
      this.catalog.maps.world.sizeEstimateMb,
    )
    this.data().world = {
      source: build.key,
      sourceUrl: build.url,
      builtAt: build.uploaded,
      sizeBytes,
      installedAt: nowIso(),
    }
    this.store.scheduleSave()
    this.logger?.info('World overview map installed.', { sizeBytes, source: build.key })
    return { message: 'World overview map is ready', totalBytes: sizeBytes, meta: { source: build.key, sizeBytes } }
  }

  async #runRegion(job, ctx) {
    const regionId = job.meta?.regionId
    const region = this.region(regionId)
    if (!region) throw new Error('The map region is no longer in the catalog.')
    const dest = path.join(this.mapsDir(), `${region.id}.pmtiles`)
    if (region.url) {
      await ensureDir(this.mapsDir())
      const sizeBytes = await this.#downloadMap(region, dest, ctx)
      this.data().regions[region.id] = { source: region.url, sizeBytes, installedAt: nowIso(), bbox: region.bbox, maxzoom: region.maxzoom }
      this.store.scheduleSave()
      return { message: `${region.name} is ready`, totalBytes: sizeBytes }
    }
    ctx.progress({ message: 'Finding the newest Protomaps build…' })
    const build = await this.fetchLatestBuild()
    const sizeBytes = await this.#runExtract(
      ctx,
      build.url,
      dest,
      [
        `--bbox=${region.bbox.join(',')}`,
        `--maxzoom=${region.maxzoom}`,
        `--download-threads=${this.threads()}`,
      ],
      region.name,
      region.sizeEstimateMb,
    )
    this.data().regions[region.id] = {
      source: build.key,
      sourceUrl: build.url,
      builtAt: build.uploaded,
      sizeBytes,
      installedAt: nowIso(),
      bbox: region.bbox,
      maxzoom: region.maxzoom,
    }
    this.store.scheduleSave()
    this.logger?.info('Map region installed.', { region: region.id, sizeBytes, source: build.key })
    return { message: `${region.name} is ready`, totalBytes: sizeBytes, meta: { regionId: region.id, source: build.key, sizeBytes } }
  }
}
