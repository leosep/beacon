import { esc, fmtBytes, icon, iconSvg, appCard, jobBadge, statusLabel, toast } from '../ui.js'

function progressBar(job) {
  if (!job.totalBytes) {
    return job.status === 'running' ? '<div class="progress"><div class="progress-bar amber" style="width:35%"></div></div>' : ''
  }
  const percent = Math.max(0, Math.min(100, Math.round(job.progress || 0)))
  return `<div class="progress" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar${job.status === 'failed' ? ' err' : ''}" style="width:${percent}%"></div></div>`
}

export async function render(container, ctx) {
  const { api, state } = ctx
  let data
  let info = null
  try {
    data = await api('/api/dashboard')
  } catch (error) {
    container.innerHTML = `<div class="card"><h3>Dashboard unavailable</h3><p class="muted">${esc(error.message)}</p></div>`
    return
  }
  if (!ctx.isActive()) return
  try {
    info = await api('/api/system/info')
  } catch {
    info = null
  }
  if (!ctx.isActive()) return

  let lastRefresh = 0
  let refreshing = false

  function render() {
    const summary = data.summary || {}
    const services = data.services || []
    const installed = services.filter((service) => service.installed && !service.isLinkTile)
    const running = installed.filter((service) => service.status === 'running')
    const jobs = data.jobs || []
    const lib = data.library || {}
    const hostInfo = data.info || info || {}
    const host = hostInfo.host || {}
    const storage = hostInfo.storage || {}
    const usedPct = storage.totalBytes ? Math.min(100, Math.round((storage.usedBytes / storage.totalBytes) * 100)) : 0
    const deviceName = state.setup?.deviceName || state.product.name
    const updateCount = Number(summary.updatesAvailable || 0)

    const quickActions = [
      { href: '#/apps', icon: 'grid', label: 'Add an app', sub: 'Browse the app catalog' },
      { href: '#/library', icon: 'book', label: 'Grow the library', sub: 'Download ZIM packs and Wikipedia' },
      { href: '#/ai', icon: 'spark', label: 'Ask the assistant', sub: 'Chat with your documents' },
      { href: '#/maps', icon: 'globe', label: 'Set up maps', sub: 'Install offline regions' },
      { href: '#/settings?tab=backups', icon: 'hard-drive', label: 'Create a backup', sub: 'Save state and content' },
      { href: '#/jobs', icon: 'jobs', label: 'View jobs', sub: 'Follow downloads and installs' },
    ]

    container.innerHTML = `
      <div class="stack">
        <section class="hero">
          <img class="hero-mark" src="/brand/logo.svg" alt="">
          <h2>${esc(deviceName)} is ready</h2>
          <p>Offline knowledge, always on. Everything on this device is reachable from your local network — no cloud account needed.</p>
          <div class="chips" style="margin-top:12px">
            <span class="chip">Beacon ${esc(state.product.version || hostInfo.version || '')}</span>
            <span class="chip">${esc(state.hostArch || 'unknown')}</span>
            <span class="chip">${esc(state.setup?.profile || hostInfo.profile || 'generic')} profile</span>
            ${state.docker.simulated ? '<span class="chip amber">Simulation mode</span>' : ''}
            ${state.setup?.deviceName ? `<span class="chip">${esc(state.setup.deviceName)}</span>` : ''}
          </div>
        </section>

        <form class="card tight" action="#" id="dashboard-search"><div class="row">
          <input type="search" minlength="2" maxlength="200" required placeholder="Search books, documents and places" aria-label="Search books, documents and places" style="flex:1 1 220px">
          <button class="btn primary" type="submit">${icon('search')} Search</button></div></form>

        <div class="stats-grid">
          <div class="stat">
            <span class="stat-label">Apps running</span>
            <span class="stat-value">${running.length}<span class="muted" style="font-size:15px;font-weight:500"> / ${installed.length} installed</span></span>
            <span class="stat-sub">${Object.keys(data.services || {}).length ? `${services.filter((s) => !s.isCustom && !s.isLinkTile && s.installed).length} from the catalog` : ''}</span>
          </div>
          <div class="stat">
            <span class="stat-label">Updates available</span>
            <span class="stat-value">${updateCount}</span>
            <span class="stat-sub">${updateCount ? '<a href="#/settings?tab=updates">Review updates</a>' : 'Apps are up to date'}</span>
          </div>
          <div class="stat">
            <span class="stat-label">Library files</span>
            <span class="stat-value">${Number(lib.zims || 0)}</span>
            <span class="stat-sub">${lib.kiwixInstalled ? 'Kiwix reader installed' : 'Install the Kiwix Reader app'}</span>
          </div>
          <div class="stat">
            <span class="stat-label">Knowledge documents</span>
            <span class="stat-value">${Number(lib.documents || 0)}</span>
            <span class="stat-sub">${Number(lib.chats || 0)} conversations saved</span>
          </div>
          <div class="stat">
            <span class="stat-label">Maps</span>
            <span class="stat-value">${lib.world ? 'World' : '—'}${lib.mapRegions ? ` + ${Number(lib.mapRegions)}` : ''}</span>
            <span class="stat-sub">${Number(lib.markers || 0)} saved markers</span>
          </div>
          <div class="stat">
            <span class="stat-label">Active jobs</span>
            <span class="stat-value">${state.jobs.active}</span>
            <span class="stat-sub">${state.jobs.running} running · ${state.jobs.queued} queued</span>
          </div>
        </div>

        <section>
          <h2 class="section-title">Quick actions</h2>
          <div class="grid compact">
            ${quickActions.map((action) => `<a class="card clickable" href="${action.href}" style="color:inherit;text-decoration:none;display:flex;gap:11px;align-items:center">
              <span class="app-icon" style="width:36px;height:36px;border-radius:10px">${iconSvg(action.icon)}</span>
              <span class="grow"><strong style="display:block;font-size:14px">${esc(action.label)}</strong><span class="small muted">${esc(action.sub)}</span></span>
            </a>`).join('')}
          </div>
        </section>

        <section>
          <div class="row between" style="margin-bottom:10px">
            <h2 class="section-title" style="margin:0">Your apps</h2>
            <a class="btn small ghost" href="#/apps">${icon('plus')} Apps</a>
          </div>
          ${services.filter((service) => service.installed || service.isLinkTile).length
            ? `<div class="grid wide">${services.filter((service) => service.installed || service.isLinkTile).map((service) => appCard(service, {
                titleHref: service.isLinkTile ? null : `#/app/${encodeURIComponent(service.id)}`,
                actions: service.isLinkTile ? '' : `<a class="btn small ghost" href="#/app/${encodeURIComponent(service.id)}">Details</a>`,
              })).join('')}</div>`
            : `<div class="empty">
                ${icon('grid')}
                <strong>No apps installed yet</strong>
                <span>Install the Kiwix reader, notes, courses and more.</span>
                <a class="btn primary mt" href="#/apps">${icon('plus')} Browse apps</a>
              </div>`}
        </section>

        <div class="grid two">
          <section class="card">
            <div class="card-head">
              <h3>${icon('jobs')} Recent jobs</h3>
              <a class="btn small ghost" href="#/jobs">All jobs</a>
            </div>
            ${jobs.length ? `<div class="stack-sm">${jobs.slice(0, 5).map((job) => `
              <div class="job-card">
                <div class="row between" style="flex-wrap:nowrap;align-items:flex-start">
                  <div class="grow">
                    <div class="job-title truncate">${esc(job.title)}</div>
                    <div class="job-meta">${esc(job.message || statusLabel(job.status))}${job.totalBytes ? ` · ${esc(fmtBytes(job.bytes || 0))} of ${esc(fmtBytes(job.totalBytes))}` : ''}${job.error ? ` · ${esc(job.error)}` : ''}</div>
                  </div>
                  ${jobBadge(job)}
                </div>
                ${['running', 'queued'].includes(job.status) || job.status === 'failed' ? progressBar(job) : ''}
              </div>`).join('')}</div>`
              : '<p class="muted small" style="margin:0">No jobs yet. Installs, downloads, model pulls and map builds show up here.</p>'}
          </section>

          <section class="card">
            <div class="card-head">
              <h3>${icon('cpu')} This device</h3>
              <a class="btn small ghost" href="#/settings">Settings</a>
            </div>
            <dl class="kv">
              <dt>Host</dt><dd>${esc(host.hostname || 'This device')} · ${esc(host.osRelease || '')}</dd>
              <dt>CPU</dt><dd>${esc(String(host.cpus || '—'))} cores — ${esc(host.cpuModel || 'Unknown')}</dd>
              <dt>Memory</dt><dd>${esc(fmtBytes(host.memoryTotalBytes))} total · ${esc(fmtBytes(host.memoryFreeBytes))} free</dd>
              <dt>Uptime</dt><dd>${esc(host.uptimeSec ? `${Math.floor(host.uptimeSec / 3600)} h` : '—')}</dd>
              <dt>Storage</dt><dd>${esc(fmtBytes(storage.freeBytes))} free of ${esc(fmtBytes(storage.totalBytes))}</dd>
            </dl>
            <div class="progress mt" title="Disk usage"><div class="progress-bar${usedPct > 88 ? ' err' : usedPct > 72 ? ' amber' : ''}" style="width:${usedPct}%"></div></div>
            <div class="row between mt small muted"><span>${usedPct}% used</span><span class="mono">${esc(storage.dir || '')}</span></div>
            ${(hostInfo.urls || []).length ? `<div class="chips mt">${hostInfo.urls.map((url) => `<span class="chip mono">${esc(url)}</span>`).join('')}</div>` : ''}
            ${hostInfo.library ? `<div class="chips mt"><span class="chip">${Number(hostInfo.library.mapsInstalled || 0)} maps</span><span class="chip">${Number(hostInfo.library.documents || 0)} documents</span></div>` : ''}
          </section>
        </div>

        ${lib.kiwixInstalled === false ? `<section class="notice warn row between">
          <span>${icon('book')} The Kiwix Reader app is not installed yet. Install it to read downloaded ZIM files offline.</span>
          <a class="btn small primary" href="#/apps">Browse apps</a>
        </section>` : ''}
      </div>`
  }

  container.addEventListener('submit', (event) => {
    if (event.target.id !== 'dashboard-search') return
    event.preventDefault()
    ctx.navigate(`#/search?q=${encodeURIComponent(event.target.querySelector('input').value.trim())}`)
  }, { signal: ctx.signal })

  async function refresh(silent = true) {
    // Redrawing would erase what someone is typing.
    if (container.querySelector('#dashboard-search input')?.value) return
    if (refreshing) return
    refreshing = true
    try {
      const next = await api('/api/dashboard')
      if (!ctx.isActive()) return
      data = next
      render()
    } catch (error) {
      if (!silent) toast(error.message, 'err')
    } finally {
      refreshing = false
    }
  }

  render()
  const off = ctx.onTick(async () => {
    if (!ctx.isActive()) return
    if (state.jobs.active === 0 && Date.now() - lastRefresh < 12_000) return
    if (Date.now() - lastRefresh < 2500) return
    lastRefresh = Date.now()
    await refresh(true)
  })
  return () => off()
}
