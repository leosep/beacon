import { saveBlob } from '../api.js'
import { esc, fmtBytes, icon, openModal } from '../ui.js'

/** Your own areas, remote maps, marker layers and place search for the maps page. */
export function mapExtras(container, ctx, { getMap, getStatus, reload, drawPanel, updateMarkers, locateMarker }) {
  const { api, toast, confirmDialog, promptDialog } = ctx
  let search = ''
  let sort = 'recent'
  let layerFilter = 'all'

  const layerOf = (marker) => getStatus().layers?.find((layer) => layer.id === marker.layerId) || null
  const visible = (marker) => layerOf(marker)?.visible !== false

  function filtered() {
    const text = search.trim().toLowerCase()
    const list = (getStatus().markers || []).filter((marker) => (!text || `${marker.name} ${marker.description}`.toLowerCase().includes(text))
      && (layerFilter === 'all' || (marker.layerId || 'none') === layerFilter))
    const by = { name: (a, b) => a.name.localeCompare(b.name), kind: (a, b) => a.icon.localeCompare(b.icon) || a.name.localeCompare(b.name), recent: (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) }
    return list.sort(by[sort])
  }

  function customHtml() {
    return `<section class="card"><div class="card-head"><h3>${icon('plus')} Any country or area</h3></div>
      <p class="small muted">Prepare a map of a whole country, of the area you are looking at, or add a ready-made PMTiles file.</p>
      <div class="row"><button class="btn small primary" type="button" data-map-extra="area">${icon('globe')} New area</button>
      <button class="btn small" type="button" data-map-extra="remote">${icon('link')} From an address</button></div></section>`
  }

  function markerToolsHtml() {
    const layers = getStatus().layers || []
    const count = (id) => (getStatus().markers || []).filter((marker) => (marker.layerId || 'none') === id).length
    return `<details class="card" ${layers.length ? 'open' : ''}><summary><strong>Layers</strong> <span class="muted">${layers.length}</span></summary>
        ${layers.map((layer) => `<div class="list-item"><label class="check grow"><input type="checkbox" data-layer-visible="${esc(layer.id)}" ${layer.visible ? 'checked' : ''}><span>${esc(layer.name)} <span class="muted">(${count(layer.id)})</span></span></label>
          <button class="icon-btn small" type="button" data-map-extra="rename-layer" data-id="${esc(layer.id)}" aria-label="Rename ${esc(layer.name)}">${icon('edit')}</button>
          <button class="icon-btn small danger" type="button" data-map-extra="delete-layer" data-id="${esc(layer.id)}" aria-label="Delete ${esc(layer.name)}">${icon('trash')}</button></div>`).join('')}
        <div class="row mt"><button class="btn small" type="button" data-map-extra="add-layer">${icon('plus')} New layer</button>
          <button class="btn small" type="button" data-map-extra="export">${icon('download')} Export</button>
          <button class="btn small" type="button" data-map-extra="import">${icon('upload')} Import</button><input type="file" id="marker-file" accept=".geojson,.json" hidden></div></details>
      <div class="row gap-sm"><input type="search" id="marker-search" placeholder="Search markers" aria-label="Search markers" value="${esc(search)}" style="flex:1 1 140px">
        <select id="marker-layer" aria-label="Filter by layer" style="width:auto"><option value="all">All layers</option><option value="none" ${layerFilter === 'none' ? 'selected' : ''}>No layer</option>${layers.map((layer) => `<option value="${esc(layer.id)}" ${layerFilter === layer.id ? 'selected' : ''}>${esc(layer.name)}</option>`).join('')}</select>
        <select id="marker-sort" aria-label="Sort markers" style="width:auto">${[['recent', 'Newest'], ['name', 'Name'], ['kind', 'Category']].map(([id, label]) => `<option value="${id}" ${sort === id ? 'selected' : ''}>${label}</option>`).join('')}</select></div>`
  }

  function layerSelect(marker) {
    return `<div class="field span-2"><label for="mk-layer">Layer</label><select id="mk-layer"><option value="">No layer</option>${(getStatus().layers || []).map((layer) => `<option value="${esc(layer.id)}" ${marker?.layerId === layer.id ? 'selected' : ''}>${esc(layer.name)}</option>`).join('')}</select></div>`
  }

  function areaDialog() {
    const map = getMap()
    const countries = getStatus().countries || []
    const modal = openModal({
      title: 'Prepare a new area',
      wide: true,
      body: `<div class="form-grid"><div class="field span-2"><label for="area-country">Area</label><select id="area-country">${map ? '<option value="view">The area shown on the map</option>' : ''}${countries.map((country, index) => `<option value="${index}">${esc(country.name)}</option>`).join('')}</select></div>
        <div class="field"><label for="area-name">Name</label><input id="area-name" maxlength="60"></div>
        <div class="field"><label for="area-zoom">Detail</label><select id="area-zoom"><option value="8">Roads between towns (8)</option><option value="10">Main streets (10)</option><option value="12" selected>Most streets (12)</option><option value="14">Every street and building (14)</option></select></div></div>
        <div class="row mt"><button class="btn small" type="button" id="area-estimate">${icon('search')} Estimate size</button><span class="small muted" id="area-size" aria-live="polite">Large countries with a lot of detail can need many gigabytes.</span></div>`,
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Prepare map', kind: 'primary', close: false, onClick: async () => {
        try {
          await api('/api/maps/areas', { method: 'POST', body: { ...input(), name: get('#area-name').value, sizeEstimateMb: estimateMb } })
          modal.close()
          toast('The map is being prepared. You can follow it on the Jobs page.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
        }
      } }],
    })
    const get = (id) => modal.dialog.querySelector(id)
    let estimateMb = 0
    const input = () => {
      const choice = get('#area-country').value
      let bbox
      if (choice === 'view') {
        const bounds = map.getBounds()
        bbox = [Math.max(-180, bounds.getWest()), Math.max(-85, bounds.getSouth()), Math.min(180, bounds.getEast()), Math.min(85, bounds.getNorth())]
      } else bbox = countries[Number(choice)].bbox
      return { bbox, maxzoom: Number(get('#area-zoom').value) }
    }
    const rename = () => { get('#area-name').value = get('#area-country').value === 'view' ? '' : countries[Number(get('#area-country').value)].name }
    const changed = () => {
      estimateMb = 0
      get('#area-size').textContent = ''
    }
    get('#area-country').addEventListener('change', () => { rename(); changed() })
    get('#area-zoom').addEventListener('change', changed)
    rename()
    get('#area-estimate').addEventListener('click', async ({ currentTarget }) => {
      currentTarget.disabled = true
      get('#area-size').textContent = 'Asking the map server. This can take a minute…'
      try {
        const { sizeBytes, freeBytes } = await api('/api/maps/areas/estimate', { method: 'POST', body: input() })
        estimateMb = Math.ceil(sizeBytes / 1048576)
        if (modal.dialog.isConnected) get('#area-size').textContent = `About ${fmtBytes(sizeBytes)}. ${fmtBytes(freeBytes)} free on this device.`
      } catch (error) {
        if (modal.dialog.isConnected) get('#area-size').textContent = error.message
      } finally {
        currentTarget.disabled = false
      }
    })
  }

  const actions = {
    area: areaDialog,
    remote: () => {
      const modal = openModal({
        title: 'Add a map from an address',
        body: '<div class="stack-sm"><div class="field"><label for="remote-name">Name</label><input id="remote-name" maxlength="60"></div><div class="field"><label for="remote-map-url">Address of a .pmtiles file</label><input id="remote-map-url" type="url" placeholder="https://"></div><p class="small muted">The file must use the Protomaps basemap layers to be drawn correctly.</p></div>',
        actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Download', kind: 'primary', close: false, onClick: async () => {
          try {
            await api('/api/maps/remote', { method: 'POST', body: { name: modal.dialog.querySelector('#remote-name').value, url: modal.dialog.querySelector('#remote-map-url').value } })
            modal.close()
            toast('Download started.')
            await reload()
          } catch (error) {
            toast(error.message, 'err')
          }
        } }],
      })
    },
    'add-layer': async () => {
      const name = await promptDialog({ title: 'New layer', label: 'Name', placeholder: 'Water points', confirmLabel: 'Create' })
      if (name === null) return
      await api('/api/maps/layers', { method: 'POST', body: { name } })
      await reload()
    },
    'rename-layer': async (id) => {
      const layer = getStatus().layers.find((entry) => entry.id === id)
      const name = await promptDialog({ title: 'Rename layer', label: 'Name', value: layer.name })
      if (name === null) return
      await api(`/api/maps/layers/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } })
      await reload()
    },
    'delete-layer': async (id) => {
      if (!(await confirmDialog({ title: 'Delete this layer?', message: 'Its markers stay on the map without a layer.', confirmLabel: 'Delete', danger: true }))) return
      await api(`/api/maps/layers/${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (layerFilter === id) layerFilter = 'all'
      await reload()
    },
    export: async () => {
      const data = await api('/api/maps/markers/export')
      saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/geo+json' }), 'beacon-markers.geojson')
    },
    import: () => container.querySelector('#marker-file').click(),
  }

  const guard = async (work) => {
    try {
      await work()
    } catch (error) {
      toast(error.message, 'err')
    }
  }
  container.addEventListener('click', (event) => {
    const button = event.target.closest('[data-map-extra]')
    if (button) guard(async () => actions[button.dataset.mapExtra](button.dataset.id))
  }, { signal: ctx.signal })
  container.addEventListener('change', (event) => {
    const { target } = event
    if (target.dataset.layerVisible) guard(async () => {
      const layer = await api(`/api/maps/layers/${encodeURIComponent(target.dataset.layerVisible)}`, { method: 'PATCH', body: { visible: target.checked } })
      getStatus().layers.find((entry) => entry.id === layer.id).visible = layer.visible
      updateMarkers()
    })
    if (target.id === 'marker-layer') { layerFilter = target.value; drawPanel() }
    if (target.id === 'marker-sort') { sort = target.value; drawPanel() }
    if (target.id === 'marker-file' && target.files[0]) guard(async () => {
      let data
      try {
        data = JSON.parse(await target.files[0].text())
      } catch {
        throw new Error('That file is not valid GeoJSON.')
      }
      const { imported, skipped } = await api('/api/maps/markers/import', { method: 'POST', body: data })
      toast(`${imported} markers imported.${skipped ? ` ${skipped} other shapes were skipped.` : ''}`)
      await reload()
    })
  }, { signal: ctx.signal })
  container.addEventListener('input', (event) => {
    if (event.target.id !== 'marker-search') return
    search = event.target.value
    drawPanel()
    const input = container.querySelector('#marker-search')
    input.focus()
    input.setSelectionRange(search.length, search.length)
  }, { signal: ctx.signal })

  let requested = ctx.query.marker || null
  return {
    customHtml, markerToolsHtml, layerSelect, filtered, visible,
    layerName: (marker) => layerOf(marker)?.name || '',
    /** Open the marker a search result points to, once the map is there. */
    openRequested() {
      const marker = requested && (getStatus().markers || []).find((entry) => entry.id === requested)
      if (!marker || !getMap()) return
      requested = null
      locateMarker(marker)
    },
  }
}
