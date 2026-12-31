import { esc, fmtBytes, fmtMb, fmtNumber, timeAgo, icon, iconSvg, toast, openModal, confirmDialog, promptDialog, debounce, statusBadge } from '../ui.js'
import { libraryExtras } from './library-extras.js'

const TABS = [
  { id: 'installed', label: 'Installed' },
  { id: 'collections', label: 'Collections' },
  { id: 'explorer', label: 'Kiwix explorer' },
  { id: 'wikipedia', label: 'Wikipedia' },
  { id: 'updates', label: 'Updates' },
  { id: 'sources', label: 'Add files' },
]

function kiwixBase() {
  // The reader has its own port and always speaks plain HTTP.
  return `http://${window.location.hostname}:8090`
}

function kiwixHome() {
  return `${kiwixBase()}/`
}

function kiwixViewer(filename) {
  return `${kiwixBase()}/viewer#${encodeURIComponent(filename.replace(/\.zim$/i, ''))}`
}

function jobProgress(job) {
  const percent = job.totalBytes ? Math.max(0, Math.min(100, Math.round((Number(job.bytes || 0) / job.totalBytes) * 100))) : Math.round(job.progress || 0)
  return `<div class="progress" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar" style="width:${percent}%"></div></div>`
}

export async function render(container, ctx) {
  const { api } = ctx
  let tab = TABS.some((item) => item.id === ctx.query.tab) ? ctx.query.tab : 'installed'
  let library = null
  let collections = null
  let curated = null
  let loadError = null
  let explorer = { q: '', lang: '', tag: '', start: 0, loading: false, error: null, data: null, loaded: false }
  let lastSnapshot = ''
  let rerefreshPending = false

  async function loadAll(silent = false) {
    try {
      const [lib, cols] = await Promise.all([api('/api/zim'), api('/api/zim/collections')])
      library = lib
      collections = cols
      loadError = null
    } catch (error) {
      if (!silent) loadError = error.message
      throw error
    }
  }

  try {
    await loadAll()
  } catch (error) {
    if (!ctx.isActive()) return
    container.innerHTML = `<div class="card"><h3>Library unavailable</h3><p class="muted">${esc(error.message)}</p></div>`
    return
  }
  if (!ctx.isActive()) return
  lastSnapshot = snapshot()

  function snapshot() {
    if (!library || !collections) return ''
    return JSON.stringify({
      items: (library.items || []).map((item) => [item.filename, item.sizeBytes, item.title]),
      downloads: (library.downloads || []).map((job) => [job.jobId, job.status, Math.round(job.progress || 0), job.bytes, job.totalBytes]),
      kiwixInstalled: library.kiwixInstalled,
      collections: [...(collections.builtin || []), ...(collections.custom || [])].map((col) => [col.id, col.installedCount, col.totalCount, (col.resources || []).map((res) => [res.id, res.installed, res.downloading])]),
    })
  }

  function installedFilenames() {
    return new Set((library?.items || []).map((item) => item.filename))
  }

  function downloadingFilenames() {
    return new Set((library?.downloads || []).map((job) => job.filename))
  }

  const extras = libraryExtras(container, ctx, { reload, redraw: () => draw() })

  // ── Header + tabs ────────────────────────────────────────────────────────

  function headerHtml() {
    const items = library?.items || []
    const downloads = library?.downloads || []
    return `
      <div class="stats-grid mb">
        <div class="stat"><span class="stat-label">ZIM files</span><span class="stat-value">${items.length}</span><span class="stat-sub">${esc(fmtBytes(library?.totalSizeBytes || 0))} stored</span></div>
        <div class="stat"><span class="stat-label">Active downloads</span><span class="stat-value">${downloads.length}</span><span class="stat-sub">${downloads.length ? 'Running in the background' : 'Nothing downloading'}</span></div>
        <div class="stat"><span class="stat-label">Reader</span><span class="stat-value" style="font-size:17px;padding-top:3px">${library?.kiwixInstalled ? 'Kiwix ready' : 'Not installed'}</span><span class="stat-sub">${library?.kiwixInstalled ? `<a href="${esc(kiwixHome())}" target="_blank" rel="noopener noreferrer">Open Kiwix reader</a>` : '<a href="#/app/kiwix">Install the Kiwix Reader app</a>'}</span></div>
        <div class="stat"><span class="stat-label">Collections</span><span class="stat-value">${(collections?.builtin || []).length + (collections?.custom || []).length}</span><span class="stat-sub">${(collections?.custom || []).length} custom</span></div>
      </div>`
  }

  function tabsHtml() {
    return `<div class="tabs" role="tablist">
      ${TABS.map((item) => `<button class="tab${tab === item.id ? ' active' : ''}" role="tab" aria-selected="${tab === item.id}" data-tab="${item.id}" type="button">${esc(item.label)}${item.id === 'installed' && (library?.downloads || []).length ? ` <span class="chip amber">${library.downloads.length}</span>` : ''}</button>`).join('')}
    </div>`
  }

  // ── Installed tab ────────────────────────────────────────────────────────

  function downloadsHtml() {
    const downloads = library?.downloads || []
    if (!downloads.length) return ''
    return `<section class="card mb">
      <div class="card-head"><h3>${icon('download')} Downloading now</h3><a class="btn small ghost" href="#/jobs">All jobs</a></div>
      <div class="stack-sm">
        ${downloads.map((job) => `
          <div class="job-card">
            <div class="row between" style="flex-wrap:nowrap;align-items:flex-start">
              <div class="grow">
                <div class="job-title truncate">${esc(job.title || job.filename)}</div>
                <div class="job-meta">${esc(job.message || '')} ${job.totalBytes ? `· ${esc(fmtBytes(job.bytes || 0))} of ${esc(fmtBytes(job.totalBytes))}` : ''}</div>
              </div>
              <div class="row gap-sm nowrap-row">
                ${statusBadge(job.status)}
                <button class="btn small danger" type="button" data-cancel-job="${esc(job.jobId)}">Cancel</button>
              </div>
            </div>
            ${jobProgress(job)}
          </div>`).join('')}
      </div>
    </section>`
  }

  function installedTab() {
    const items = library?.items || []
    const active = downloadingFilenames()
    return `
      ${downloadsHtml()}
      ${items.length ? `<div class="grid wide">${items.map((item) => {
        const sourceLabel = item.source === 'curated' ? 'Curated pack' : item.source === 'wikipedia' ? 'Wikipedia' : item.source === 'remote' ? 'Kiwix catalog' : item.source === 'custom' ? 'Your source' : 'Added file'
        return `<article class="app-card">
          <div class="app-card-top">
            <span class="app-icon">${iconSvg(item.wikipedia ? 'globe' : 'book')}</span>
            <div class="grow">
              <div class="app-name">${esc(item.title || item.filename)}</div>
              <div class="app-by mono wrap-any">${esc(item.filename)}</div>
              <div class="chips" style="margin-top:6px">
                <span class="chip">${esc(sourceLabel)}</span>
                ${item.language ? `<span class="chip">${esc(item.language)}</span>` : ''}
                <span class="chip">${esc(fmtBytes(item.sizeBytes))}</span>
                ${item.articleCount ? `<span class="chip">${esc(fmtNumber(item.articleCount))} articles</span>` : ''}
                ${item.valid === false ? '<span class="chip err">Damaged or incomplete</span>' : ''}
              </div>
            </div>
          </div>
          <div class="app-desc">${esc(item.description || item.creator || 'Offline ZIM archive')}</div>
          <div class="app-foot">
            ${library.kiwixInstalled && item.valid !== false ? `<a class="btn small teal" href="${esc(kiwixViewer(item.filename))}" target="_blank" rel="noopener noreferrer">${icon('external')} Read</a>` : '<span class="small muted">Install Kiwix to read this file</span>'}
            <div class="row gap-sm">
              ${active.has(item.filename) ? '<span class="chip amber">Downloading</span>' : `<button class="btn small danger" type="button" data-delete-zim="${esc(item.filename)}">${icon('trash')} Delete</button>`}
            </div>
          </div>
        </article>`
      }).join('')}</div>`
        : (library?.downloads?.length ? '' : `<div class="empty">
            ${icon('book')}
            <strong>Your library is empty</strong>
            <span>Download a curated starter pack, pick a Wikipedia, or browse the live Kiwix catalog.</span>
            <div class="row mt">
              <button class="btn primary" type="button" data-goto-tab="collections">${icon('download')} Browse collections</button>
              <button class="btn" type="button" data-goto-tab="explorer">Kiwix explorer</button>
            </div>
          </div>`)}
      ${!library?.kiwixInstalled ? `<div class="notice warn mt row between">
        <span>${icon('alert')} The Kiwix reader app is not installed. ZIM files are stored and listed, but you need the Kiwix Reader app to read them in a browser.</span>
        <a class="btn small primary" href="#/app/kiwix">Open the Kiwix Reader app</a>
      </div>` : ''}
      <details class="card mt">
        <summary style="cursor:pointer;font-weight:600">${icon('file')} kiwix-library.xml <span class="muted small" style="font-weight:400">— generated automatically · ${(library?.items || []).length} books</span></summary>
        <p class="small muted mt">Kiwix reads this file from the shared library folder. It is rewritten whenever ZIM files change; you never need to edit it.</p>
        <pre class="log-view" style="max-height:300px">${esc(library?.libraryXml || '')}</pre>
      </details>`
  }

  // ── Collections tab ──────────────────────────────────────────────────────

  function resourceRow(resource) {
    return `<div class="list-item" style="padding:8px 0">
      <div class="list-main">
        <div class="list-title" style="font-weight:550">${esc(resource.title)}</div>
        <div class="list-sub">${esc(resource.description || '')} ${resource.sizeMb ? `· ${esc(fmtMb(resource.sizeMb))}` : ''}</div>
      </div>
      <div class="list-actions">
        ${resource.installed ? '<span class="status running"><span class="dot"></span>Installed</span>'
          : resource.downloading ? '<span class="status installing"><span class="dot"></span>Downloading</span>'
          : `<button class="btn small" type="button" data-install-resource="${esc(resource.id)}">${icon('download')} Get</button>`}
      </div>
    </div>`
  }

  function collectionCard(collection, isCustom) {
    const done = collection.installedCount >= collection.totalCount && collection.totalCount > 0
    const percent = collection.totalCount ? Math.round((collection.installedCount / collection.totalCount) * 100) : 0
    return `<section class="card">
      <div class="card-head" style="margin-bottom:8px">
        <div class="row" style="gap:10px">
          <span class="app-icon" style="width:38px;height:38px">${iconSvg(collection.categoryIcon || (isCustom ? 'star' : 'book'))}</span>
          <div>
            <h3 style="font-size:15.5px">${esc(collection.name)}</h3>
            <div class="small muted">${esc(collection.category || 'Custom collection')}${collection.recommended ? ' · Recommended' : ''} · ${esc(fmtMb(collection.totalSizeMb || 0))}</div>
          </div>
        </div>
        ${done ? '<span class="status running"><span class="dot"></span>Complete</span>' : ''}
      </div>
      <p class="small muted" style="margin-bottom:10px">${esc(collection.description || '')}</p>
      <div class="row between small" style="margin-bottom:6px"><span>${collection.installedCount} of ${collection.totalCount} files installed</span><span class="muted">${esc(fmtMb(collection.installedSizeMb || 0))} on disk</span></div>
      <div class="progress mb"><div class="progress-bar${done ? '' : ' amber'}" style="width:${percent}%"></div></div>
      <div>${(collection.resources || []).map(resourceRow).join('')}</div>
      <div class="row mt">
        ${done ? '' : `<button class="btn primary small" type="button" data-install-collection="${esc(collection.id)}" ${collection.resources.some((res) => res.downloading) ? 'disabled' : ''}>${icon('download')} Download missing files</button>`}
        ${isCustom ? `<button class="btn small danger" type="button" data-delete-collection="${esc(collection.id)}">${icon('trash')} Delete collection</button>` : ''}
      </div>
    </section>`
  }

  function collectionsTab() {
    const builtin = collections?.builtin || []
    const custom = collections?.custom || []
    return `
      <div class="row between mb">
        <div><h3>Starter collections</h3><div class="muted small">Curated ZIM packs grouped by use case. Downloading a pack queues every missing file.</div></div>
        <button class="btn" type="button" id="new-collection">${icon('plus')} New collection</button>
      </div>
      <div class="grid wide">${builtin.map((collection) => collectionCard(collection, false)).join('')}</div>
      ${custom.length ? `<h3 class="section-title">Your collections</h3><div class="grid wide">${custom.map((collection) => collectionCard(collection, true)).join('')}</div>` : ''}
      ${curated?.licenseNotice ? `<p class="small muted mt">${esc(curated.licenseNotice)}</p>` : ''}`
  }

  function flattenCurated() {
    const groups = []
    for (const category of curated?.categories || []) {
      for (const tier of category.tiers || []) {
        groups.push({ name: `${category.name}: ${tier.name}`, resources: tier.resources || [] })
      }
    }
    return groups
  }

  async function newCollectionFlow() {
    if (!curated) {
      try {
        curated = await api('/api/zim/curated')
      } catch (error) {
        toast(error.message, 'err')
        return
      }
    }
    const groups = flattenCurated()
    const body = `
      <div class="form-grid">
        <div class="field span-2"><label for="col-name">Collection name</label><input id="col-name" type="text" maxlength="60" placeholder="e.g. Field clinic kit"></div>
        <div class="field span-2"><label for="col-desc">Description <span class="muted">(optional)</span></label><input id="col-desc" type="text" maxlength="300"></div>
      </div>
      <div class="field mt"><span class="field-label">Choose resources</span>
        <div class="stack-sm" style="max-height:280px;overflow-y:auto;padding-right:4px;margin-top:6px">
          ${groups.map((group) => `<fieldset><legend>${esc(group.name)}</legend>${group.resources.map((resource) => `<label class="check" style="margin-bottom:5px"><input type="checkbox" name="col-res" value="${esc(resource.id)}"><span>${esc(resource.title)} <small>${esc(fmtMb(resource.sizeMb))}${resource.installed ? ' · already installed' : ''}</small></span></label>`).join('')}</fieldset>`).join('')}
        </div>
      </div>`
    let dialogRef = null
    openModal({
      title: 'New collection',
      wide: true,
      body,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        { label: 'Create collection', kind: 'primary', close: false, onClick: async () => {
          try {
            const name = dialogRef.querySelector('#col-name')?.value || ''
            const description = dialogRef.querySelector('#col-desc')?.value || ''
            const resourceIds = [...dialogRef.querySelectorAll('input[name="col-res"]:checked')].map((input) => input.value)
            await api('/api/zim/collections', { method: 'POST', body: { name, description, resourceIds } })
            toast('Collection created.')
            dialogRef.close()
            delete dialogRef.dataset.open
            dialogRef.innerHTML = ''
            await reload()
          } catch (error) {
            toast(error.message, 'err')
          }
        } },
      ],
      onMount: (dialog) => { dialogRef = dialog },
    })
  }

  // ── Explorer tab ─────────────────────────────────────────────────────────

  async function runExplore(nextStart = 0) {
    explorer.start = nextStart
    explorer.loading = true
    explorer.error = null
    if (tab === 'explorer') draw()
    try {
      const params = new URLSearchParams()
      if (explorer.q.trim()) params.set('q', explorer.q.trim())
      if (explorer.lang.trim()) params.set('lang', explorer.lang.trim())
      if (explorer.tag.trim()) params.set('tag', explorer.tag.trim())
      params.set('start', String(nextStart))
      const data = await api(`/api/zim/explorer?${params.toString()}`)
      explorer.data = data
      explorer.loaded = true
    } catch (error) {
      explorer.error = error.message
      explorer.data = null
    } finally {
      explorer.loading = false
    }
    if (tab === 'explorer') draw()
  }

  function explorerTab() {
    const data = explorer.data
    const items = data?.items || []
    return `
      <div class="card tight mb">
        <div class="row">
          <input id="explore-q" type="search" placeholder="Search the Kiwix catalog — e.g. medicine, physics, gardening" value="${esc(explorer.q)}" aria-label="Search catalog" style="flex:2 1 240px">
          <input id="explore-lang" type="text" placeholder="Language (en, fr, es…)" value="${esc(explorer.lang)}" aria-label="Language code" style="flex:0 1 150px">
          <input id="explore-tag" type="text" placeholder="Tag (optional)" value="${esc(explorer.tag)}" aria-label="Tag" style="flex:0 1 140px">
          <button class="btn primary" type="button" id="explore-go" ${explorer.loading ? 'disabled' : ''}>${explorer.loading ? '<span class="spinner"></span>' : icon('search')} Search</button>
        </div>
        <p class="small muted" style="margin:8px 0 0">Searches the live Kiwix OPDS catalog. Downloads are checked against the official Kiwix download hosts and stored in <span class="mono">storage/zim</span>.</p>
      </div>
      ${explorer.error ? `<div class="notice err">${icon('alert')} ${esc(explorer.error)} <button class="link-btn" type="button" id="explore-retry">Try again</button></div>` : ''}
      ${explorer.loading && !items.length ? '<div class="row" style="padding:26px"><span class="spinner"></span><span class="muted">Contacting the Kiwix catalog…</span></div>' : ''}
      ${explorer.loaded && !explorer.loading && !explorer.error && !items.length ? `<div class="empty">${icon('search')}<strong>No results</strong><span>Try a broader search term or remove the language filter.</span></div>` : ''}
      ${items.length ? `<div class="grid wide">${items.map((item) => `
        <article class="app-card">
          <div class="app-card-top">
            <span class="app-icon">${iconSvg('book')}</span>
            <div class="grow">
              <div class="app-name">${esc(item.title || item.filename)}</div>
              <div class="app-by mono wrap-any">${esc(item.filename || '')}</div>
              <div class="chips" style="margin-top:6px">
                ${item.sizeMb ? `<span class="chip">${esc(fmtMb(item.sizeMb))}</span>` : ''}
                ${item.language ? `<span class="chip">${esc(item.language)}</span>` : ''}
                ${item.flavour ? `<span class="chip">${esc(item.flavour)}</span>` : ''}
                ${item.updated ? `<span class="chip">${esc(String(item.updated).slice(0, 10))}</span>` : ''}
              </div>
            </div>
          </div>
          <div class="app-desc">${esc(item.description || '')}</div>
          <div class="app-foot">
            <span class="small muted">${esc(item.creator || '')}</span>
            ${item.installed ? '<span class="status running"><span class="dot"></span>Installed</span>'
              : item.downloading ? '<span class="status installing"><span class="dot"></span>Downloading</span>'
              : `<button class="btn small primary" type="button" data-install-remote="${esc(item.filename)}">${icon('download')} Download</button>`}
          </div>
        </article>`).join('')}</div>
        <div class="row between mt">
          <button class="btn small" type="button" id="explore-prev" ${explorer.start <= 0 ? 'disabled' : ''}>${icon('arrowLeft')} Previous</button>
          <span class="small muted">Showing ${items.length} result${items.length === 1 ? '' : 's'}</span>
          <button class="btn small" type="button" id="explore-next" ${data?.nextStart === null || data?.nextStart === undefined ? 'disabled' : ''}>Next ${icon('chevronRight')}</button>
        </div>` : ''}`
  }

  // ── Wikipedia tab ────────────────────────────────────────────────────────

  function wikipediaTab() {
    const options = collections?.wikipedia || []
    const installed = installedFilenames()
    const active = downloadingFilenames()
    return `
      <div class="mb"><h3>Wikipedia</h3><div class="muted small">Pick an offline Wikipedia edition. Full editions are large; Mini and Nopic editions fit on smaller cards and slow connections. A new choice replaces the current one once its download is verified.</div></div>
      <div class="grid wide">${options.map((option) => {
        const filename = option.url ? option.url.split('/').pop() : null
        const isInstalled = filename ? installed.has(filename) : false
        const isActive = filename ? active.has(filename) : false
        return `<article class="app-card">
          <div class="app-card-top">
            <span class="app-icon">${iconSvg('globe')}</span>
            <div class="grow">
              <div class="app-name">${esc(option.name)}</div>
              <div class="chips" style="margin-top:6px">
                ${option.sizeMb ? `<span class="chip">${esc(fmtMb(option.sizeMb))}</span>` : ''}
                ${option.version ? `<span class="chip mono">${esc(option.version)}</span>` : ''}
              </div>
            </div>
          </div>
          <div class="app-desc">${esc(option.description || '')}</div>
          <div class="app-foot">
            <span class="small muted">${option.url ? 'From download.kiwix.org' : 'Not available yet'}</span>
            ${isInstalled ? '<span class="status running"><span class="dot"></span>Installed</span>'
              : isActive ? '<span class="status installing"><span class="dot"></span>Downloading</span>'
              : option.url ? `<button class="btn small primary" type="button" data-install-wikipedia="${esc(option.id)}">${icon('download')} Download</button>`
              : '<button class="btn small" type="button" disabled>Coming soon</button>'}
          </div>
        </article>`
      }).join('')}</div>`
  }

  // ── Draw and events ──────────────────────────────────────────────────────

  function draw() {
    if (!ctx.isActive()) return
    if (loadError) {
      container.innerHTML = `<div class="card"><h3>Library unavailable</h3><p class="muted">${esc(loadError)}</p></div>`
      return
    }
    container.innerHTML = `
      ${headerHtml()}
      ${tabsHtml()}
      <div id="library-panel">
        ${tab === 'installed' ? installedTab() : tab === 'collections' ? collectionsTab() : tab === 'explorer' ? explorerTab() : tab === 'wikipedia' ? wikipediaTab() : extras.html(tab)}
      </div>`
    bind()
  }

  function bind() {
    container.querySelectorAll('[data-tab]').forEach((button) => {
      button.addEventListener('click', () => {
        tab = button.dataset.tab
        draw()
        extras.open(tab)
        if (tab === 'explorer' && !explorer.loaded && !explorer.loading) runExplore(0)
        if (tab === 'collections' && !curated) api('/api/zim/curated').then((data) => { curated = data }).catch(() => {})
      })
    })
    container.querySelectorAll('[data-goto-tab]').forEach((button) => {
      button.addEventListener('click', () => {
        tab = button.dataset.gotoTab
        draw()
        if (tab === 'collections' && !curated) api('/api/zim/curated').then((data) => { curated = data }).catch(() => {})
      })
    })
    container.querySelectorAll('[data-cancel-job]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          await api(`/api/jobs/${encodeURIComponent(button.dataset.cancelJob)}/cancel`, { method: 'POST' })
          toast('Cancelling download…')
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })
    container.querySelectorAll('[data-delete-zim]').forEach((button) => {
      button.addEventListener('click', async () => {
        const filename = button.dataset.deleteZim
        const ok = await confirmDialog({ title: 'Delete ZIM file?', message: `Delete “${filename}” from the library? The file is removed from disk and from kiwix-library.xml.`, confirmLabel: 'Delete', danger: true })
        if (!ok) return
        try {
          await api(`/api/zim/${encodeURIComponent(filename)}`, { method: 'DELETE' })
          toast('ZIM file deleted.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })
    container.querySelectorAll('[data-install-resource]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          button.disabled = true
          await api(`/api/zim/curated/${encodeURIComponent(button.dataset.installResource)}/install`, { method: 'POST' })
          toast('Download started.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
          button.disabled = false
        }
      })
    })
    container.querySelectorAll('[data-install-collection]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          button.disabled = true
          const result = await api(`/api/zim/collections/${encodeURIComponent(button.dataset.installCollection)}/install`, { method: 'POST' })
          const queued = result.queued?.length || 0
          const skipped = result.skipped?.length || 0
          toast(queued ? `Queued ${queued} download${queued === 1 ? '' : 's'}.${skipped ? ` ${skipped} already present or unavailable.` : ''}` : 'Nothing new to download for this collection.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
          button.disabled = false
        }
      })
    })
    container.querySelectorAll('[data-delete-collection]').forEach((button) => {
      button.addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Delete collection?', message: 'The collection grouping is removed. Downloaded ZIM files stay in your library.', confirmLabel: 'Delete', danger: true })
        if (!ok) return
        try {
          await api(`/api/zim/collections/${encodeURIComponent(button.dataset.deleteCollection)}`, { method: 'DELETE' })
          toast('Collection deleted.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })
    container.querySelector('#new-collection')?.addEventListener('click', () => newCollectionFlow())

    // Explorer
    const q = container.querySelector('#explore-q')
    const lang = container.querySelector('#explore-lang')
    const tag = container.querySelector('#explore-tag')
    q?.addEventListener('input', () => { explorer.q = q.value })
    lang?.addEventListener('input', () => { explorer.lang = lang.value })
    tag?.addEventListener('input', () => { explorer.tag = tag.value })
    const submit = () => {
      explorer.q = q?.value ?? explorer.q
      explorer.lang = lang?.value ?? explorer.lang
      explorer.tag = tag?.value ?? explorer.tag
      runExplore(0)
    }
    container.querySelector('#explore-go')?.addEventListener('click', submit)
    for (const input of [q, lang, tag]) {
      input?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          submit()
        }
      })
    }
    container.querySelector('#explore-retry')?.addEventListener('click', () => runExplore(explorer.start))
    container.querySelector('#explore-prev')?.addEventListener('click', () => runExplore(Math.max(0, explorer.start - 24)))
    container.querySelector('#explore-next')?.addEventListener('click', () => {
      if (explorer.data?.nextStart !== null && explorer.data?.nextStart !== undefined) runExplore(explorer.data.nextStart)
    })
    container.querySelectorAll('[data-install-remote]').forEach((button) => {
      button.addEventListener('click', async () => {
        const item = (explorer.data?.items || []).find((entry) => entry.filename === button.dataset.installRemote)
        if (!item) return
        try {
          button.disabled = true
          await api('/api/zim/remote', {
            method: 'POST',
            body: {
              url: item.url,
              title: item.title,
              description: item.description,
              language: item.language,
              creator: item.creator,
              name: item.name,
              flavour: item.flavour,
              tags: item.tags,
              updated: item.updated,
              sizeBytes: item.sizeBytes,
            },
          })
          toast(`Download started: ${item.title || item.filename}`)
          await reload()
          if (tab === 'explorer' && explorer.data) {
            item.downloading = true
            draw()
          }
        } catch (error) {
          toast(error.message, 'err')
          button.disabled = false
        }
      })
    })

    // Wikipedia
    container.querySelectorAll('[data-install-wikipedia]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          button.disabled = true
          const result = await api(`/api/zim/wikipedia/${encodeURIComponent(button.dataset.installWikipedia)}/install`, { method: 'POST' })
          if (result?.skipped) {
            toast(result.message || 'This Wikipedia option has no download available yet.')
          } else {
            toast('Wikipedia download started.')
          }
          await reload()
        } catch (error) {
          toast(error.message, 'err')
          button.disabled = false
        }
      })
    })
  }

  async function reload() {
    try {
      await loadAll(true)
      lastSnapshot = snapshot()
    } catch (error) {
      toast(error.message, 'err')
    }
    draw()
  }

  async function pollUpdate() {
    if (extras.busy() || ['updates', 'sources'].includes(tab)) return
    if (rerefreshPending || !ctx.isActive()) return
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return
    const active = (library?.downloads || []).length > 0 || (collections?.builtin || []).some((col) => col.resources.some((res) => res.downloading))
    if (!active && tab !== 'installed') return
    rerefreshPending = true
    try {
      await loadAll(true)
    } catch {
      // ignore transient errors
    } finally {
      rerefreshPending = false
    }
    if (!ctx.isActive()) return
    const next = snapshot()
    if (next !== lastSnapshot) {
      lastSnapshot = next
      draw()
    }
  }

  draw()
  extras.open(tab)
  if (tab === 'explorer' && !explorer.loaded) runExplore(0)
  const offTick = ctx.onTick(() => { pollUpdate() })
  return () => offTick()
}
