import { esc, fmtBytes, fmtDuration, timeAgo, icon, iconSvg, jobBadge, statusLabel, toast, confirmDialog } from '../ui.js'

const TYPE_LABELS = {
  'zim.download': 'Library download',
  'maps.world': 'World map',
  'maps.region': 'Region map',
  'ollama.pull': 'Model pull',
  'rag.index': 'Document indexing',
  'rag.delete': 'Document cleanup',
}
const TYPE_ICONS = {
  'zim.download': 'book',
  'maps.world': 'globe',
  'maps.region': 'map-pin',
  'ollama.pull': 'spark',
  'rag.index': 'note',
  'rag.delete': 'trash',
}
const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'completed', label: 'Completed' },
  { id: 'failed', label: 'Failed' },
  { id: 'cancelled', label: 'Cancelled' },
]
const ACTIVE = new Set(['queued', 'running'])
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])

function jobPercent(job) {
  if (job.totalBytes) return Math.max(0, Math.min(100, Math.round((Number(job.bytes || 0) / Number(job.totalBytes)) * 100)))
  return Math.max(0, Math.min(100, Math.round(Number(job.progress || 0))))
}

function durationLabel(job) {
  if (!job.startedAt) return ''
  const end = job.finishedAt ? Date.parse(job.finishedAt) : Date.now()
  const start = Date.parse(job.startedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return ''
  return fmtDuration((end - start) / 1000)
}

function metaChips(job) {
  const meta = job.meta && typeof job.meta === 'object' ? job.meta : {}
  const chips = []
  for (const [key, value] of Object.entries(meta)) {
    if (value === null || value === undefined || typeof value === 'object') continue
    const text = String(value)
    if (!text || /^https?:\/\//i.test(text) || text.length > 80) continue
    chips.push(`<span class="chip">${esc(key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase())}: ${esc(text)}</span>`)
  }
  return chips.length ? `<div class="chips">${chips.join('')}</div>` : ''
}

export async function render(container, ctx) {
  const { api } = ctx
  let data = null
  let filter = FILTERS.some((item) => item.id === ctx.query.status) ? ctx.query.status : 'all'
  let typeFilter = 'all'
  let lastSnapshot = ''
  let polling = false
  let tickCount = 0

  async function load() {
    data = await api('/api/jobs?limit=200')
    lastSnapshot = snapshot()
  }

  try {
    await load()
  } catch (error) {
    if (!ctx.isActive()) return
    container.innerHTML = `<div class="card"><h3>Jobs unavailable</h3><p class="muted">${esc(error.message)}</p></div>`
    return
  }
  if (!ctx.isActive()) return

  function snapshot() {
    if (!data) return ''
    return JSON.stringify({
      counts: data.counts,
      concurrency: data.concurrency,
      jobs: (data.jobs || []).map((job) => [job.id, job.status, Math.round(Number(job.progress || 0)), job.bytes, job.totalBytes, job.message, job.error, job.finishedAt]),
    })
  }

  function visibleJobs() {
    const jobs = (data?.jobs || []).filter((job) => {
      if (typeFilter !== 'all' && job.type !== typeFilter) return false
      if (filter === 'all') return true
      if (filter === 'active') return ACTIVE.has(job.status)
      return job.status === filter
    })
    // Active jobs first, then newest first within each group.
    return [...jobs].sort((a, b) => {
      const aActive = ACTIVE.has(a.status) ? 0 : 1
      const bActive = ACTIVE.has(b.status) ? 0 : 1
      if (aActive !== bActive) return aActive - bActive
      return String(b.createdAt).localeCompare(String(a.createdAt))
    })
  }

  function filterLabel(id) {
    const counts = data?.counts || {}
    if (id === 'all') return (data?.jobs || []).length
    if (id === 'active') return Number(counts.queued || 0) + Number(counts.running || 0)
    return Number(counts[id] || 0)
  }

  function jobCardHtml(job) {
    const percent = jobPercent(job)
    const isActive = ACTIVE.has(job.status)
    const duration = durationLabel(job)
    const showBar = job.totalBytes > 0 || isActive || job.status === 'failed'
    const barClass = job.status === 'failed' ? ' err' : isActive ? ' amber' : ''
    const byteInfo = job.totalBytes
      ? `${fmtBytes(job.bytes || 0)} of ${fmtBytes(job.totalBytes)}`
      : job.bytes
        ? fmtBytes(job.bytes)
        : ''
    const buttons = []
    if (isActive) buttons.push(`<button type="button" class="btn small danger" data-job-action="cancel" data-id="${esc(job.id)}">${icon('stop')} Cancel</button>`)
    if (job.status === 'failed' || job.status === 'cancelled') buttons.push(`<button type="button" class="btn small" data-job-action="retry" data-id="${esc(job.id)}">${icon('restart')} Retry</button>`)
    if (TERMINAL.has(job.status)) buttons.push(`<button type="button" class="btn small ghost" data-job-action="remove" data-id="${esc(job.id)}">${icon('trash')} Remove</button>`)
    return `<article class="card job-card" data-job-id="${esc(job.id)}">
      <div class="job-top">
        <div class="row" style="align-items:flex-start;gap:11px;flex:1 1 240px;min-width:0;flex-wrap:nowrap">
          <span class="app-icon" style="width:38px;height:38px;border-radius:10px">${iconSvg(TYPE_ICONS[job.type] || 'jobs')}</span>
          <div class="grow" style="min-width:0">
            <div class="job-title">${esc(job.title)}</div>
            <div class="job-meta">${esc(TYPE_LABELS[job.type] || job.type)} · added ${esc(timeAgo(job.createdAt))}${duration ? ` · took ${esc(duration)}` : ''}</div>
          </div>
        </div>
        <div class="job-actions">
          ${jobBadge(job)}
          ${buttons.join('')}
        </div>
      </div>
      ${showBar ? `<div class="progress" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100" aria-label="Job progress"><div class="progress-bar${barClass}" style="width:${percent}%"></div></div>` : ''}
      <div class="row between small muted" style="gap:8px">
        <span>${esc(job.message || statusLabel(job.status))}${byteInfo ? ` · ${esc(byteInfo)}` : ''}</span>
        ${showBar ? `<span class="mono">${job.totalBytes ? `${percent}%` : isActive ? 'working…' : ''}</span>` : ''}
      </div>
      ${job.error ? `<div class="notice err small">${esc(job.error)}</div>` : ''}
      ${metaChips(job)}
    </article>`
  }

  function draw() {
    if (!ctx.isActive()) return
    const counts = data?.counts || {}
    const types = [...new Set((data?.jobs || []).map((job) => job.type))]
    const jobs = visibleJobs()
    const activeCount = Number(counts.queued || 0) + Number(counts.running || 0)
    container.innerHTML = `
      <div class="stats-grid mb">
        <div class="stat"><span class="stat-label">Active</span><span class="stat-value">${activeCount}</span><span class="stat-sub">${Number(counts.running || 0)} running · ${Number(counts.queued || 0)} queued</span></div>
        <div class="stat"><span class="stat-label">Completed</span><span class="stat-value">${Number(counts.completed || 0)}</span><span class="stat-sub">Finished successfully</span></div>
        <div class="stat"><span class="stat-label">Failed</span><span class="stat-value">${Number(counts.failed || 0)}</span><span class="stat-sub">Can be retried</span></div>
        <div class="stat"><span class="stat-label">Job slots</span><span class="stat-value">${Number(data?.concurrency || 1)}</span><span class="stat-sub">Downloads run in parallel</span></div>
      </div>
      <div class="row between mb" style="align-items:center">
        <div class="segmented" role="group" aria-label="Filter jobs by status">
          ${FILTERS.map((item) => `<button type="button" class="${filter === item.id ? 'active' : ''}" data-job-filter="${item.id}" aria-pressed="${filter === item.id}">${esc(item.label)} <span class="muted">${filterLabel(item.id)}</span></button>`).join('')}
        </div>
        <div class="row gap-sm">
          <label class="small muted" for="job-type">Type</label>
          <select id="job-type" style="width:auto;max-width:220px">
            <option value="all">All types</option>
            ${types.map((type) => `<option value="${esc(type)}"${typeFilter === type ? ' selected' : ''}>${esc(TYPE_LABELS[type] || type)}</option>`).join('')}
          </select>
          <button type="button" class="btn small" id="jobs-refresh">${icon('refresh')} Refresh</button>
        </div>
      </div>
      ${jobs.length
        ? `<div class="stack-sm" role="list">${jobs.map(jobCardHtml).join('')}</div>`
        : `<div class="empty">${icon('jobs')}<strong>${(data?.jobs || []).length ? 'No jobs match these filters' : 'No background jobs yet'}</strong><span>${(data?.jobs || []).length ? 'Choose another status or type.' : 'Library downloads, map preparation, model pulls and document indexing appear here with live progress.'}</span>${(data?.jobs || []).length ? '' : '<a class="btn primary mt" href="#/library">Open Kiwix Reader</a>'}</div>`}
      <p class="small muted" style="margin-top:14px">Finished jobs are kept in history; downloads and indexing can be retried without losing finished files. Older history beyond the last 200 jobs is trimmed automatically.</p>`
  }

  async function reload(showError = true) {
    try {
      data = await api('/api/jobs?limit=200')
      lastSnapshot = snapshot()
    } catch (error) {
      if (showError) toast(error.message, 'err')
    }
    draw()
  }

  async function refreshIfChanged() {
    if (polling || !ctx.isActive()) return
    polling = true
    try {
      const next = await api('/api/jobs?limit=200')
      if (!ctx.isActive()) return
      data = next
      const nextSnapshot = snapshot()
      if (nextSnapshot !== lastSnapshot) {
        lastSnapshot = nextSnapshot
        draw()
      }
    } catch {
      // keep the current view when a poll fails
    } finally {
      polling = false
    }
  }

  async function onAction(action, id, button) {
    const job = (data?.jobs || []).find((entry) => entry.id === id)
    if (!job) return
    try {
      if (action === 'cancel') {
        button.disabled = true
        await api(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
        toast('Cancelling job…')
        await reload()
      } else if (action === 'retry') {
        button.disabled = true
        await api(`/api/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' })
        toast('Job queued again.')
        await reload()
      } else if (action === 'remove') {
        const ok = await confirmDialog({
          title: 'Remove job from history?',
          message: `Remove “${job.title}” from the job list? Files that were already downloaded or installed are not deleted.`,
          confirmLabel: 'Remove',
          danger: true,
        })
        if (!ok) return
        await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
        toast('Job removed from history.')
        await reload()
      }
    } catch (error) {
      toast(error.message, 'err')
      button.disabled = false
    }
  }

  container.addEventListener('click', async (event) => {
    const filterButton = event.target.closest('[data-job-filter]')
    if (filterButton) {
      filter = filterButton.dataset.jobFilter
      draw()
      return
    }
    const actionButton = event.target.closest('[data-job-action]')
    if (actionButton) {
      await onAction(actionButton.dataset.jobAction, actionButton.dataset.id, actionButton)
      return
    }
    if (event.target.closest('#jobs-refresh')) {
      await reload()
      toast('Job list refreshed.')
    }
  })

  container.addEventListener('change', (event) => {
    if (event.target?.id === 'job-type') {
      typeFilter = event.target.value || 'all'
      draw()
    }
  })

  draw()
  lastSnapshot = snapshot()

  const offTick = ctx.onTick(() => {
    tickCount += 1
    const active = Number(data?.counts?.queued || 0) + Number(data?.counts?.running || 0)
    if (active > 0 || tickCount % 6 === 0) refreshIfChanged()
  })

  return () => offTick()
}
