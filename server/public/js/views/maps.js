import { esc, fmtBytes, fmtMb, icon, toast, openModal, confirmDialog } from '../ui.js'
import { mapExtras } from './map-extras.js'

const MAPLIBRE_JS = '/vendor/maplibre-gl.js'
const PMTILES_JS = '/vendor/pmtiles.js'
const MARKER_ICONS = ['pin', 'camp', 'water', 'medical', 'food', 'shelter', 'radio', 'warning', 'star']

let assetsPromise = null
let protocolRegistered = false

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-beacon-src="${src}"]`)
    if (existing) {
      if (existing.dataset.loaded === '1') return resolve()
      existing.addEventListener('load', () => resolve(), { once: true })
      existing.addEventListener('error', () => reject(new Error(`Could not load ${src}.`)), { once: true })
      return
    }
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.dataset.beaconSrc = src
    script.addEventListener('load', () => {
      script.dataset.loaded = '1'
      resolve()
    }, { once: true })
    script.addEventListener('error', () => {
      script.remove()
      reject(new Error(`Could not load ${src}.`))
    }, { once: true })
    document.head.appendChild(script)
  })
}

function loadMapAssets() {
  if (!assetsPromise) {
    assetsPromise = (async () => {
      await loadScript(MAPLIBRE_JS)
      await loadScript(PMTILES_JS)
      if (!window.maplibregl || !window.pmtiles) throw new Error('The map libraries did not initialize.')
      if (!protocolRegistered) {
        const protocol = new window.pmtiles.Protocol()
        window.maplibregl.addProtocol('pmtiles', protocol.tile)
        protocolRegistered = true
      }
    })()
    assetsPromise.catch(() => {
      assetsPromise = null
    })
  }
  return assetsPromise
}

function bboxCenter(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return { lng: 0, lat: 20 }
  return { lng: (bbox[0] + bbox[2]) / 2, lat: (bbox[1] + bbox[3]) / 2 }
}

function bboxBounds(bbox) {
  return [[bbox[0], bbox[1]], [bbox[2], bbox[3]]]
}

function jobPercent(job) {
  if (job.totalBytes) return Math.max(0, Math.min(100, Math.round((Number(job.bytes || 0) / job.totalBytes) * 100)))
  return Math.max(0, Math.min(100, Math.round(Number(job.progress || 0))))
}

const MARKER_LIMIT = 2000

export async function render(container, ctx) {
  const { api } = ctx
  let status = null
  let statusError = null
  let map = null
  let mapFile = null
  let mapTheme = null
  let mapReady = false
  let mapError = null
  let mapLoading = false
  let mapSeq = 0
  let popup = null
  let selectedFile = null
  let panelTab = 'maps'
  let picking = false
  let selectedMarkerId = null
  let regionGroup = 'all'
  let lastSnapshot = ''
  let polling = false
  let fitBbox = null

  function installedFiles() {
    const files = []
    if (status?.world?.installed) {
      files.push({ filename: status.world.filename, label: 'World overview', kind: 'world', maxzoom: status.world.maxzoom })
    }
    for (const region of status?.regions || []) {
      if (region.installed) files.push({ filename: `${region.id}.pmtiles`, label: region.name, kind: 'region', region, maxzoom: region.maxzoom })
    }
    return files
  }

  function worldInstalled() {
    return Boolean(status?.world?.installed)
  }

  function findRegion(id) {
    return (status?.regions || []).find((region) => region.id === id) || null
  }

  function markerList() {
    return status?.markers || []
  }

  function snapshot() {
    if (!status) return ''
    return JSON.stringify({
      world: [status.world?.installed, status.world?.downloading, status.world?.file?.sizeBytes],
      regions: (status.regions || []).map((region) => [region.id, region.installed, region.downloading, region.file?.sizeBytes]),
      markers: markerList().map((marker) => [marker.id, marker.name, marker.description, marker.lat, marker.lon, marker.color, marker.icon, marker.layerId, marker.updatedAt]),
      layers: status.layers,
    })
  }

  async function loadStatus() {
    status = await api('/api/maps/status')
    statusError = null
    lastSnapshot = snapshot()
  }

  try {
    await loadStatus()
  } catch (error) {
    if (!ctx.isActive()) return
    container.innerHTML = `<div class="card"><h3>Offline Maps unavailable</h3><p class="muted">${esc(error.message)}</p></div>`
    return
  }
  if (!ctx.isActive()) return

  const extras = mapExtras(container, ctx, {
    getMap: () => (mapReady ? map : null),
    getStatus: () => status,
    reload,
    drawPanel: () => drawPanel(),
    updateMarkers: () => updateMarkerSource(),
    locateMarker: (marker) => {
      panelTab = 'markers'
      locateMarker(marker)
    },
  })

  // ── Map lifecycle ────────────────────────────────────────────────────────

  function markerGeoJson() {
    return {
      type: 'FeatureCollection',
      features: markerList().filter(extras.visible).map((marker) => ({
        type: 'Feature',
        id: marker.id,
        geometry: { type: 'Point', coordinates: [Number(marker.lon), Number(marker.lat)] },
        properties: {
          id: marker.id,
          name: marker.name,
          description: marker.description || '',
          color: /^#[0-9a-fA-F]{6}$/.test(marker.color || '') ? marker.color : '#f0a63a',
          icon: marker.icon || 'pin',
        },
      })),
    }
  }

  function updateMarkerSource() {
    if (!map) return
    try {
      const source = map.getSource('beacon-markers')
      if (source) source.setData(markerGeoJson())
      else if (mapReady) ensureMarkerLayers()
    } catch {
      // Style is reloading; layers are added again on load.
    }
  }

  function popupFor(marker) {
    if (!map) return
    try {
      popup?.remove()
    } catch {
      // ignore
    }
    const node = document.createElement('div')
    node.style.maxWidth = '240px'
    const title = document.createElement('strong')
    title.textContent = marker.name
    const coords = document.createElement('div')
    coords.className = 'mono'
    coords.style.fontSize = '11.5px'
    coords.style.color = '#5c6f7f'
    coords.style.marginTop = '2px'
    coords.textContent = `${Number(marker.lat).toFixed(4)}, ${Number(marker.lon).toFixed(4)}`
    node.append(title, coords)
    if (marker.description) {
      const body = document.createElement('div')
      body.style.marginTop = '5px'
      body.style.fontSize = '13px'
      body.textContent = marker.description
      node.append(body)
    }
    popup = new window.maplibregl.Popup({ offset: 14, closeButton: true, maxWidth: '260px' })
      .setLngLat([Number(marker.lon), Number(marker.lat)])
      .setDOMContent(node)
      .addTo(map)
  }

  function ensureMarkerLayers() {
    if (!map || !mapReady) return
    try {
      if (map.getSource('beacon-markers')) {
        updateMarkerSource()
        return
      }
      map.addSource('beacon-markers', { type: 'geojson', data: markerGeoJson() })
      map.addLayer({
        id: 'beacon-markers-halo',
        type: 'circle',
        source: 'beacon-markers',
        paint: { 'circle-radius': 13, 'circle-color': ['get', 'color'], 'circle-opacity': 0.22 },
      })
      map.addLayer({
        id: 'beacon-markers',
        type: 'circle',
        source: 'beacon-markers',
        paint: {
          'circle-radius': 7.5,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      })
      map.on('click', 'beacon-markers', (event) => {
        const feature = event.features?.[0]
        if (!feature) return
        event.preventDefault?.()
        const marker = markerList().find((entry) => entry.id === feature.properties.id)
        if (!marker) return
        selectedMarkerId = marker.id
        popupFor(marker)
        panelTab = 'markers'
        drawPanel()
      })
      map.on('mouseenter', 'beacon-markers', () => {
        if (map && !picking) map.getCanvas().style.cursor = 'pointer'
      })
      map.on('mouseleave', 'beacon-markers', () => {
        if (map && !picking) map.getCanvas().style.cursor = ''
      })
    } catch {
      // The style may still be settling; try again once it has loaded.
    }
  }

  function destroyMap() {
    mapSeq += 1
    try {
      popup?.remove()
    } catch {
      // ignore
    }
    popup = null
    if (map) {
      try {
        map.remove()
      } catch {
        // ignore
      }
    }
    map = null
    mapReady = false
    mapFile = null
    mapTheme = null
    mapLoading = false
  }

  async function ensureMap() {
    const files = installedFiles()
    if (!files.length) {
      destroyMap()
      mapError = null
      return
    }
    if (!files.some((file) => file.filename === selectedFile)) selectedFile = files[0].filename
    const theme = ctx.state.theme === 'light' ? 'light' : 'dark'
    if (map && mapFile === selectedFile && mapTheme === theme) {
      updateMarkerSource()
      return
    }
    const sameFile = Boolean(map && mapFile === selectedFile)
    const saved = sameFile ? { center: map.getCenter(), zoom: map.getZoom() } : null
    const seq = ++mapSeq
    mapLoading = true
    mapError = null
    drawEmpty()
    drawOverlay()
    try {
      await loadMapAssets()
    } catch (error) {
      if (seq !== mapSeq) return
      mapLoading = false
      mapError = error.message
      destroyMap()
      drawAll()
      return
    }
    if (seq !== mapSeq || !ctx.isActive()) return
    let style
    try {
      style = await api(`/api/maps/style/${theme}?file=${encodeURIComponent(selectedFile)}`)
    } catch (error) {
      if (seq !== mapSeq) return
      mapLoading = false
      mapError = error.message
      destroyMap()
      drawAll()
      return
    }
    if (seq !== mapSeq || !ctx.isActive()) return

    // Replace any previous map only after the new style is ready.
    try {
      popup?.remove()
    } catch {
      // ignore
    }
    popup = null
    if (map) {
      try {
        map.remove()
      } catch {
        // ignore
      }
    }
    map = null
    mapReady = false

    const file = files.find((entry) => entry.filename === selectedFile)
    const region = file?.kind === 'region' ? file.region : null
    let center = [-20, 24]
    let zoom = 1.35
    fitBbox = null
    if (saved) {
      center = [saved.center.lng, saved.center.lat]
      zoom = saved.zoom
    } else if (region) {
      center = [bboxCenter(region.bbox).lng, bboxCenter(region.bbox).lat]
      zoom = 5
      fitBbox = region.bbox
    }
    const canvas = container.querySelector('#map-canvas')
    if (!canvas) return
    let instance = null
    try {
      instance = new window.maplibregl.Map({
        container: canvas,
        style,
        center,
        zoom,
        minZoom: 0.8,
        maxZoom: Math.min(16, Math.max(6, Number(file?.maxzoom || 14) + 1.5)),
        dragRotate: false,
        attributionControl: { compact: true },
      })
    } catch (error) {
      mapLoading = false
      mapError = error.message
      drawAll()
      return
    }
    map = instance
    mapFile = selectedFile
    mapTheme = theme
    mapLoading = false
    try {
      map.addControl(new window.maplibregl.NavigationControl({ showCompass: false }), 'bottom-right')
      map.addControl(new window.maplibregl.ScaleControl({ maxWidth: 110, unit: 'metric' }), 'bottom-left')
    } catch {
      // controls are optional
    }
    map.on('load', () => {
      if (map !== instance) return
      mapReady = true
      ensureMarkerLayers()
      if (fitBbox) {
        try {
          map.fitBounds(bboxBounds(fitBbox), { padding: 36, duration: 0, maxZoom: 11 })
        } catch {
          // ignore
        }
        fitBbox = null
      }
      drawAll()
      extras.openRequested()
    })
    map.on('click', (event) => {
      if (map !== instance) return
      if (!picking || event.defaultPrevented) return
      picking = false
      updatePickCursor()
      const coords = { lat: event.lngLat.lat, lon: event.lngLat.lng }
      openMarkerDialog(null, coords)
      drawOverlay()
      drawPanel()
    })
    map.on('error', (event) => {
      if (map !== instance) return
      const message = event?.error?.message
      if (message && /style|glyph|sprite|layers\[|sources/i.test(message) && !mapReady) {
        mapError = message
        drawEmpty()
      }
    })
    drawAll()
  }

  function syncMap() {
    const files = installedFiles()
    if (!files.length) {
      destroyMap()
      drawAll()
      return
    }
    if (!files.some((file) => file.filename === selectedFile)) selectedFile = files[0].filename
    ensureMap().catch((error) => {
      mapError = error.message
      drawAll()
    })
  }

  function updatePickCursor() {
    if (!map) return
    try {
      map.getCanvas().style.cursor = picking ? 'crosshair' : ''
    } catch {
      // ignore
    }
  }

  function locateRegion(region) {
    if (!map) return
    if (worldInstalled() || selectedFile === `${region.id}.pmtiles`) {
      try {
        map.fitBounds(bboxBounds(region.bbox), { padding: 36, duration: 700, maxZoom: 11 })
      } catch {
        // ignore
      }
    } else {
      selectedFile = `${region.id}.pmtiles`
      drawOverlay()
      syncMap()
    }
  }

  function locateMarker(marker) {
    if (!map) return
    try {
      map.flyTo({ center: [Number(marker.lon), Number(marker.lat)], zoom: Math.max(map.getZoom(), 9), essential: false })
    } catch {
      // ignore
    }
    selectedMarkerId = marker.id
    popupFor(marker)
    drawPanel()
  }

  // ── Marker dialog ────────────────────────────────────────────────────────

  function openMarkerDialog(marker, coords) {
    const editing = Boolean(marker)
    const lat = editing ? marker.lat : Number((coords?.lat ?? 0).toFixed(5))
    const lon = editing ? marker.lon : Number((coords?.lon ?? 0).toFixed(5))
    const color = marker?.color || '#f0a63a'
    const iconName = marker?.icon || 'pin'
    let modal = null
    const body = `
      <div class="form-grid">
        <div class="field span-2"><label for="mk-name">Name</label><input id="mk-name" type="text" maxlength="60" placeholder="e.g. Village clinic" value="${esc(marker?.name || '')}" required></div>
        <div class="field span-2"><label for="mk-desc">Description <span class="muted">(optional)</span></label><textarea id="mk-desc" rows="2" maxlength="400" placeholder="What should people know about this place?">${esc(marker?.description || '')}</textarea></div>
        <div class="field"><label for="mk-icon">Category</label><select id="mk-icon">${MARKER_ICONS.map((name) => `<option value="${esc(name)}"${name === iconName ? ' selected' : ''}>${esc(name[0].toUpperCase() + name.slice(1))}</option>`).join('')}</select></div>
        <div class="field"><label for="mk-color">Color</label><input id="mk-color" type="color" value="${esc(color)}" style="height:40px;padding:3px"></div>
        <div class="field"><label for="mk-lat">Latitude</label><input id="mk-lat" type="number" step="0.00001" min="-90" max="90" value="${esc(String(lat))}"></div>
        <div class="field"><label for="mk-lon">Longitude</label><input id="mk-lon" type="number" step="0.00001" min="-180" max="180" value="${esc(String(lon))}"></div>
        ${extras.layerSelect(marker)}
      </div>
      <p class="small muted" style="margin:10px 0 0">${editing ? 'Move the marker by editing the coordinates or place a new one from the map.' : 'Tip: click “Add marker” above the map, then click the location to fill the coordinates automatically.'}</p>`
    const save = async () => {
      const get = (id) => modal?.dialog.querySelector(`#${id}`)?.value ?? ''
      const payload = {
        name: get('mk-name').trim(),
        description: get('mk-desc').trim(),
        icon: get('mk-icon'),
        color: get('mk-color') || '#f0a63a',
        layerId: get('mk-layer') || null,
        lat: Number(get('mk-lat')),
        lon: Number(get('mk-lon')),
      }
      try {
        let saved
        if (editing) saved = await api(`/api/maps/markers/${encodeURIComponent(marker.id)}`, { method: 'PUT', body: payload })
        else saved = await api('/api/maps/markers', { method: 'POST', body: payload })
        modal?.close()
        toast(editing ? 'Marker updated.' : 'Marker saved.')
        await reload(false)
        if (saved && map) {
          selectedMarkerId = saved.id
          panelTab = 'markers'
          popupFor(saved)
          drawPanel()
        }
      } catch (error) {
        toast(error.message, 'err')
      }
    }
    modal = openModal({
      title: editing ? 'Edit marker' : 'New marker',
      wide: true,
      body,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        { label: editing ? 'Save marker' : 'Add marker', kind: 'primary', close: false, onClick: save },
      ],
    })
    modal.dialog.querySelector('#mk-name')?.focus()
  }

  // ── Rendering zones ──────────────────────────────────────────────────────

  function drawStats() {
    const host = container.querySelector('#maps-stats')
    if (!host || !status) return
    const installedCount = installedFiles().length
    const regions = status.regions || []
    host.innerHTML = `
      <div class="stat"><span class="stat-label">Maps installed</span><span class="stat-value">${installedCount}</span><span class="stat-sub">${status.world?.installed ? 'World overview on disk' : 'World overview not installed'}</span></div>
      <div class="stat"><span class="stat-label">Regions</span><span class="stat-value">${Number(status.installedRegions || 0)}<span class="muted" style="font-size:15px;font-weight:500"> / ${regions.length}</span></span><span class="stat-sub">${regions.filter((region) => region.downloading).length} preparing now</span></div>
      <div class="stat"><span class="stat-label">Saved markers</span><span class="stat-value">${markerList().length}</span><span class="stat-sub">Places you pinned on the map</span></div>
      <div class="stat"><span class="stat-label">Map data on disk</span><span class="stat-value" style="font-size:20px">${esc(fmtBytes(status.totalBytes || 0))}</span><span class="stat-sub">${esc(String(status.threads || 1))} download thread${Number(status.threads || 1) === 1 ? '' : 's'} on this profile</span></div>`
  }

  function drawOverlay() {
    const host = container.querySelector('#map-overlay')
    if (!host) return
    const files = installedFiles()
    const chunks = []
    if (files.length > 1) {
      chunks.push(`<div class="segmented" role="group" aria-label="Map layer">${files.map((file) => `<button type="button" class="${file.filename === selectedFile ? 'active' : ''}" data-map-action="select-file" data-file="${esc(file.filename)}">${esc(file.label)}</button>`).join('')}</div>`)
    }
    if (picking) {
      chunks.push(`<span class="chip amber">${icon('map-pin')} Click the map to place the marker</span><button type="button" class="btn small" data-map-action="cancel-pick">Cancel</button>`)
    } else if (map && mapReady) {
      chunks.push(`<button type="button" class="btn small primary" data-map-action="pick-marker" ${markerList().length >= MARKER_LIMIT ? 'disabled' : ''}>${icon('plus')} Add marker</button>`)
    }
    host.innerHTML = chunks.join('')
  }

  function drawEmpty() {
    const host = container.querySelector('#map-empty')
    if (!host) return
    const files = installedFiles()
    if (map && !mapError) {
      host.hidden = true
      host.innerHTML = ''
      return
    }
    host.hidden = false
    if (mapError) {
      host.innerHTML = `${icon('alert')}<strong style="color:#e8f0f6">The map could not be displayed</strong><span style="max-width:46ch">${esc(mapError)}</span><div class="row" style="margin-top:6px"><button type="button" class="btn small primary" data-map-action="retry-map">${icon('refresh')} Try again</button></div>`
      return
    }
    if (!files.length) {
      host.innerHTML = `${icon('globe')}<strong style="color:#e8f0f6">No map installed yet</strong><span style="max-width:44ch">Start with the small world overview, then add the regions you need for street-level detail.</span><div class="row" style="margin-top:6px"><button type="button" class="btn small primary" data-map-action="install-world" ${status?.world?.downloading ? 'disabled' : ''}>${icon('download')} ${status?.world?.downloading ? 'Preparing world map…' : 'Install world overview'}</button></div>`
      return
    }
    host.innerHTML = `<span class="spinner lg" aria-hidden="true"></span><strong style="color:#e8f0f6">Preparing map view…</strong><span>Loading styles for ${esc(files.find((file) => file.filename === selectedFile)?.label || 'your map')}.</span>`
  }

  function worldSectionHtml() {
    const world = status.world || {}
    const installed = Boolean(world.installed)
    const downloading = Boolean(world.downloading)
    return `<section class="card">
      <div class="card-head">
        <h3>${icon('globe')} ${esc(world.title || 'World overview')}</h3>
        ${downloading ? '<span class="status installing"><span class="dot"></span>Preparing</span>' : installed ? '<span class="status running"><span class="dot"></span>Installed</span>' : '<span class="status"><span class="dot"></span>Not installed</span>'}
      </div>
      <p class="small muted" style="margin-bottom:10px">${esc(world.description || '')}</p>
      <div class="chips">
        <span class="chip">${esc(fmtMb(world.sizeEstimateMb))} estimated</span>
        <span class="chip">Zoom 0–${esc(String(world.maxzoom ?? 4))}</span>
        ${world.file ? `<span class="chip ok mono">${esc(fmtBytes(world.file.sizeBytes))} on disk</span>` : ''}
      </div>
      ${world.file?.modifiedAt ? `<p class="small muted" style="margin:8px 0 0">Prepared ${esc(new Date(world.file.modifiedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }))}</p>` : ''}
      <div class="row mt">
        ${installed
          ? `${map && selectedFile !== world.filename ? `<button type="button" class="btn small" data-map-action="select-file" data-file="${esc(world.filename)}">${icon('eye')} Show on map</button>` : ''}
             <button type="button" class="btn small danger" data-map-action="remove-world" ${downloading ? 'disabled' : ''}>${icon('trash')} Remove</button>`
          : downloading
            ? `<a class="btn small" href="#/jobs">${icon('jobs')} Follow progress in Jobs</a>`
            : `<button type="button" class="btn small primary" data-map-action="install-world">${icon('download')} Install world overview</button>`}
      </div>
      ${downloading ? '<p class="small muted" style="margin:10px 0 0">The map is being extracted from the newest Protomaps build. You can keep using Beacon while it runs.</p>' : ''}
    </section>`
  }

  function regionRowHtml(region) {
    const installed = Boolean(region.installed)
    const downloading = Boolean(region.downloading)
    const isShown = installed && selectedFile === `${region.id}.pmtiles`
    return `<div class="region-row"${isShown ? ' style="background:color-mix(in srgb, var(--teal-500) 8%, transparent);border-radius:9px"' : ''}>
      <div class="list-main">
        <div class="list-title">${esc(region.name)} ${isShown ? '<span class="chip teal">Showing</span>' : ''}</div>
        <div class="list-sub">${esc(region.groupName || region.group || '')} · zoom 0–${esc(String(region.maxzoom))} · ~${esc(fmtMb(region.sizeEstimateMb))}${region.file ? ` · ${esc(fmtBytes(region.file.sizeBytes))} on disk` : ''}</div>
      </div>
      <div class="list-actions">
        ${downloading
          ? '<span class="status installing"><span class="dot"></span>Preparing</span>'
          : installed
            ? `${map ? `<button type="button" class="btn small" data-map-action="locate-region" data-id="${esc(region.id)}">${icon('map-pin')} Locate</button>` : ''}
               <button type="button" class="btn small danger" data-map-action="remove-region" data-id="${esc(region.id)}">${icon('trash')} Remove</button>`
            : `<button type="button" class="btn small primary" data-map-action="install-region" data-id="${esc(region.id)}">${icon('download')} Install</button>`}
      </div>
    </div>`
  }

  function mapsTabHtml() {
    const groups = status.groups || []
    const regions = (status.regions || []).filter((region) => regionGroup === 'all' || region.group === regionGroup)
    const installedFirst = [...regions].sort((a, b) => Number(Boolean(b.installed)) - Number(Boolean(a.installed)) || Number(Boolean(b.downloading)) - Number(Boolean(a.downloading)))
    return `${worldSectionHtml()}${extras.customHtml()}
      <section class="card">
        <div class="card-head">
          <h3>${icon('layers')} Regional maps</h3>
          <select id="region-group" aria-label="Filter regions by area" style="width:auto;max-width:190px">
            <option value="all"${regionGroup === 'all' ? ' selected' : ''}>All areas (${(status.regions || []).length})</option>
            ${groups.map((group) => {
              const count = (status.regions || []).filter((region) => region.group === group.id).length
              return `<option value="${esc(group.id)}"${regionGroup === group.id ? ' selected' : ''}>${esc(group.name)} (${count})</option>`
            }).join('')}
          </select>
        </div>
        <p class="small muted" style="margin-bottom:8px">Each region is extracted at its own maximum zoom to keep file sizes reasonable on small storage cards. Saved regions stay available offline for every user on your network.</p>
        <div style="max-height:430px;overflow-y:auto;padding-right:4px">
          ${installedFirst.length ? installedFirst.map(regionRowHtml).join('') : '<div class="empty" style="border:none"><span>No regions in this area yet.</span></div>'}
        </div>
      </section>`
  }

  function markersTabHtml() {
    const markers = extras.filtered()
    return `<section class="card">
      <div class="card-head">
        <h3>${icon('map-pin')} Saved markers</h3>
        ${map ? `<button type="button" class="btn small primary" data-map-action="picker-toggle" ${markerList().length >= MARKER_LIMIT ? 'disabled' : ''}>${icon(picking ? 'x' : 'plus')} ${picking ? 'Cancel placing' : 'Add marker'}</button>` : ''}
      </div>
      <p class="small muted" style="margin-bottom:10px">${map ? 'Choose “Add marker”, then click the map to place it. Markers are stored with your library data and restored from backups.' : 'Install a map first to place markers. You can still edit or delete markers you saved before.'}</p>
      ${markerList().length ? extras.markerToolsHtml() : ''}
      ${markers.length ? `<div>${markers.map((marker) => {
        const color = /^#[0-9a-fA-F]{6}$/.test(marker.color || '') ? marker.color : '#f0a63a'
        const isSelected = marker.id === selectedMarkerId
        return `<div class="list-item"${isSelected ? ' style="background:color-mix(in srgb, var(--teal-500) 8%, transparent);border-radius:9px"' : ''}>
          <span aria-hidden="true" style="width:14px;height:14px;border-radius:50%;background:${esc(color)};border:2px solid #fff;flex:none;box-shadow:0 0 0 1px var(--line-strong)"></span>
          <div class="list-main">
            <div class="list-title">${esc(marker.name)} <span class="chip">${esc(marker.icon || 'pin')}</span>${extras.layerName(marker) ? ` <span class="chip teal">${esc(extras.layerName(marker))}</span>` : ''}</div>
            <div class="list-sub">${esc(marker.description || 'No description')}</div>
            <div class="list-sub mono">${Number(marker.lat).toFixed(4)}, ${Number(marker.lon).toFixed(4)}</div>
          </div>
          <div class="list-actions">
            ${map ? `<button type="button" class="btn small" data-map-action="locate-marker" data-id="${esc(marker.id)}">${icon('eye')} Show</button>` : ''}
            <button type="button" class="btn small" data-map-action="edit-marker" data-id="${esc(marker.id)}">${icon('edit')} Edit</button>
            <button type="button" class="btn small danger" data-map-action="delete-marker" data-id="${esc(marker.id)}">${icon('trash')} Delete</button>
          </div>
        </div>`
      }).join('')}</div>` : `<div class="empty" style="border:none">${icon('map-pin')}<strong>${markerList().length ? 'No marker matches' : 'No markers yet'}</strong><span>Pin clinics, water points, schools or meeting places so they are easy to find offline.</span></div>`}
    </section>`
  }

  function drawPanel() {
    const host = container.querySelector('#maps-panel')
    if (!host || !status) return
    const toolsNote = status.toolsReady === false
      ? `<div class="notice warn small">${icon('alert')} The <span class="mono">pmtiles</span> tool is not available in this environment, so new maps cannot be prepared right now. ${esc(status.pmtilesBinary || '')}</div>`
      : ''
    host.innerHTML = `
      ${toolsNote}
      <div class="tabs" role="tablist" style="margin-bottom:12px">
        <button class="tab${panelTab === 'maps' ? ' active' : ''}" role="tab" aria-selected="${panelTab === 'maps'}" data-map-action="panel-tab" data-tab="maps" type="button">${icon('globe')} Maps</button>
        <button class="tab${panelTab === 'markers' ? ' active' : ''}" role="tab" aria-selected="${panelTab === 'markers'}" data-map-action="panel-tab" data-tab="markers" type="button">${icon('map-pin')} Markers <span class="muted">(${markerList().length})</span></button>
      </div>
      ${panelTab === 'maps' ? mapsTabHtml() : markersTabHtml()}`
  }

  function drawHint() {
    const host = container.querySelector('#map-hint')
    if (!host) return
    if (picking) {
      host.innerHTML = `${icon('info')} Click anywhere on the map to drop the new marker. Press Escape or choose Cancel to stop.`
      return
    }
    const files = installedFiles()
    if (map && mapReady && files.length) {
      const file = files.find((entry) => entry.filename === selectedFile)
      host.innerHTML = `Showing <strong>${esc(file?.label || selectedFile)}</strong> · ${esc(fmtBytes(file?.region?.file?.sizeBytes || status.world?.file?.sizeBytes || 0))} of map tiles. Map data © OpenStreetMap contributors, Protomaps basemap.`
    } else {
      host.textContent = ''
    }
  }

  function drawAll() {
    if (!ctx.isActive()) return
    drawStats()
    drawOverlay()
    drawEmpty()
    drawPanel()
    drawHint()
  }

  // ── Shell + events ───────────────────────────────────────────────────────

  container.innerHTML = `
    <div class="row between mb">
      <p class="muted" style="margin:0;max-width:72ch">Offline vector maps served straight from this device. Install the world overview for context and the regions you need for street-level detail; they work with no internet connection.</p>
      <div class="row gap-sm">
        <a class="btn small ghost" href="#/jobs">${icon('jobs')} Jobs</a>
      </div>
    </div>
    <div id="maps-stats" class="stats-grid mb"></div>
    <div class="map-layout">
      <div class="stack-sm">
        <div class="map-frame" id="map-frame">
          <div id="map-canvas" style="position:absolute;inset:0"></div>
          <div class="map-overlay" id="map-overlay"></div>
          <div class="map-empty" id="map-empty" hidden></div>
        </div>
        <div id="map-hint" class="small muted"></div>
      </div>
      <div class="stack-sm" id="maps-panel"></div>
    </div>`

  async function reload(showError = true) {
    try {
      status = await api('/api/maps/status')
      statusError = null
    } catch (error) {
      if (showError) toast(error.message, 'err')
      return
    }
    if (!ctx.isActive()) return
    lastSnapshot = snapshot()
    updateMarkerSource()
    drawAll()
    syncMap()
  }

  async function installWorld() {
    try {
      await api('/api/maps/world/install', { method: 'POST' })
      toast('Preparing the world overview map. Progress is shown in Jobs.')
      await reload()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  async function removeWorld() {
    const ok = await confirmDialog({
      title: 'Remove world overview?',
      message: 'The world map file is deleted from disk. Saved markers and regions are kept.',
      confirmLabel: 'Remove',
      danger: true,
    })
    if (!ok) return
    try {
      await api('/api/maps/world', { method: 'DELETE' })
      toast('World overview removed.')
      await reload()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  async function installRegion(id) {
    const region = findRegion(id)
    try {
      await api(`/api/maps/regions/${encodeURIComponent(id)}/install`, { method: 'POST' })
      toast(`Preparing ${region?.name || 'region'}. Progress is shown in Jobs.`)
      await reload()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  async function removeRegion(id) {
    const region = findRegion(id)
    const ok = await confirmDialog({
      title: 'Remove regional map?',
      message: `Delete the ${region?.name || id} map file from disk? You can install it again later.`,
      confirmLabel: 'Remove',
      danger: true,
    })
    if (!ok) return
    try {
      await api(`/api/maps/regions/${encodeURIComponent(id)}`, { method: 'DELETE' })
      toast(`${region?.name || 'Region'} removed.`)
      await reload()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  async function deleteMarker(id) {
    const marker = markerList().find((entry) => entry.id === id)
    const ok = await confirmDialog({
      title: 'Delete marker?',
      message: `Delete “${marker?.name || 'this marker'}”? This cannot be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!ok) return
    try {
      await api(`/api/maps/markers/${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (selectedMarkerId === id) selectedMarkerId = null
      try {
        popup?.remove()
      } catch {
        // ignore
      }
      toast('Marker deleted.')
      await reload()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  async function onClick(event) {
    const target = event.target.closest('[data-map-action]')
    if (!target || !container.contains(target)) return
    const action = target.dataset.mapAction
    if (action === 'panel-tab') {
      panelTab = target.dataset.tab === 'markers' ? 'markers' : 'maps'
      drawPanel()
    } else if (action === 'install-world') {
      target.disabled = true
      await installWorld()
    } else if (action === 'remove-world') {
      await removeWorld()
    } else if (action === 'install-region') {
      target.disabled = true
      await installRegion(target.dataset.id)
    } else if (action === 'remove-region') {
      await removeRegion(target.dataset.id)
    } else if (action === 'locate-region') {
      const region = findRegion(target.dataset.id)
      if (region) {
        panelTab = 'maps'
        locateRegion(region)
      }
    } else if (action === 'select-file') {
      const file = target.dataset.file
      if (file && file !== selectedFile) {
        selectedFile = file
        picking = false
        drawOverlay()
        drawPanel()
        syncMap()
      }
    } else if (action === 'pick-marker' || action === 'picker-toggle') {
      if (!map) {
        toast('Install a map before placing markers.', 'err')
        return
      }
      picking = !picking
      updatePickCursor()
      drawOverlay()
      drawPanel()
      drawHint()
    } else if (action === 'cancel-pick') {
      picking = false
      updatePickCursor()
      drawOverlay()
      drawPanel()
      drawHint()
    } else if (action === 'locate-marker') {
      const marker = markerList().find((entry) => entry.id === target.dataset.id)
      if (marker) locateMarker(marker)
    } else if (action === 'edit-marker') {
      const marker = markerList().find((entry) => entry.id === target.dataset.id)
      if (marker) openMarkerDialog(marker, null)
    } else if (action === 'delete-marker') {
      await deleteMarker(target.dataset.id)
    } else if (action === 'retry-map') {
      mapError = null
      destroyMap()
      drawAll()
      syncMap()
    }
  }

  function onChange(event) {
    if (event.target?.id === 'region-group') {
      regionGroup = event.target.value || 'all'
      drawPanel()
    }
  }

  function onKeydown(event) {
    if (event.key === 'Escape' && picking) {
      picking = false
      updatePickCursor()
      drawOverlay()
      drawPanel()
      drawHint()
    }
  }

  container.addEventListener('click', onClick)
  container.addEventListener('change', onChange)
  window.addEventListener('keydown', onKeydown)

  if (status.markers?.length) selectedMarkerId = null
  drawAll()
  syncMap()

  // ── Background refresh ──────────────────────────────────────────────────

  let intervalCheck = 0

  async function poll() {
    if (polling || !ctx.isActive()) return
    const downloading = Boolean(status?.world?.downloading || (status?.regions || []).some((region) => region.downloading))
    const theme = ctx.state.theme === 'light' ? 'light' : 'dark'
    const themeChanged = Boolean(map && mapTheme && mapTheme !== theme)
    intervalCheck += 1
    if (!downloading && !themeChanged && intervalCheck % 5 !== 0) return
    polling = true
    try {
      const next = await api('/api/maps/status')
      if (!ctx.isActive()) return
      status = next
      const nextSnapshot = snapshot()
      const changed = nextSnapshot !== lastSnapshot
      if (changed) {
        lastSnapshot = nextSnapshot
        updateMarkerSource()
        drawAll()
      }
      if (downloading || themeChanged) syncMap()
    } catch {
      // ignore transient poll errors
    } finally {
      polling = false
    }
  }

  const offTick = ctx.onTick(() => {
    poll()
  })

  return () => {
    container.removeEventListener('click', onClick)
    container.removeEventListener('change', onChange)
    window.removeEventListener('keydown', onKeydown)
    offTick()
    destroyMap()
  }
}
