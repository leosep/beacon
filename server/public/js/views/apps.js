import { esc, icon, iconSvg, appCard, serviceStatusBadge, serviceUrl, serviceIcon, CATEGORY_ICONS, toast, confirmDialog } from '../ui.js'

const ICON_CHOICES = ['box', 'book', 'flask', 'note', 'school', 'file', 'folder', 'wrench', 'pencil', 'radio', 'antenna', 'database', 'terminal', 'globe', 'compass', 'link', 'shield', 'heart', 'leaf', 'film', 'lock', 'grid']
const CATEGORY_LABELS = {
  education: 'Education',
  ai: 'AI',
  utility: 'Utilities',
  productivity: 'Productivity',
  media: 'Media',
  networking: 'Networking',
  security: 'Security',
  custom: 'Custom',
}
const BUSY = ['installing', 'updating', 'uninstalling']

function parsePorts(text) {
  const ports = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const match = /^(\d+)\s*(?::|->|→)\s*(\d+)(?:\/(tcp|udp))?$/i.exec(line)
    if (!match) throw new Error(`Port line “${line}” is not valid. Use host:container, for example 8600:8080.`)
    ports.push({ host: Number(match[1]), container: Number(match[2]), protocol: (match[3] || 'tcp').toLowerCase() })
  }
  return ports
}

function formatPorts(ports) {
  return (ports || []).map((port) => `${port.host}:${port.container}${port.protocol && port.protocol !== 'tcp' ? `/${port.protocol}` : ''}`).join('\n')
}

function parseVolumes(text) {
  const volumes = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const match = /^([A-Za-z0-9][A-Za-z0-9._/-]*)\s*(?::|->|→)\s*(\/[^\s:]*)(?:\s*:\s*(ro))?$/i.exec(line)
    if (!match) throw new Error(`Volume line “${line}” is not valid. Use source:/target, for example data:/data.`)
    volumes.push({ source: match[1], target: match[2], readOnly: Boolean(match[3]) })
  }
  return volumes
}

function formatVolumes(volumes) {
  return (volumes || []).map((volume) => `${volume.source}:${volume.target}${volume.readOnly ? ':ro' : ''}`).join('\n')
}

function formatCommand(command) {
  return (command || []).map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ')
}

function envText(env) {
  if (Array.isArray(env)) return env.join('\n')
  if (env && typeof env === 'object') return Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n')
  return ''
}

function iconOptions(selected) {
  return ICON_CHOICES.map((name) => `<option value="${esc(name)}"${name === selected ? ' selected' : ''}>${esc(name)}</option>`).join('')
}

