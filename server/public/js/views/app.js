import { esc, fmtBytes, timeAgo, icon, iconSvg, statusBadge, serviceStatusBadge, serviceUrl, serviceIcon, CATEGORY_ICONS, toast, openModal, confirmDialog } from '../ui.js'

const BUSY = ['installing', 'updating', 'uninstalling']

export async function render(container, ctx) {
  const id = ctx.params[0]
  const { api } = ctx
  let service = null
  let preflight = null
  let versions = null
  let showVersions = false
  let tab = 'logs' === ctx.query.tab ? 'logs' : 'overview'
  let logs = null
  let logsError = null
  let stats = null
  let pollTimer = null
  let pollUntil = 0
  let lastSerialized = ''
  let disposed = false

  async function loadService() {
    service = await api(`/api/services/${encodeURIComponent(id)}`)
    return service
  }

  try {
    service = await loadService()
  } catch (error) {
    if (!ctx.isActive()) return
    container.innerHTML = `<div class="stack">
      <a class="breadcrumb" href="#/apps">${icon('arrowLeft')} Apps</a>
      <div class="card"><h3>App not found</h3><p class="muted">${esc(error.message)}</p></div>
    </div>`
    return
  }
  if (!ctx.isActive()) return
  ctx.setTitle(service.friendlyName)
  if (!service.isLinkTile) {
    preflight = await api(`/api/services/${encodeURIComponent(id)}/preflight`, { method: 'POST' }).catch(() => null)
  }
  lastSerialized = JSON.stringify(service)

  function isBusy() {
    return BUSY.includes(service.installationStatus) || BUSY.includes(service.status)
  }

  function startPolling(ms = 12000) {
    pollUntil = Math.max(pollUntil, Date.now() + ms)
    if (pollTimer) return
    pollTimer = setInterval(async () => {
      if (disposed || !ctx.isActive()) return
      if (Date.now() > pollUntil && !isBusy()) {
        clearInterval(pollTimer)
        pollTimer = null
        return
      }
      try {
        const next = await api(`/api/services/${encodeURIComponent(id)}`)
        if (disposed || !ctx.isActive()) return
        const serialized = JSON.stringify(next)
        const changed = serialized !== lastSerialized
        service = next
        if (changed) {
          lastSerialized = serialized
          draw()
          if (tab === 'overview') refreshPreflightLater()
        }
        if (!isBusy() && Date.now() > pollUntil) {
          clearInterval(pollTimer)
          pollTimer = null
        }
      } catch {
        // keep polling until timeout
      }
    }, 1500)
  }

  async function refreshPreflightLater() {
    preflight = await api(`/api/services/${encodeURIComponent(id)}/preflight`, { method: 'POST' }).catch(() => preflight)
  }

  function preflightHtml() {
    if (!preflight) return ''
    const notes = []
    if (!preflight.arch?.supported) {
      notes.push(`<div class="notice err">${icon('alert')} This app is published for ${esc((preflight.arch.required || []).join(', '))} only. This host is ${esc(preflight.arch.host || 'unknown')}.</div>`)
    }
    if (!preflight.dockerAvailable) {
      notes.push(`<div class="notice warn">${icon('alert')} Docker is not reachable, so this app cannot be installed right now.</div>`)
    }
    for (const conflict of preflight.portConflicts || []) {
      notes.push(`<div class="notice warn">${icon('alert')} Port ${esc(String(conflict.port))} is already published by <span class="mono">${esc(conflict.usedBy)}</span>.</div>`)
    }
    for (const warning of preflight.resourceWarnings || []) {
      notes.push(`<div class="notice warn">${icon('alert')} ${esc(warning.message || warning)}</div>`)
    }
    return notes.length ? `<div class="stack-sm mb">${notes.join('')}</div>` : ''
  }

  function actionButtons() {
    const buttons = []
    if (service.isLinkTile) {
      buttons.push(`<button class="btn danger" data-action="remove-tile" type="button">${icon('trash')} Remove shortcut</button>`)
      return buttons.join('')
    }
    const busy = isBusy()
    const url = serviceUrl(service)
    if (!service.installed) {
      if (service.installationStatus === 'error') {
        buttons.push(`<button class="btn primary" data-action="install" type="button" ${busy || preflight?.canInstall === false ? 'disabled' : ''}>${icon('refresh')} Retry install</button>`)
        if (service.isCustom) buttons.push(`<button class="btn danger" data-action="discard" type="button">${icon('trash')} Discard</button>`)
      } else if (!busy) {
        const canInstall = service.available !== false && preflight ? preflight.canInstall : true
        buttons.push(`<button class="btn primary" data-action="install" type="button" ${canInstall ? '' : 'disabled'}>${icon('download')} Install</button>`)
      }
      if (service.isCustom && busy) buttons.push('<span class="status installing"><span class="dot"></span>Installing…</span>')
    } else {
      if (url && service.status === 'running') {
        buttons.push(`<a class="btn teal" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')} Open app</a>`)
      }
      if (service.status === 'running') {
        buttons.push(`<button class="btn" data-action="restart" type="button" ${busy ? 'disabled' : ''}>${icon('restart')} Restart</button>`)
        buttons.push(`<button class="btn" data-action="stop" type="button" ${busy ? 'disabled' : ''}>${icon('stop')} Stop</button>`)
      } else if (service.status === 'missing') {
        buttons.push(`<button class="btn primary" data-action="install" type="button" ${busy ? 'disabled' : ''}>${icon('refresh')} Recreate container</button>`)
      } else if (service.installed) {
        buttons.push(`<button class="btn teal" data-action="start" type="button" ${busy ? 'disabled' : ''}>${icon('play')} Start</button>`)
      }
      if (service.isCustom) {
        buttons.push(`<a class="btn ghost" href="#/apps?tab=custom&edit=${encodeURIComponent(service.id)}">${icon('edit')} Edit</a>`)
      }
      buttons.push(`<button class="btn danger" data-action="uninstall" type="button" ${busy ? 'disabled' : ''}>${icon('trash')} Uninstall</button>`)
    }
    return buttons.join('')
  }

  function overviewTab() {
    const url = serviceUrl(service)
    const ports = (service.ports || []).map((port) => `<span class="chip mono">${esc(String(port.host))} → ${esc(String(port.container))}/${esc(port.protocol || 'tcp')}</span>`).join('')
    const volumes = (service.volumes || []).map((volume) => `<span class="chip mono">${esc(String(volume.source || volume.file || ''))} → ${esc(String(volume.target || ''))}${volume.readOnly ? ' (read-only)' : ''}</span>`).join('')
    const deps = (service.dependsOn || []).map((dep) => `<span class="chip">${esc(dep)}</span>`).join('')
    const updateAvailable = Boolean(service.availableUpdateVersion && service.installed && service.availableUpdateVersion !== service.installedImage)
    const hasUpdate = Boolean(service.availableUpdateVersion)
    return `
      <div class="grid two">
        <section class="card">
          <div class="card-head"><h3>${icon('box')} Container</h3></div>
          <dl class="kv">
            <dt>Container</dt><dd class="mono">${esc(service.containerName || '—')}</dd>
            <dt>Image</dt><dd class="mono wrap-any">${esc(service.installedImage || service.image || '—')}</dd>
            ${service.sourceRepo ? `<dt>Source</dt><dd><a href="${esc(service.sourceRepo)}" target="_blank" rel="noopener noreferrer">${esc(service.sourceRepo)}</a></dd>` : ''}
            <dt>Category</dt><dd>${esc(service.category || '—')}${service.isCustom ? ' · custom container' : ''}</dd>
            <dt>Required CPU</dt><dd>${esc((service.architectures || ['all']).join(', '))}</dd>
            <dt>Footprint</dt><dd>~${esc(String(service.minMemoryMB || 0))} MB RAM · ~${esc(String(service.minDiskMB || 0))} MB disk</dd>
            ${service.installedAt ? `<dt>Installed</dt><dd>${esc(timeAgo(service.installedAt))}</dd>` : ''}
            ${service.lastError ? `<dt>Last error</dt><dd style="color:var(--err)">${esc(service.lastError)}</dd>` : ''}
          </dl>
          ${ports ? `<div class="mt"><div class="field-label">Published ports</div><div class="chips" style="margin-top:5px">${ports}</div></div>` : ''}
          ${volumes ? `<div class="mt"><div class="field-label">Storage</div><div class="chips" style="margin-top:5px">${volumes}</div></div>` : ''}
          ${deps ? `<div class="mt"><div class="field-label">Installed automatically with</div><div class="chips" style="margin-top:5px">${deps}</div></div>` : ''}
          ${service.notes ? `<div class="notice mt small">${esc(service.notes)}</div>` : ''}
        </section>

        <div class="stack-sm">
          <section class="card">
            <div class="card-head"><h3>${icon('link')} Address</h3></div>
            ${url ? `<p class="small muted" style="margin-bottom:8px">The address where this app is reachable from your LAN:</p>
              <div class="row nowrap-row"><input class="mono" type="text" readonly value="${esc(url)}" aria-label="App URL"><a class="btn small teal" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')} Open</a></div>`
              : '<p class="small muted">No browser address is published for this app. It is reached by other apps on the internal network only.</p>'}
            ${service.internalUrl ? `<p class="small muted" style="margin-top:8px;margin-bottom:0">Internal URL: <span class="mono">${esc(service.internalUrl)}</span></p>` : ''}
            ${!service.isLinkTile ? `<div class="field mt">
              <label for="custom-url">Custom URL <span class="muted">(optional)</span></label>
              <div class="row nowrap-row"><input id="custom-url" type="url" placeholder="http://192.168.1.20:8090" value="${esc(service.customUrl || '')}"><button class="btn small" id="save-custom-url" type="button">Save</button></div>
              <span class="hint">Use this when you reach the app through a reverse proxy or a different hostname.</span>
            </div>` : ''}
          </section>

          ${service.isLinkTile ? '' : updateCard(hasUpdate, updateAvailable)}
        </div>
      </div>

      ${service.isLinkTile || service.isCustom ? '' : envCard()}
    `
  }

  function updateCard(hasUpdate, updateAvailable) {
    if (!service.installed) return ''
    const eligible = service.autoUpdateEligible !== false
    const options = versions?.candidates?.length
      ? `<select id="version-select" aria-label="Version"><option value="">Latest (${esc(versions.latest || 'unknown')})</option>${versions.candidates.map((candidate) => `<option value="${esc(candidate)}"${candidate === versions.current ? ' selected' : ''}>${esc(candidate)}${candidate === versions.current ? ' (installed)' : ''}</option>`).join('')}</select>
         <button class="btn small primary" data-action="update" type="button">${icon('download')} Install version</button>`
      : `<button class="btn small primary" data-action="update" type="button">${icon('refresh')} Update to latest</button>`
    return `<section class="card">
      <div class="card-head"><h3>${icon('refresh')} Updates</h3>${hasUpdate ? '<span class="status running"><span class="dot"></span>Update available</span>' : ''}</div>
      <dl class="kv">
        <dt>Current version</dt><dd class="mono">${esc(service.installedImage || '—')}</dd>
        <dt>Latest known</dt><dd>${service.availableUpdateVersion ? `<span class="chip amber mono">${esc(service.availableUpdateVersion)}</span>` : '<span class="muted">Not checked yet</span>'}</dd>
        <dt>Last check</dt><dd>${esc(service.updateCheckedAt ? timeAgo(service.updateCheckedAt) : 'never')}</dd>
      </dl>
      ${service.updateCheckError ? `<div class="notice warn mt small">${icon('alert')} ${esc(service.updateCheckError)}</div>` : ''}
      ${updateAvailable ? `<div class="notice ok mt small">Version ${esc(service.availableUpdateVersion)} is available. Updating recreates the container; data in storage volumes is kept.</div>` : ''}
      <div class="row mt">
        <button class="btn small" data-action="check-update" type="button">${icon('search')} Check registry</button>
        <button class="btn small ghost" data-action="load-versions" type="button">Show versions</button>
        ${showVersions && versions ? `<span class="small muted">Checked ${esc(timeAgo(versions.checkedAt))}${versions.checkedCount ? ` · ${esc(String(versions.checkedCount))} tags` : ''}</span>` : ''}
      </div>
      ${showVersions && versions ? `<div class="row mt">${options}</div>` : ''}
      ${versions && !versions.candidates?.length ? '<p class="small muted mt">The registry lists no other candidate versions for this image.</p>' : ''}
      ${hasUpdate || showVersions ? `<div class="row mt">${showVersions ? '' : `<button class="btn small primary" data-action="update" type="button">${icon('download')} Update to ${esc(service.availableUpdateVersion)}</button>`}</div>` : ''}
      ${eligible ? `<label class="check mt"><input type="checkbox" id="auto-update" ${service.autoUpdateEnabled ? 'checked' : ''}><span>Include this app in scheduled automatic updates<small>Runs during the update window in Settings when the global switch is on.</small></span></label>` : '<p class="small muted mt" style="margin-bottom:0">This app is not eligible for automatic updates.</p>'}
    </section>`
  }

  function envCard() {
    const envText = (service.env || []).join('\n')
    return `<section class="card mt">
      <div class="card-head"><h3>${icon('settings')} Environment overrides</h3><button class="btn small primary" data-action="save-env" type="button">Save and recreate</button></div>
      <div class="field">
        <label for="env-text">Environment variables (one KEY=value per line)</label>
        <textarea id="env-text" class="mono" rows="5" spellcheck="false" placeholder="TZ=Europe/Madrid">${esc(envText)}</textarea>
        <span class="hint">These are the variables the container runs with. Changing them recreates an installed container so the new values apply; app data is kept.</span>
      </div>
    </section>`
  }

  async function refreshLogs() {
    if (disposed || !ctx.isActive() || service.isLinkTile || !service.installed) return
    const tail = container.querySelector('#log-tail')?.value || '200'
    const logView = container.querySelector('#log-view')
    try {
      const [logResult, statResult] = await Promise.all([
        api(`/api/services/${encodeURIComponent(id)}/logs?tail=${encodeURIComponent(tail)}`),
        api(`/api/services/${encodeURIComponent(id)}/stats`).catch(() => null),
      ])
      if (disposed || !ctx.isActive()) return
      logs = logResult.logs || ''
      logsError = null
      stats = statResult?.stats || null
      if (logView) {
        logView.textContent = logs || 'No log output yet.'
        logView.scrollTop = logView.scrollHeight
      }
    } catch (error) {
      logsError = error.message
      if (logView) logView.textContent = error.message
    }
    drawStats()
  }

  function drawStats() {
    const row = container.querySelector('#stats-row')
    if (!row) return
    if (!stats) {
      row.innerHTML = service.installed && service.status === 'running' ? '' : '<span class="chip">Container is not running — no live statistics.</span>'
      return
    }
    row.innerHTML = `
      <span class="chip">CPU <strong>${esc(stats.CPUPerc || '—')}</strong></span>
      <span class="chip">Memory <strong>${esc(stats.MemUsage || '—')}</strong>${stats.MemPerc ? ` (${esc(stats.MemPerc)})` : ''}</span>
      <span class="chip">Network <strong>${esc(stats.NetIO || '—')}</strong></span>
      <span class="chip">Block I/O <strong>${esc(stats.BlockIO || '—')}</strong></span>
      <span class="chip">PIDs <strong>${esc(stats.PIDs || '—')}</strong></span>`
  }

  function bind() {
    container.querySelectorAll('[data-action]').forEach((button) => {
      button.addEventListener('click', async () => {
        const action = button.dataset.action
        if (action === 'refresh-logs') {
          button.disabled = true
          await refreshLogs()
          button.disabled = false
          return
        }
        try {
          if (action === 'install') {
            await api(`/api/services/${encodeURIComponent(id)}/install`, { method: 'POST' })
            toast('Installation started.')
            await act()
          } else if (['start', 'stop', 'restart'].includes(action)) {
            await api(`/api/services/${encodeURIComponent(id)}/${action}`, { method: 'POST' })
            toast(action === 'start' ? 'Starting…' : action === 'stop' ? 'Stopping…' : 'Restarting…')
            await act()
          } else if (action === 'check-update') {
            button.disabled = true
            const result = await api(`/api/services/${encodeURIComponent(id)}/update-check`)
            if (result.latest && result.latest !== result.current) toast(`Update available: ${result.latest}`)
            else toast('This app is already on the latest version.')
            versions = result
            await reload()
          } else if (action === 'load-versions') {
            button.disabled = true
            versions = await api(`/api/services/${encodeURIComponent(id)}/versions`)
            showVersions = true
            await reload()
          } else if (action === 'update') {
            const selected = container.querySelector('#version-select')?.value || null
            await api(`/api/services/${encodeURIComponent(id)}/update`, { method: 'POST', body: { version: selected } })
            toast('Update started. The container is recreated with the new image.')
            versions = null
            showVersions = false
            await act()
          } else if (action === 'uninstall') {
            await uninstallFlow()
          } else if (action === 'discard') {
            const ok = await confirmDialog({ title: 'Discard custom app?', message: `“${service.friendlyName}” is not installed. Discarding removes its definition.`, confirmLabel: 'Discard', danger: true })
            if (!ok) return
            await api(`/api/custom-apps/${encodeURIComponent(id)}`, { method: 'DELETE' })
            toast('Custom app discarded.')
            ctx.navigate('#/apps?tab=custom')
          } else if (action === 'remove-tile') {
            const ok = await confirmDialog({ title: 'Remove shortcut?', message: `Remove the shortcut “${service.friendlyName}”? Apps are not affected.`, confirmLabel: 'Remove', danger: true })
            if (!ok) return
            await api(`/api/tiles/${encodeURIComponent(id)}`, { method: 'DELETE' })
            toast('Shortcut removed.')
            ctx.navigate('#/apps?tab=tiles')
          } else if (action === 'save-env') {
            const text = container.querySelector('#env-text')?.value || ''
            button.disabled = true
            await api(`/api/services/${encodeURIComponent(id)}/env`, { method: 'PUT', body: { env: text } })
            toast(service.installed ? 'Overrides saved. The container is being recreated.' : 'Environment overrides saved.')
            await act()
          }
        } catch (error) {
          toast(error.message, 'err')
          button.disabled = false
        }
      })
    })
    container.querySelector('#save-custom-url')?.addEventListener('click', async (event) => {
      const button = event.currentTarget
      try {
        button.disabled = true
        const value = container.querySelector('#custom-url')?.value || ''
        await api(`/api/services/${encodeURIComponent(id)}/custom-url`, { method: 'PUT', body: { customUrl: value.trim() || null } })
        toast(value.trim() ? 'Custom URL saved.' : 'Custom URL cleared.')
        await reload()
      } catch (error) {
        toast(error.message, 'err')
        button.disabled = false
      }
    })
    container.querySelector('#auto-update')?.addEventListener('change', async (event) => {
      const enabled = event.target.checked
      try {
        await api(`/api/services/${encodeURIComponent(id)}/auto-update`, { method: 'PUT', body: { enabled } })
        toast(enabled ? 'Included in automatic updates.' : 'Excluded from automatic updates.')
        await reload()
      } catch (error) {
        event.target.checked = !enabled
        toast(error.message, 'err')
      }
    })
    container.querySelector('#log-tail')?.addEventListener('change', () => refreshLogs())
  }

  async function uninstallFlow() {
    let purge = false
    openModal({
      title: `Uninstall ${service.friendlyName}?`,
      body: `<p>The container is removed. Downloaded files you added yourself are never deleted automatically.</p>
        <label class="check mt"><input type="checkbox" id="uninstall-purge"><span>Also delete this app's data folder<small>Everything in <span class="mono">storage/${esc((service.volumes || []).find((volume) => volume.purge)?.source || '(no purgable volume)')}</span> is removed.</small></span></label>`,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        { label: 'Uninstall', kind: 'danger', onClick: async () => {
          try {
            await api(`/api/services/${encodeURIComponent(id)}/uninstall`, { method: 'POST', body: { purge } })
            toast(service.isCustom ? 'Custom app removed.' : 'Uninstall started.')
            if (service.isCustom) ctx.navigate('#/apps?tab=custom')
            else await act()
          } catch (error) {
            toast(error.message, 'err')
          }
        } },
      ],
      onMount: (dialog) => {
        dialog.querySelector('#uninstall-purge')?.addEventListener('change', (event) => { purge = event.target.checked })
      },
    })
  }

  async function act() {
    pollUntil = Date.now() + 12000
    try {
      await loadService()
      lastSerialized = JSON.stringify(service)
    } catch {
      // ignore
    }
    draw()
    startPolling()
  }

  async function reload() {
    try {
      await loadService()
      lastSerialized = JSON.stringify(service)
      preflight = await api(`/api/services/${encodeURIComponent(id)}/preflight`, { method: 'POST' }).catch(() => preflight)
    } catch {
      // ignore
    }
    draw()
  }

  function draw() {
    if (disposed || !ctx.isActive()) return
    const iconName = serviceIcon(service.icon || CATEGORY_ICONS[service.category] || 'box')
    const url = serviceUrl(service)
    const busy = isBusy()
    container.innerHTML = `
      <a class="breadcrumb" href="#/apps">${icon('arrowLeft')} Apps</a>
      <div class="detail-head">
        <span class="app-icon">${iconSvg(iconName)}</span>
        <div class="grow">
          <h2 class="detail-title">${esc(service.friendlyName)} <span style="font-size:15px;vertical-align:middle">${serviceStatusBadge(service)}</span></h2>
          <div class="row gap-sm" style="margin-top:5px">
            ${service.poweredBy ? `<span class="muted">${esc(service.poweredBy)}</span>` : ''}
            ${service.isCustom ? '<span class="chip">Custom container</span>' : ''}
            ${service.isDependency ? '<span class="chip">Dependency</span>' : ''}
            ${service.available === false ? '<span class="chip err">Not available on this CPU</span>' : ''}
          </div>
        </div>
        <div class="detail-actions">${actionButtons()}</div>
      </div>
      <p class="muted" style="max-width:78ch;margin-bottom:16px">${esc(service.description || '')}</p>
      ${busy ? `<div class="notice mt mb"><span class="spinner" style="margin-right:8px;vertical-align:-2px"></span>${esc(service.installationStatus === 'installing' ? 'Installing — this can take a few minutes on a Raspberry Pi.' : service.installationStatus === 'updating' ? 'Updating — the container is being recreated.' : 'Working…')}</div>` : ''}
      ${!service.installed ? preflightHtml() : ''}
      <div class="tabs" role="tablist">
        <button class="tab${tab === 'overview' ? ' active' : ''}" role="tab" aria-selected="${tab === 'overview'}" data-tab="overview" type="button">Overview</button>
        ${service.isLinkTile ? '' : `<button class="tab${tab === 'logs' ? ' active' : ''}" role="tab" aria-selected="${tab === 'logs'}" data-tab="logs" type="button">Logs &amp; statistics</button>`}
      </div>
      ${tab === 'logs' ? (service.isLinkTile ? '' : `
        <section class="card">
          <div class="card-head"><h3>${icon('terminal')} Container logs</h3>
            <div class="row gap-sm">
              <label class="small muted" for="log-tail">Lines</label>
              <select id="log-tail" style="width:auto"><option value="100">100</option><option value="200" selected>200</option><option value="500">500</option></select>
              <button class="btn small" data-action="refresh-logs" type="button">${icon('refresh')} Refresh</button>
            </div>
          </div>
          <div id="stats-row" class="chips mb"></div>
          <pre id="log-view" class="log-view">${logs === null ? 'Loading logs…' : esc(logsError || logs || 'No log output yet.')}</pre>
        </section>`) : overviewTab()}
    `
    container.querySelectorAll('[data-tab]').forEach((button) => {
      button.addEventListener('click', () => {
        tab = button.dataset.tab
        draw()
        if (tab === 'logs') loadLogsTab()
      })
    })
    bind()
    if (tab === 'logs' && !service.isLinkTile) {
      drawStats()
      if (logs === null) loadLogsTab()
    }
  }

  async function loadLogsTab() {
    if (!service.installed) {
      logs = ''
      logsError = 'The container is not installed yet.'
      const view = container.querySelector('#log-view')
      if (view) view.textContent = logsError
      drawStats()
      return
    }
    await refreshLogs()
  }

  draw()
  if (isBusy()) startPolling()
  const offTick = ctx.onTick(() => {
    if (isBusy()) startPolling()
  })
  if (tab === 'logs' && service.installed) refreshLogs()

  return () => {
    disposed = true
    offTick()
    if (pollTimer) clearInterval(pollTimer)
  }
}
