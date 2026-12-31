import { uploadParts } from '../api.js'
import { esc, icon, openModal, timeAgo } from '../ui.js'

/** Updates, uploads and additional sources of the library page. */
export function libraryExtras(container, ctx, { reload, redraw }) {
  const { api, toast, confirmDialog } = ctx
  let updates = null
  let sources = null
  let browsing = null
  let upload = null

  const load = {
    updates: async () => { updates = await api('/api/zim/updates') },
    sources: async () => { ({ sources } = await api('/api/zim/sources')) },
  }

  function updatesHtml() {
    if (!updates) return '<span class="spinner"></span>'
    return `<section class="card"><div class="card-head"><h3>${icon('refresh')} New editions</h3><div class="row gap-sm">
        <button class="btn small" type="button" data-extra="check" ${updates.checking ? 'disabled' : ''}>${updates.checking ? '<span class="spinner"></span>' : icon('search')} Check now</button>
        ${updates.items.length > 1 ? `<button class="btn small primary" type="button" data-extra="update-all">${icon('download')} Update all</button>` : ''}</div></div>
      <p class="small muted">Last check ${esc(timeAgo(updates.checkedAt))}. The old file stays in use until the new one is complete and verified, so there must be room for both.${updates.failed ? ` ${updates.failed} could not be checked.` : ''}</p>
      ${updates.items.map((item) => `<div class="list-item"><div class="list-main"><div class="list-title">${esc(item.title || item.filename)}</div><div class="list-sub mono wrap-any">${esc(item.filename)} → ${esc(item.edition)}</div></div>
        <div class="list-actions">${item.downloading ? '<span class="chip amber">Downloading</span>' : `<button class="btn small primary" type="button" data-extra="update" data-name="${esc(item.filename)}">${icon('download')} Update</button>`}</div></div>`).join('')
        || `<p>${updates.checkedAt ? 'Everything is up to date.' : 'Nothing has been checked yet.'}</p>`}</section>`
  }

  function sourcesHtml() {
    if (!sources) return '<span class="spinner"></span>'
    const up = browsing?.folder.split('/').slice(0, -1).join('/')
    return `<div class="grid two"><section class="card stack-sm"><h3>${icon('upload')} Add your own ZIM file</h3>
        <p class="small muted">Files of any size are sent in parts. You can also copy them to <span class="mono">storage/zim</span> and scan the folder.</p>
        ${upload === null ? `<input type="file" id="zim-file" accept=".zim" aria-label="Choose a ZIM file"><div class="row"><button class="btn primary" type="button" data-extra="upload">${icon('upload')} Upload</button><button class="btn" type="button" data-extra="rescan">${icon('refresh')} Scan folder</button></div>`
          : `<div class="progress"><div class="progress-bar" id="zim-upload-bar" style="width:${Math.round(upload * 100)}%"></div></div><p class="small muted">Keep this page open until the upload finishes.</p>`}</section>
      <section class="card stack-sm"><div class="card-head"><h3>${icon('link')} Other sources</h3><button class="btn small" type="button" data-extra="add-source">${icon('plus')} Add source</button></div>
        <p class="small muted">A web folder that lists ZIM files, such as a mirror or another computer. Files from your own sources are only verified when the source publishes checksums, so add servers you trust.</p>
        ${sources.map((source) => `<div class="list-item"><div class="list-main"><div class="list-title">${esc(source.name)}</div><div class="list-sub mono wrap-any">${esc(source.url)}</div></div><div class="list-actions">
          <button class="btn small" type="button" data-extra="browse" data-id="${esc(source.id)}" data-folder="">Browse</button>
          <button class="btn small danger" type="button" data-extra="remove-source" data-id="${esc(source.id)}" aria-label="Remove ${esc(source.name)}">${icon('trash')}</button></div></div>`).join('') || '<p class="muted">No sources added.</p>'}</section></div>
      ${browsing ? `<section class="card mt"><div class="card-head"><h3>${esc(browsing.source.name)} <span class="muted mono">/${esc(browsing.folder)}</span></h3>${browsing.folder ? `<button class="btn small" type="button" data-extra="browse" data-id="${esc(browsing.source.id)}" data-folder="${esc(up)}">${icon('arrowLeft')} Up</button>` : ''}</div>
        ${browsing.folders.map((name) => `<div class="list-item"><button class="link-btn" type="button" data-extra="browse" data-id="${esc(browsing.source.id)}" data-folder="${esc([browsing.folder, name].filter(Boolean).join('/'))}">${icon('folder')} ${esc(name)}</button></div>`).join('')}
        ${browsing.files.map((file) => `<div class="list-item"><div class="list-main mono wrap-any">${esc(file.filename)}</div>${file.installed ? '<span class="chip ok">Installed</span>' : `<button class="btn small primary" type="button" data-extra="download" data-id="${esc(browsing.source.id)}" data-name="${esc(file.filename)}">${icon('download')} Download</button>`}</div>`).join('')}
        ${browsing.folders.length + browsing.files.length ? '' : '<p class="muted">This folder has no ZIM files.</p>'}</section>` : ''}`
  }

  const actions = {
    check: async () => { updates = await api('/api/zim/updates/check', { method: 'POST' }) },
    update: async ({ name }) => {
      await api('/api/zim/updates/apply', { method: 'POST', body: { filename: name } })
      await load.updates()
      toast('Update started.')
    },
    'update-all': async () => {
      const { queued, failed } = await api('/api/zim/updates/apply', { method: 'POST', body: {} })
      await load.updates()
      toast(`${queued.length} update${queued.length === 1 ? '' : 's'} started.${failed.length ? ` ${failed.length} could not start: ${failed[0].error}` : ''}`, failed.length ? 'err' : 'ok')
    },
    rescan: async () => {
      await api('/api/zim/rescan', { method: 'POST' })
      await reload()
      toast('The library folder was scanned.')
    },
    upload: async () => {
      const file = container.querySelector('#zim-file').files[0]
      if (!file) throw new Error('Choose a ZIM file first.')
      upload = 0
      redraw()
      try {
        await uploadParts(`/api/zim/uploads/${encodeURIComponent(file.name)}`, file, { signal: ctx.signal, onProgress: (done) => {
          upload = done
          const bar = container.querySelector('#zim-upload-bar')
          if (bar) bar.style.width = `${Math.round(done * 100)}%`
        } })
        toast(`${file.name} is in your library.`)
        await reload()
      } finally {
        upload = null
      }
    },
    'add-source': async () => {
      const modal = openModal({
        title: 'Add a source',
        body: '<div class="stack-sm"><div class="field"><label for="source-name">Name</label><input id="source-name" maxlength="60"></div><div class="field"><label for="source-url">Folder address</label><input id="source-url" type="url" placeholder="http://192.168.1.20/zim/"></div></div>',
        actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Add source', kind: 'primary', close: false, onClick: async () => {
          try {
            await api('/api/zim/sources', { method: 'POST', body: { name: modal.dialog.querySelector('#source-name').value, url: modal.dialog.querySelector('#source-url').value } })
            modal.close()
            await load.sources()
            redraw()
          } catch (error) {
            toast(error.message, 'err')
          }
        } }],
      })
    },
    'remove-source': async ({ id }) => {
      if (!(await confirmDialog({ title: 'Remove this source?', message: 'Files you already downloaded stay in your library.', confirmLabel: 'Remove', danger: true }))) return
      await api(`/api/zim/sources/${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (browsing?.source.id === id) browsing = null
      await load.sources()
    },
    browse: async ({ id, folder }) => {
      const listing = await api(`/api/zim/sources/${encodeURIComponent(id)}/browse?folder=${encodeURIComponent(folder)}`)
      browsing = { source: sources.find((source) => source.id === id), folder, ...listing }
    },
    download: async ({ id, name }) => {
      await api(`/api/zim/sources/${encodeURIComponent(id)}/download`, { method: 'POST', body: { folder: browsing.folder, filename: name } })
      toast('Download started.')
      await reload()
    },
  }

  container.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-extra]')
    if (!button) return
    button.disabled = true
    try {
      await actions[button.dataset.extra](button.dataset)
      if (ctx.isActive()) redraw()
    } catch (error) {
      if (error?.name === 'AbortError' || !ctx.isActive()) return
      toast(error.message, 'err')
      redraw()
    }
  }, { signal: ctx.signal })

  return {
    html: (tab) => (tab === 'updates' ? updatesHtml() : sourcesHtml()),
    open: (tab) => load[tab]?.().then(redraw, (error) => toast(error.message, 'err')),
    busy: () => upload !== null,
  }
}