export async function render(container, ctx) {
  const { api } = ctx
  let tab = ['custom', 'tiles'].includes(ctx.query.tab) ? ctx.query.tab : 'catalog'
  let data = null
  let search = ''
  let category = 'all'
  let installedOnly = false
  let customForm = null
  let tileForm = null
  let preflight = null
  let saving = false
  let refreshing = false

  async function load() {
    data = await api('/api/services')
    return data
  }

  try {
    await load()
  } catch (error) {
    container.innerHTML = `<div class="card"><h3>Apps unavailable</h3><p class="muted">${esc(error.message)}</p></div>`
    return
  }
  if (!ctx.isActive()) return

  const groups = () => ({
    catalog: data.services.filter((service) => !service.isCustom && !service.isLinkTile),
    custom: data.services.filter((service) => service.isCustom),
    tiles: data.services.filter((service) => service.isLinkTile),
  })

  if (ctx.query.edit && tab === 'custom') {
    const target = groups().custom.find((service) => service.id === ctx.query.edit)
    if (target) customForm = formFromService(target)
  }

  function formFromService(service) {
    return {
      id: service.id,
      friendlyName: service.friendlyName || '',
      image: service.image || '',
      description: service.description || '',
      icon: service.icon || 'box',
      ports: formatPorts(service.ports),
      env: envText(service.env),
      volumes: formatVolumes(service.volumes),
      command: formatCommand(service.command),
      customUrl: service.customUrl || '',
      autoUpdateEnabled: Boolean(service.autoUpdateEnabled),
      installed: Boolean(service.installed),
    }
  }

  function blankCustomForm() {
    return { id: null, friendlyName: '', image: '', description: '', icon: 'box', ports: '', env: '', volumes: '', command: '', customUrl: '', autoUpdateEnabled: false, installed: false }
  }

  function blankTileForm() {
    return { id: null, friendlyName: '', url: '', description: '', icon: 'link', color: '#f0a63a' }
  }

  function payloadFromForm(form) {
    return {
      friendlyName: form.friendlyName.trim(),
      image: form.image.trim(),
      description: form.description.trim(),
      icon: form.icon,
      ports: parsePorts(form.ports),
      env: form.env,
      volumes: parseVolumes(form.volumes),
      command: form.command.trim(),
      customUrl: form.customUrl.trim(),
      autoUpdateEnabled: Boolean(form.autoUpdateEnabled),
    }
  }

  // ── Catalog tab ──────────────────────────────────────────────────────────

  function filteredCatalog() {
    let list = groups().catalog
    if (category !== 'all') list = list.filter((service) => service.category === category)
    if (installedOnly) list = list.filter((service) => service.installed || BUSY.includes(service.installationStatus))
    const q = search.trim().toLowerCase()
    if (q) {
      list = list.filter((service) => `${service.friendlyName} ${service.poweredBy || ''} ${service.description || ''} ${service.id}`.toLowerCase().includes(q))
    }
    return list
  }

  function catalogListHtml() {
    const list = filteredCatalog()
    if (!list.length) {
      return `<div class="empty">${icon('search')}<strong>No apps match these filters</strong><span>Try another search or clear the filters.</span></div>`
    }
    return `<div class="grid wide">${list.map((service) => {
      const busy = BUSY.includes(service.installationStatus)
      let actions = ''
      if (service.installed) {
        actions = `<a class="btn small ghost" href="#/app/${encodeURIComponent(service.id)}">Details</a>`
      } else if (busy) {
        actions = '<span class="small muted">Working…</span>'
      } else if (service.available === false) {
        actions = `<button class="btn small" type="button" disabled title="${esc(service.unavailableReason || '')}">Unavailable</button>`
      } else {
        actions = `<button class="btn small primary" type="button" data-install="${esc(service.id)}">${icon('download')} Install</button>`
      }
      return appCard(service, { titleHref: service.installed ? `#/app/${encodeURIComponent(service.id)}` : null, actions })
    }).join('')}</div>`
  }

  function renderCatalog() {
    const catalog = groups().catalog
    const categories = [...new Set(catalog.map((service) => service.category).filter(Boolean))]
    return `
      <div class="card tight mb">
        <div class="row">
          <div class="grow" style="min-width:200px;position:relative">
            <input id="catalog-search" type="search" placeholder="Search apps, tools and descriptions…" value="${esc(search)}" aria-label="Search apps">
          </div>
          <select id="catalog-category" aria-label="Category" style="width:auto;min-width:150px">
            <option value="all">All categories</option>
            ${categories.map((name) => `<option value="${esc(name)}"${category === name ? ' selected' : ''}>${esc(CATEGORY_LABELS[name] || name)}</option>`).join('')}
          </select>
          <label class="check" style="white-space:nowrap"><input type="checkbox" id="catalog-installed" ${installedOnly ? 'checked' : ''}><span>Installed only</span></label>
        </div>
      </div>
      <div id="catalog-list">${catalogListHtml()}</div>`

  }

  // ── Custom apps tab ──────────────────────────────────────────────────────

  function customFormHtml() {
    const form = customForm
    const editing = Boolean(form.id)
    return `<section class="card">
      <div class="card-head">
        <h3>${editing ? `Edit ${esc(form.friendlyName || 'custom app')}` : 'New custom container'}</h3>
        <button class="btn small ghost" type="button" data-custom-cancel>Cancel</button>
      </div>
      <div class="form-grid">
        <div class="field"><label for="cf-name">Display name</label><input id="cf-name" type="text" maxlength="60" placeholder="e.g. My Wiki" value="${esc(form.friendlyName)}" required></div>
        <div class="field"><label for="cf-image">Container image</label><input id="cf-image" type="text" placeholder="ghcr.io/owner/app:1.0.0" value="${esc(form.image)}" spellcheck="false" autocomplete="off" required><span class="hint">Pin a version tag so updates can be detected. Must support linux/arm64 on a Pi.</span></div>
        <div class="field span-2"><label for="cf-desc">Description <span class="muted">(optional)</span></label><input id="cf-desc" type="text" maxlength="300" placeholder="What does this app do?" value="${esc(form.description)}"></div>
        <div class="field"><label for="cf-icon">Icon</label><select id="cf-icon">${iconOptions(form.icon)}</select></div>
        <div class="field"><label for="cf-url">Custom URL <span class="muted">(optional)</span></label><input id="cf-url" type="url" placeholder="http://192.168.1.20:8600" value="${esc(form.customUrl)}"></div>
        <div class="field"><label for="cf-ports">Port mappings</label><textarea id="cf-ports" class="mono" rows="3" spellcheck="false" placeholder="8600:8080">${esc(form.ports)}</textarea><span class="hint">One per line: host:container (optionally /udp). Use <button class="link-btn" type="button" id="cf-suggest-port">a free port</button>.</span></div>
        <div class="field"><label for="cf-volumes">Storage mounts</label><textarea id="cf-volumes" class="mono" rows="3" spellcheck="false" placeholder="data:/data">${esc(form.volumes)}</textarea><span class="hint">One per line: source:/target. Sources live inside Beacon's storage/custom folder. Add :ro for read-only.</span></div>
        <div class="field span-2"><label for="cf-env">Environment variables <span class="muted">(optional)</span></label><textarea id="cf-env" class="mono" rows="3" spellcheck="false" placeholder="TZ=Europe/Madrid">${esc(form.env)}</textarea><span class="hint">One KEY=value per line.</span></div>
        <div class="field span-2"><label for="cf-command">Container command <span class="muted">(optional)</span></label><input id="cf-command" type="text" class="mono" placeholder="Leave empty to use the image default" value="${esc(form.command)}"></div>
      </div>
      <label class="check mt"><input type="checkbox" id="cf-auto" ${form.autoUpdateEnabled ? 'checked' : ''}><span>Include in automatic updates when the image tag is a version<small>Only apps with a version tag such as :1.4.2 are eligible.</small></span></label>
      ${preflight ? preflightNoticeHtml(preflight) : ''}
      <div class="row mt">
        <button class="btn primary" type="button" id="cf-save" ${saving ? 'disabled' : ''}>${saving ? '<span class="spinner"></span>' : icon('check')} ${editing ? 'Save changes' : 'Create and install'}</button>
        <button class="btn ghost" type="button" id="cf-preflight" ${saving ? 'disabled' : ''}>${icon('shield')} Run preflight check</button>
        <span class="small muted">${editing ? 'Saving recreates the container with the new settings.' : 'The image is pulled and started on the shared Beacon network.'}</span>
      </div>
    </section>`
  }

  function preflightNoticeHtml(result) {
    const rows = []
    if (result.arch && result.arch.supported === false) rows.push(`<div class="notice err">This image cannot be installed on ${esc(result.arch.host || 'this host')}.</div>`)
    for (const conflict of result.portConflicts || []) rows.push(`<div class="notice warn">Port ${esc(String(conflict.port))} is already used by <span class="mono">${esc(conflict.usedBy)}</span>.</div>`)
    for (const warning of result.resourceWarnings || []) rows.push(`<div class="notice warn">${esc(warning.message || warning)}</div>`)
    if (!result.dockerAvailable) rows.push('<div class="notice err">Docker is not reachable.</div>')
    if (!rows.length) rows.push('<div class="notice ok">Preflight passed: CPU architecture, ports and resources look fine.</div>')
    return `<div class="stack-sm mt">${rows.join('')}</div>`
  }

  function readCustomForm() {
    const get = (id) => container.querySelector(`#${id}`)
    if (!customForm) return
    customForm.friendlyName = get('cf-name')?.value ?? customForm.friendlyName
    customForm.image = get('cf-image')?.value ?? customForm.image
    customForm.description = get('cf-desc')?.value ?? customForm.description
    customForm.icon = get('cf-icon')?.value ?? customForm.icon
    customForm.ports = get('cf-ports')?.value ?? customForm.ports
    customForm.env = get('cf-env')?.value ?? customForm.env
    customForm.volumes = get('cf-volumes')?.value ?? customForm.volumes
    customForm.command = get('cf-command')?.value ?? customForm.command
    customForm.customUrl = get('cf-url')?.value ?? customForm.customUrl
    customForm.autoUpdateEnabled = Boolean(get('cf-auto')?.checked)
  }

  function renderCustom() {
    if (customForm) {
      const list = groups().custom
      return `${list.length ? '' : ''}${customFormHtml()}`
    }
    const list = groups().custom
    return `
      <div class="row between mb">
        <p class="muted small" style="margin:0;max-width:70ch">Run any container image that supports your device's CPU. Custom apps join the shared <span class="mono">beacon</span> network and their data lives in <span class="mono">storage/custom/</span>.</p>
        <button class="btn primary" type="button" id="custom-new">${icon('plus')} New custom app</button>
      </div>
      ${list.length ? `<div class="grid wide">${list.map((service) => {
        const busy = BUSY.includes(service.installationStatus)
        let actions = ''
        if (service.installed) {
          actions = `<a class="btn small ghost" href="#/app/${encodeURIComponent(service.id)}">Details</a>
            <button class="btn small" type="button" data-custom-edit="${esc(service.id)}" ${busy ? 'disabled' : ''}>${icon('edit')} Edit</button>`
        } else if (busy) {
          actions = '<span class="small muted">Working…</span>'
        } else {
          actions = `<button class="btn small primary" type="button" data-install="${esc(service.id)}">${icon('download')} ${service.installationStatus === 'error' ? 'Retry install' : 'Install'}</button>
            <button class="btn small" type="button" data-custom-edit="${esc(service.id)}">${icon('edit')} Edit</button>
            <button class="btn small danger" type="button" data-custom-discard="${esc(service.id)}">${icon('trash')} Discard</button>`
        }
        const card = appCard(service, { titleHref: service.installed ? `#/app/${encodeURIComponent(service.id)}` : null, actions })
        return `<div>${card}${service.lastError && !service.installed ? `<div class="notice err small" style="margin-top:-6px;border-radius:0 0 12px 12px">${esc(service.lastError)}</div>` : ''}</div>`
      }).join('')}</div>`
        : `<div class="empty">${icon('box')}<strong>No custom apps yet</strong><span>Add any ARM64-compatible container as your own app card.</span><button class="btn primary mt" type="button" id="custom-new-2">${icon('plus')} New custom app</button></div>`}`
  }

  // ── Shortcuts tab ────────────────────────────────────────────────────────

  function renderTiles() {
    const tiles = groups().tiles
    const form = tileForm ? `<section class="card mb">
      <div class="card-head"><h3>${tileForm.id ? 'Edit shortcut' : 'New shortcut'}</h3><button class="btn small ghost" type="button" data-tile-cancel>Cancel</button></div>
      <div class="form-grid">
        <div class="field"><label for="tf-name">Name</label><input id="tf-name" type="text" maxlength="60" placeholder="e.g. School portal" value="${esc(tileForm.friendlyName)}"></div>
        <div class="field"><label for="tf-url">URL</label><input id="tf-url" type="url" placeholder="http://192.168.1.10:3000" value="${esc(tileForm.url)}"></div>
        <div class="field span-2"><label for="tf-desc">Description <span class="muted">(optional)</span></label><input id="tf-desc" type="text" maxlength="200" value="${esc(tileForm.description)}"></div>
        <div class="field"><label for="tf-icon">Icon</label><select id="tf-icon">${iconOptions(tileForm.icon)}</select></div>
        <div class="field"><label for="tf-color">Accent color</label><input id="tf-color" type="color" value="${esc(tileForm.color || '#f0a63a')}" style="height:40px;padding:3px"></div>
      </div>
      <div class="row mt"><button class="btn primary" type="button" id="tf-save" ${saving ? 'disabled' : ''}>${icon('check')} ${tileForm.id ? 'Save shortcut' : 'Add shortcut'}</button></div>
    </section>` : ''
    return `${form}
      <div class="row between mb">
        <p class="muted small" style="margin:0;max-width:70ch">Shortcuts are links to other services on your network — routers, printers, internal dashboards. They are not managed containers.</p>
        <button class="btn primary" type="button" id="tile-new">${icon('plus')} New shortcut</button>
      </div>
      ${tiles.length ? `<div class="card">${tiles.map((tile) => {
        const url = serviceUrl(tile)
        return `<div class="list-item">
          <span class="app-icon" style="width:38px;height:38px;color:${/^#[0-9a-fA-F]{6}$/.test(tile.linkColor || '') ? esc(tile.linkColor) : 'var(--amber-400)'}">${iconSvg(serviceIcon(tile.icon || 'link'))}</span>
          <div class="list-main">
            <div class="list-title">${esc(tile.friendlyName)}</div>
            <div class="list-sub">${esc(tile.description || '')}${tile.description ? ' · ' : ''}<span class="mono">${esc(url || '')}</span></div>
          </div>
          <div class="list-actions">
            ${url ? `<a class="btn small teal" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')} Open</a>` : ''}
            <button class="btn small" type="button" data-tile-edit="${esc(tile.id)}">${icon('edit')} Edit</button>
            <button class="btn small danger" type="button" data-tile-delete="${esc(tile.id)}">${icon('trash')} Remove</button>
          </div>
        </div>`
      }).join('')}</div>`
        : `<div class="empty">${icon('link')}<strong>No shortcuts yet</strong><span>Pin a link to another device or service on your LAN.</span></div>`}`
  }

  // ── Shell and events ─────────────────────────────────────────────────────

  function draw() {
    if (!ctx.isActive()) return
    const all = groups()
    const summary = data.summary || {}
    container.innerHTML = `
      <div class="row between mb">
        <p class="muted" style="margin:0;max-width:70ch">Install and manage apps on this Beacon. Apps run as plain containers on a shared network; <span class="mono">${esc(data.hostArch)}</span> images are shown for this device.</p>
        <div class="row gap-sm">
          <button class="btn" type="button" id="check-updates" ${refreshing ? 'disabled' : ''}>${icon('refresh')} Check for updates</button>
          <a class="btn ghost" href="#/jobs">${icon('jobs')} Jobs</a>
        </div>
      </div>
      <div class="stats-grid mb">
        <div class="stat"><span class="stat-label">Apps installed</span><span class="stat-value">${Number(summary.installed || 0)}</span><span class="stat-sub">${Number(summary.running || 0)} running · ${Number(summary.stopped || 0)} stopped</span></div>
        <div class="stat"><span class="stat-label">Catalog apps</span><span class="stat-value">${all.catalog.length}</span><span class="stat-sub">${all.catalog.filter((service) => service.available !== false).length} compatible with this CPU</span></div>
        <div class="stat"><span class="stat-label">Updates available</span><span class="stat-value">${Number(summary.updatesAvailable || 0)}</span><span class="stat-sub">Checked from the registry</span></div>
        <div class="stat"><span class="stat-label">Custom &amp; shortcuts</span><span class="stat-value">${all.custom.length + all.tiles.length}</span><span class="stat-sub">${all.custom.length} custom · ${all.tiles.length} shortcuts</span></div>
      </div>
      <div class="tabs" role="tablist">
        <button class="tab${tab === 'catalog' ? ' active' : ''}" role="tab" aria-selected="${tab === 'catalog'}" data-tab="catalog" type="button">Catalog <span class="muted">(${all.catalog.length})</span></button>
        <button class="tab${tab === 'custom' ? ' active' : ''}" role="tab" aria-selected="${tab === 'custom'}" data-tab="custom" type="button">Custom apps <span class="muted">(${all.custom.length})</span></button>
        <button class="tab${tab === 'tiles' ? ' active' : ''}" role="tab" aria-selected="${tab === 'tiles'}" data-tab="tiles" type="button">Shortcuts <span class="muted">(${all.tiles.length})</span></button>
      </div>
      <div id="apps-panel">${tab === 'catalog' ? renderCatalog() : tab === 'custom' ? renderCustom() : renderTiles()}</div>`
    bind()
  }

  function bind() {
    container.querySelectorAll('[data-tab]').forEach((button) => {
      button.addEventListener('click', () => {
        if (tab === 'custom' && customForm) {
          readCustomForm()
          if (!customForm.id) customForm = null
        }
        tab = button.dataset.tab
        customForm = null
        tileForm = null
        preflight = null
        draw()
      })
    })
    container.querySelector('#check-updates')?.addEventListener('click', async () => {
      refreshing = true
      draw()
      try {
        const result = await api('/api/services/update-check-all', { method: 'POST' })
        const list = result.results || []
        const available = list.filter((item) => item.ok && item.latest && item.latest !== item.current)
        const failed = list.filter((item) => !item.ok)
        toast(available.length ? `${available.length} update${available.length === 1 ? '' : 's'} available.` : 'All installed apps are up to date.')
        if (failed.length) toast(`${failed.length} image check${failed.length === 1 ? '' : 's'} failed; details are on each app page.`, 'err')
        await reload()
      } catch (error) {
        toast(error.message, 'err')
      } finally {
        refreshing = false
        draw()
      }
    })

    // Catalog
    const searchInput = container.querySelector('#catalog-search')
    searchInput?.addEventListener('input', () => {
      search = searchInput.value
      const list = container.querySelector('#catalog-list')
      if (list) list.innerHTML = catalogListHtml()
      bindInstallButtons()
    })
    container.querySelector('#catalog-category')?.addEventListener('change', (event) => {
      category = event.target.value
      const list = container.querySelector('#catalog-list')
      if (list) list.innerHTML = catalogListHtml()
      bindInstallButtons()
    })
    container.querySelector('#catalog-installed')?.addEventListener('change', (event) => {
      installedOnly = event.target.checked
      const list = container.querySelector('#catalog-list')
      if (list) list.innerHTML = catalogListHtml()
      bindInstallButtons()
    })

    // Custom app form
    const customNew = container.querySelector('#custom-new') || container.querySelector('#custom-new-2')
    customNew?.addEventListener('click', () => {
      customForm = blankCustomForm()
      preflight = null
      draw()
    })
    container.querySelector('[data-custom-cancel]')?.addEventListener('click', () => {
      customForm = null
      preflight = null
      draw()
    })
    container.querySelector('#cf-suggest-port')?.addEventListener('click', async () => {
      try {
        readCustomForm()
        const result = await api('/api/services/suggest-port')
        customForm.ports = `${result.port}:8080`
        draw()
        toast(`Suggested free port ${result.port}. Set the container port to match your image.`)
      } catch (error) {
        toast(error.message, 'err')
      }
    })
    container.querySelector('#cf-preflight')?.addEventListener('click', async () => {
      try {
        readCustomForm()
        const payload = payloadFromForm(customForm)
        const result = await api('/api/custom-apps/preflight', { method: 'POST', body: payload })
        preflight = result.preflight || result
        draw()
      } catch (error) {
        toast(error.message, 'err')
      }
    })
    container.querySelector('#cf-save')?.addEventListener('click', async () => {
      try {
        readCustomForm()
        const payload = payloadFromForm(customForm)
        saving = true
        draw()
        if (customForm.id) {
          await api(`/api/custom-apps/${encodeURIComponent(customForm.id)}`, { method: 'PUT', body: payload })
          toast('Changes saved. The container is being recreated.')
        } else {
          await api('/api/custom-apps', { method: 'POST', body: payload })
          toast('Custom app created. Pulling the image and starting the container.')
        }
        customForm = null
        preflight = null
        await reload()
      } catch (error) {
        toast(error.message, 'err')
        saving = false
        draw()
      }
    })
    container.querySelectorAll('[data-custom-edit]').forEach((button) => {
      button.addEventListener('click', () => {
        const target = groups().custom.find((service) => service.id === button.dataset.customEdit)
        if (!target) return
        customForm = formFromService(target)
        preflight = null
        draw()
      })
    })
    container.querySelectorAll('[data-custom-discard]').forEach((button) => {
      button.addEventListener('click', async () => {
        const target = groups().custom.find((service) => service.id === button.dataset.customDiscard)
        if (!target) return
        const ok = await confirmDialog({ title: 'Discard custom app?', message: `Discard “${target.friendlyName}”? It is not installed, so only its definition is removed.`, confirmLabel: 'Discard', danger: true })
        if (!ok) return
        try {
          await api(`/api/custom-apps/${encodeURIComponent(target.id)}`, { method: 'DELETE' })
          toast('Custom app discarded.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })

    // Shortcuts
    container.querySelector('#tile-new')?.addEventListener('click', () => {
      tileForm = blankTileForm()
      draw()
    })
    container.querySelector('[data-tile-cancel]')?.addEventListener('click', () => {
      tileForm = null
      draw()
    })
    container.querySelector('#tf-save')?.addEventListener('click', async () => {
      if (!tileForm) return
      const get = (id) => container.querySelector(`#${id}`)?.value
      const payload = {
        friendlyName: get('tf-name') || '',
        url: (get('tf-url') || '').trim(),
        description: get('tf-desc') || '',
        icon: get('tf-icon') || 'link',
        color: get('tf-color') || '#f0a63a',
      }
      try {
        saving = true
        if (tileForm.id) await api(`/api/tiles/${encodeURIComponent(tileForm.id)}`, { method: 'PUT', body: payload })
        else await api('/api/tiles', { method: 'POST', body: payload })
        toast(tileForm.id ? 'Shortcut saved.' : 'Shortcut added.')
        tileForm = null
        await reload()
      } catch (error) {
        toast(error.message, 'err')
      } finally {
        saving = false
      }
    })
    container.querySelectorAll('[data-tile-edit]').forEach((button) => {
      button.addEventListener('click', () => {
        const target = groups().tiles.find((tile) => tile.id === button.dataset.tileEdit)
        if (!target) return
        tileForm = { id: target.id, friendlyName: target.friendlyName, url: target.url || target.uiLocation || '', description: target.description || '', icon: target.icon || 'link', color: target.linkColor || '#f0a63a' }
        draw()
      })
    })
    container.querySelectorAll('[data-tile-delete]').forEach((button) => {
      button.addEventListener('click', async () => {
        const target = groups().tiles.find((tile) => tile.id === button.dataset.tileDelete)
        if (!target) return
        const ok = await confirmDialog({ title: 'Remove shortcut?', message: `Remove “${target.friendlyName}”?`, confirmLabel: 'Remove', danger: true })
        if (!ok) return
        try {
          await api(`/api/tiles/${encodeURIComponent(target.id)}`, { method: 'DELETE' })
          toast('Shortcut removed.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
        }
      })
    })

    bindInstallButtons()
  }

  function bindInstallButtons() {
    container.querySelectorAll('[data-install]').forEach((button) => {
      if (button.dataset.bound) return
      button.dataset.bound = '1'
      button.addEventListener('click', async () => {
        const id = button.dataset.install
        button.disabled = true
        try {
          await api(`/api/services/${encodeURIComponent(id)}/install`, { method: 'POST' })
          toast('Installation started.')
          await reload()
        } catch (error) {
          toast(error.message, 'err')
          button.disabled = false
        }
      })
    })
  }

  async function reload() {
    if (saving) return
    try {
      await load()
    } catch (error) {
      toast(error.message, 'err')
    }
    draw()
  }

  async function refreshSilently() {
    if (refreshing || saving || customForm || tileForm) return
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return
    const busy = data.services.some((service) => BUSY.includes(service.installationStatus) || BUSY.includes(service.status))
    if (!busy) return
    const before = JSON.stringify(data.services.map((service) => [service.id, service.status, service.installationStatus, service.installed, service.availableUpdateVersion, service.lastError]))
    refreshing = true
    try {
      await load()
      if (!ctx.isActive()) return
    } catch {
      // ignore
    } finally {
      refreshing = false
    }
    const after = JSON.stringify(data.services.map((service) => [service.id, service.status, service.installationStatus, service.installed, service.availableUpdateVersion, service.lastError]))
    if (before !== after) draw()
  }

  draw()
  const offTick = ctx.onTick(() => { refreshSilently() })
  return () => offTick()
}
