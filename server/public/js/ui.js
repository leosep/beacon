// Shared UI helpers for Beacon: escaping, formatting, icons, toasts, modals and markdown.

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function fmtBytes(bytes, digits = 1) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const exp = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1)
  const value = n / 1024 ** exp
  return `${value.toFixed(exp === 0 ? 0 : value >= 100 ? 0 : digits)} ${units[exp]}`
}

export function fmtMb(mb) {
  const n = Number(mb)
  if (!Number.isFinite(n) || n <= 0) return '—'
  return n >= 1024 ? `${(n / 1024).toFixed(n >= 10240 ? 0 : 1)} GB` : `${Math.round(n)} MB`
}

export function fmtNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '—'
}

export function fmtDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const minutes = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return `${sec}s`
}

export function fmtDate(value) {
  if (!value) return '—'
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function timeAgo(value) {
  if (!value) return 'never'
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return 'never'
  const diff = Math.round((Date.now() - d.getTime()) / 1000)
  if (diff < 10) return 'just now'
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} d ago`
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
}

export function relativeFuture(value) {
  if (!value) return 'never'
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return 'never'
  const diff = Math.round((d.getTime() - Date.now()) / 1000)
  if (diff <= 0) return 'due now'
  if (diff < 3600) return `in ${Math.ceil(diff / 60)} min`
  if (diff < 86400) return `in ${Math.floor(diff / 3600)} h`
  return `in ${Math.floor(diff / 86400)} d`
}

const STATUS = {
  not_installed: { label: 'Not installed', cls: 'not_installed' },
  running: { label: 'Running', cls: 'running' },
  stopped: { label: 'Stopped', cls: 'stopped' },
  missing: { label: 'Missing', cls: 'missing' },
  error: { label: 'Error', cls: 'error' },
  installing: { label: 'Installing', cls: 'installing' },
  updating: { label: 'Updating', cls: 'updating' },
  uninstalling: { label: 'Uninstalling', cls: 'uninstalling' },
  idle: { label: 'Idle', cls: 'idle' },
  unknown: { label: 'Unknown', cls: 'unknown' },
  link: { label: 'Shortcut', cls: 'link' },
  queued: { label: 'Queued', cls: 'queued' },
  paused: { label: 'Paused', cls: 'paused' },
  completed: { label: 'Completed', cls: 'completed' },
  failed: { label: 'Failed', cls: 'failed' },
  cancelled: { label: 'Cancelled', cls: 'cancelled' },
  indexed: { label: 'Indexed', cls: 'indexed' },
  stored: { label: 'Keyword only', cls: 'stored' },
  indexing: { label: 'Indexing', cls: 'indexing' },
  ok: { label: 'OK', cls: 'ok' },
  invalid: { label: 'Invalid', cls: 'error' },
}

export function statusLabel(status) {
  return STATUS[status]?.label || (status ? String(status) : 'Unknown')
}

export function statusBadge(status, label = null) {
  const meta = STATUS[status] || { label: status || 'Unknown', cls: 'unknown' }
  return `<span class="status ${meta.cls}"><span class="dot" aria-hidden="true"></span>${esc(label || meta.label)}</span>`
}

export function jobBadge(job) {
  const cls = job.status === 'running' ? 'running' : job.status
  return `<span class="status ${esc(cls)}"><span class="dot" aria-hidden="true"></span>${esc(statusLabel(job.status))}</span>`
}

export function serviceStatusBadge(service) {
  if (service.installationStatus && ['installing', 'updating', 'uninstalling'].includes(service.installationStatus)) {
    return statusBadge(service.installationStatus)
  }
  if (service.isLinkTile) return statusBadge('link')
  return statusBadge(service.status)
}

// ── Icons (inline SVG, currentColor) ────────────────────────────────────────

const PATHS = {
  dashboard: '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/><path d="M10 19.5v-5h4v5"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/>',
  book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5H6.5A2.5 2.5 0 0 0 4 21z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/><path d="M8 7.5h8"/>',
  spark: '<path d="M12 3v4"/><path d="M12 17v4"/><path d="M3 12h4"/><path d="M17 12h4"/><path d="m5.6 5.6 2.8 2.8"/><path d="m15.6 15.6 2.8 2.8"/><path d="m18.4 5.6-2.8 2.8"/><path d="m8.4 15.6-2.8 2.8"/><circle cx="12" cy="12" r="3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.6 2.6 4 5.7 4 9s-1.4 6.4-4 9c-2.6-2.6-4-5.7-4-9s1.4-6.4 4-9z"/>',
  jobs: '<path d="M12 3v12"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4 19.5h16"/>',
  speed: '<path d="M4.5 18a9 9 0 1 1 15 0"/><path d="m12 14 4-4.5"/><circle cx="12" cy="14" r="1.6"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.6"/><path d="M12 18.6v2.6"/><path d="m5.5 5.5 1.8 1.8"/><path d="m16.7 16.7 1.8 1.8"/><path d="M2.8 12h2.6"/><path d="M18.6 12h2.6"/><path d="m5.5 18.5 1.8-1.8"/><path d="m16.7 7.3 1.8-1.8"/>',
  docs: '<path d="M6.5 3h8l4 4v14h-12z"/><path d="M14.5 3v4h4"/><path d="M9 12h6"/><path d="M9 15.5h6"/><path d="M9 8.5h2.5"/>',
  flask: '<path d="M9 3h6"/><path d="M10 3v6.2L4.8 18a2 2 0 0 0 1.7 3h11a2 2 0 0 0 1.7-3L14 9.2V3"/><path d="M7.5 15h9"/>',
  note: '<path d="M5 3.5h10l4 4V20.5H5z"/><path d="M15 3.5v4h4"/><path d="M8.5 12h7"/><path d="M8.5 15.5h5"/>',
  school: '<path d="m2.5 9.5 9.5-5 9.5 5-9.5 5z"/><path d="M6.5 11.6v4.9c2.9 2.2 8.1 2.2 11 0v-4.9"/><path d="M21.5 9.5v5"/>',
  file: '<path d="M6.5 3h7.5l4.5 4.5V21h-12z"/><path d="M14 3v4.5h4.5"/>',
  folder: '<path d="M3 6.5a1.5 1.5 0 0 1 1.5-1.5h5l2 2.5h8A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>',
  wrench: '<path d="M14.5 6.5a4.5 4.5 0 0 0-5.8 5.8L3.5 17.5a2 2 0 0 0 2.8 2.8l5.2-5.2a4.5 4.5 0 0 0 5.8-5.8l-3 3-2.6-.6-.6-2.6z"/>',
  pencil: '<path d="m4 20 1.2-4.2L16.5 4.5a2.1 2.1 0 0 1 3 3L8.2 18.8z"/><path d="m14.5 6.5 3 3"/>',
  radio: '<circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4"/><path d="M16.2 7.8a6 6 0 0 1 0 8.4"/><path d="M4.9 4.9a10 10 0 0 0 0 14.2"/><path d="M19.1 4.9a10 10 0 0 1 0 14.2"/>',
  antenna: '<path d="M12 21V10"/><path d="m8 17 4-7 4 7"/><path d="M6.5 8.5a7.8 7.8 0 0 1 11 0"/><path d="M4 6a11 11 0 0 1 16 0"/><circle cx="12" cy="9.5" r="1.4"/>',
  box: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5"/><path d="M12 12v9"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/><circle cx="12" cy="15.5" r="1.2"/>',
  film: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 5v14"/><path d="M17 5v14"/><path d="M3 9.5h4"/><path d="M3 14.5h4"/><path d="M17 9.5h4"/><path d="M17 14.5h4"/>',
  database: '<ellipse cx="12" cy="5.5" rx="7.5" ry="2.8"/><path d="M4.5 5.5v6c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-6"/><path d="M4.5 11.5v6c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-6"/>',
  heart: '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20z"/>',
  shield: '<path d="M12 3 5 5.8v5.4c0 4.4 2.9 7.8 7 9.8 4.1-2 7-5.4 7-9.8V5.8z"/><path d="m9 12 2.2 2.2L15.2 10"/>',
  leaf: '<path d="M5 19c0-9 5-14 15-14 0 10-5 15-14 14"/><path d="M5 19 14 10"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9.5 3 2.5-3 2.5"/><path d="M12.5 15h4.5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1.2 1.2"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1.2-1.2"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  x: '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.2" r=".6" fill="currentColor"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.8" r=".6" fill="currentColor"/>',
  trash: '<path d="M4 7h16"/><path d="M9.5 7V4.5h5V7"/><path d="M6.5 7 7.5 20h9L17.5 7"/><path d="M10.5 11v5"/><path d="M13.5 11v5"/>',
  play: '<path d="M7.5 5v14l11-7z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  restart: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4.5V9h-4.5"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4.5V9h-4.5"/>',
  download: '<path d="M12 4v11"/><path d="m7.5 11 4.5 4.5 4.5-4.5"/><path d="M4.5 19.5h15"/>',
  upload: '<path d="M12 16V5"/><path d="m7.5 9 4.5-4.5L16.5 9"/><path d="M4.5 19.5h15"/>',
  search: '<circle cx="10.8" cy="10.8" r="6.3"/><path d="m15.5 15.5 4.5 4.5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2"/><path d="M12 19.3v2.2"/><path d="m4.9 4.9 1.6 1.6"/><path d="m17.5 17.5 1.6 1.6"/><path d="M2.5 12h2.2"/><path d="M19.3 12h2.2"/><path d="m4.9 19.1 1.6-1.6"/><path d="m17.5 6.5 1.6-1.6"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z"/>',
  menu: '<path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 10.5 13.5"/><path d="M18 13.5V20H4V6h6.5"/>',
  edit: '<path d="m4 20 1-4 11.5-11.5a2 2 0 0 1 3 3L8 19z"/>',
  'map-pin': '<path d="M12 21s6.5-6 6.5-11.2a6.5 6.5 0 0 0-13 0C5.5 15 12 21 12 21z"/><circle cx="12" cy="9.8" r="2.3"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 12.5 9 5 9-5"/><path d="m3 16.5 9 5 9-5"/>',
  message: '<path d="M4 5h16v11H9l-5 4z"/>',
  send: '<path d="M4 12 20 4l-6 16-3-6.5z"/><path d="m11 13.5 9-9.5"/>',
  cpu: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M9.5 3v3.5"/><path d="M14.5 3v3.5"/><path d="M9.5 17.5V21"/><path d="M14.5 17.5V21"/><path d="M3 9.5h3.5"/><path d="M3 14.5h3.5"/><path d="M17.5 9.5H21"/><path d="M17.5 14.5H21"/>',
  'hard-drive': '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 14h18"/><circle cx="7" cy="16.5" r=".7" fill="currentColor"/><circle cx="10" cy="16.5" r=".7" fill="currentColor"/>',
  key: '<circle cx="8" cy="15.5" r="3.5"/><path d="m10.5 13 8.5-8.5"/><path d="m15 8.5 2.5 2.5"/><path d="m17.5 6 2 2"/>',
  star: '<path d="m12 3.5 2.7 5.5 6 .9-4.3 4.2 1 6-5.4-2.8-5.4 2.8 1-6L3.3 9.9l6-.9z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.3l3.3 2"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  chevronRight: '<path d="m9 5.5 6.5 6.5L9 18.5"/>',
  list: '<path d="M8.5 6.5h12"/><path d="M8.5 12h12"/><path d="M8.5 17.5h12"/><circle cx="4.2" cy="6.5" r="1" fill="currentColor"/><circle cx="4.2" cy="12" r="1" fill="currentColor"/><circle cx="4.2" cy="17.5" r="1" fill="currentColor"/>',
  eye: '<path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
  home: '<path d="M3.5 11 12 4l8.5 7"/><path d="M5.5 9.8V20h13V9.8"/>',
  bolt: '<path d="m13 2.5-8 11h6l-1 8 8-11h-6z"/>',
  beaker: '<path d="M9 3h6"/><path d="M10 3v6.2L4.8 18a2 2 0 0 0 1.7 3h11a2 2 0 0 0 1.7-3L14 9.2V3"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
}

export function iconSvg(name, extraClass = '') {
  const body = PATHS[name] || PATHS.box
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extraClass ? ` class="${esc(extraClass)}"` : ''}>${body}</svg>`
}

export function icon(name, extraClass = '') {
  return `<span class="icon${extraClass ? ` ${esc(extraClass)}` : ''}" aria-hidden="true">${iconSvg(name)}</span>`
}

export const CATEGORY_ICONS = {
  education: 'book',
  ai: 'spark',
  utility: 'wrench',
  productivity: 'note',
  media: 'film',
  networking: 'radio',
  security: 'shield',
  custom: 'box',
  shortcuts: 'link',
}

export function serviceIcon(name) {
  return PATHS[name] ? name : 'box'
}

// ── Toasts ──────────────────────────────────────────────────────────────────

export function toast(message, kind = 'ok', timeout = 4500) {
  const host = document.getElementById('toasts')
  if (!host) return
  const node = document.createElement('div')
  node.className = `toast ${kind}`
  node.setAttribute('role', kind === 'err' ? 'alert' : 'status')
  const iconName = kind === 'err' ? 'alert' : 'check'
  node.innerHTML = `${icon(iconName)}<div class="grow">${esc(message)}</div>`
  host.appendChild(node)
  const remove = () => node.remove()
  if (timeout) setTimeout(remove, timeout)
  node.addEventListener('click', remove)
}

// ── Modal ───────────────────────────────────────────────────────────────────

/**
 * Open a modal dialog. `body` is trusted HTML built by the caller (escape data!).
 * `actions` is an array of { label, kind, onClick, close }.
 */
export function openModal({ title, body = '', actions = [], wide = false, onMount = null }) {
  const dialog = document.getElementById('modal')
  const previous = dialog.dataset.open === '1' ? dialog.innerHTML : null
  dialog.className = `modal${wide ? ' wide' : ''}`
  dialog.innerHTML = `
    <div class="modal-head">
      <h2>${esc(title)}</h2>
      <button type="button" class="icon-btn small" data-modal-close aria-label="Close">${icon('x')}</button>
    </div>
    <div class="modal-body">${body}</div>
    ${actions.length ? `<div class="modal-actions">${actions.map((action, index) => `<button type="button" class="btn ${esc(action.kind || 'ghost')}" data-action-index="${index}">${esc(action.label)}</button>`).join('')}</div>` : ''}
  `
  dialog.dataset.open = '1'
  const close = () => {
    if (dialog.open) dialog.close()
    delete dialog.dataset.open
    dialog.innerHTML = ''
  }
  dialog.querySelector('[data-modal-close]')?.addEventListener('click', close)
  dialog.querySelectorAll('[data-action-index]').forEach((button) => {
    button.addEventListener('click', async () => {
      const action = actions[Number(button.dataset.actionIndex)]
      if (!action) return
      if (action.close !== false) close()
      await action.onClick?.()
    })
  })
  // Click on backdrop closes.
  if (!dialog.dataset.backdropBound) {
    dialog.dataset.backdropBound = '1'
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return
      const rect = dialog.getBoundingClientRect()
      const inside = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom
      if (!inside && dialog.dataset.open === '1') {
        dialog.close()
        delete dialog.dataset.open
        dialog.innerHTML = ''
      }
    })
    dialog.addEventListener('close', () => {
      delete dialog.dataset.open
    })
  }
  if (previous !== null) {
    // A modal was already open; keep the simple case of one modal at a time.
  }
  if (!dialog.open) dialog.showModal()
  const focusable = dialog.querySelector('input:not([type=hidden]), select, textarea, button.primary')
  focusable?.focus()
  onMount?.(dialog, close)
  return { dialog, close }
}

export function confirmDialog({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const { dialog } = openModal({
      title,
      body: `<p style="margin:0">${esc(message)}</p>`,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => finish(false) },
        { label: confirmLabel, kind: danger ? 'danger' : 'primary', onClick: () => finish(true) },
      ],
    })
    dialog.addEventListener('close', () => finish(false), { once: true })
  })
}

export function promptDialog({ title, label, value = '', placeholder = '', confirmLabel = 'Save', multiline = false, hint = '' }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const field = multiline
      ? `<textarea id="prompt-input" rows="7" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
      : `<input id="prompt-input" type="text" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off">`
    const { dialog } = openModal({
      title,
      body: `<div class="field"><label for="prompt-input">${esc(label)}</label>${field}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: () => finish(null) },
        { label: confirmLabel, kind: 'primary', close: false, onClick: () => {
          const input = dialog.querySelector('#prompt-input')
          finish(input.value)
          dialog.close()
          delete dialog.dataset.open
          dialog.innerHTML = ''
        } },
      ],
      onMount: (dlg) => {
        const input = dlg.querySelector('#prompt-input')
        input?.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && !multiline) {
            event.preventDefault()
            finish(input.value)
            dlg.close()
            delete dlg.dataset.open
            dlg.innerHTML = ''
          }
        })
      },
    })
    dialog.addEventListener('close', () => finish(null), { once: true })
  })
}

// ── Markdown (escape first, then a small safe subset) ──────────────────────

function inlineMarkdown(text) {
  const codeSpans = []
  let out = esc(text).replace(/`([^`]+)`/g, (_, code) => {
    codeSpans.push(code)
    return `\u0000C${codeSpans.length - 1}\u0000`
  })
  out = out
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/(?!\/)[^\s)]*|#[^\s)]*)\)/g, (_, label, url) => {
      const external = /^https?:/i.test(url)
      return `<a href="${url}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${label}</a>`
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  out = out.replace(/\u0000C(\d+)\u0000/g, (_, index) => `<code>${codeSpans[Number(index)]}</code>`)
  return out
}

export function markdown(source) {
  const lines = String(source ?? '').replace(/\r\n/g, '\n').split('\n')
  const html = []
  let i = 0
  const isBlank = (line) => /^\s*$/.test(line)
  const listRe = /^\s*([-*+]|\d+\.)\s+(.*)$/

  while (i < lines.length) {
    const line = lines[i]
    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim()
      const code = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i])
        i += 1
      }
      i += 1
      html.push(`<pre><code${lang ? ` class="lang-${esc(lang)}"` : ''}>${esc(code.join('\n'))}</code></pre>`)
      continue
    }
    if (isBlank(line)) { i += 1; continue }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
      i += 1
      continue
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      html.push('<hr>')
      i += 1
      continue
    }
    // Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
      const head = cells(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|') && !isBlank(lines[i])) {
        rows.push(cells(lines[i]))
        i += 1
      }
      html.push(`<table><thead><tr>${head.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table>`)
      continue
    }
    // Blockquote
    if (/^>\s?/.test(line)) {
      const quote = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^>\s?/, ''))
        i += 1
      }
      html.push(`<blockquote>${markdown(quote.join('\n'))}</blockquote>`)
      continue
    }
    // Lists (nested by indentation)
    if (listRe.test(line)) {
      const ordered = /^\s*\d+\./.test(line)
      const items = []
      while (i < lines.length) {
        const match = listRe.exec(lines[i])
        if (!match) {
          if (!isBlank(lines[i]) && /^\s{2,}/.test(lines[i]) && items.length) {
            items[items.length - 1] += ` ${lines[i].trim()}`
            i += 1
            continue
          }
          break
        }
        if (/^\s*\d+\./.test(lines[i]) !== ordered) break
        items.push(match[2])
        i += 1
      }
      const tag = ordered ? 'ol' : 'ul'
      html.push(`<${tag}>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join('')}</${tag}>`)
      continue
    }
    // Paragraph
    const para = []
    while (i < lines.length && !isBlank(lines[i]) && !/^(#{1,4})\s/.test(lines[i]) && !/^```/.test(lines[i].trim()) && !listRe.test(lines[i]) && !/^>\s?/.test(lines[i])) {
      para.push(lines[i])
      i += 1
    }
    html.push(`<p>${inlineMarkdown(para.join(' '))}</p>`)
  }
  return html.join('\n')
}

export function debounce(fn, wait = 250) {
  let timer = null
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), wait)
  }
}

export function escapeAttr(value) {
  return esc(value)
}

/**
 * Resolve the browser-facing URL of an installed app or tile.
 * uiLocation forms: "8090", "https:8480", "http://192.168.1.5:9000", "/chat".
 */
export function serviceUrl(service) {
  if (!service) return null
  if (service.customUrl) return service.customUrl
  const loc = service.uiLocation
  if (!loc) return null
  if (service.isLinkTile) return /^https?:\/\//i.test(loc) ? loc : null
  const host = window.location.hostname || 'localhost'
  if (/^https?:\/\//i.test(loc)) return loc
  if (loc.startsWith('/')) return loc
  const secure = /^https:/i.test(loc)
  const port = loc.replace(/^https:/i, '')
  if (/^\d+$/.test(port)) return `${secure ? 'https' : 'http'}://${host}:${port}`
  return null
}

/** Build a small app card. `actions` is trusted HTML for the footer. */
export function appCard(service, { actions = '', titleHref = null } = {}) {
  const url = serviceUrl(service)
  const cls = `app-card${service.isCustom ? ' custom' : ''}${service.isLinkTile ? ' tile' : ''}${service.available === false ? ' unavailable' : ''}`
  const title = titleHref
    ? `<a class="app-title" href="${esc(titleHref)}" style="color:inherit;text-decoration:none">${esc(service.friendlyName)}</a>`
    : esc(service.friendlyName)
  const portChips = (service.ports || []).slice(0, 2).map((port) => `<span class="chip mono">:${esc(String(port.host))}</span>`).join('')
  const poweredBy = service.poweredBy && service.poweredBy !== service.friendlyName ? `<div class="app-by">${esc(service.poweredBy)}</div>` : ''
  return `<article class="${cls}">
    <div class="app-card-top">
      <span class="app-icon">${iconSvg(serviceIcon(service.icon || CATEGORY_ICONS[service.category] || 'box'))}</span>
      <div class="grow">
        <div class="app-name">${title}</div>
        ${poweredBy}
        <div class="chips" style="margin-top:6px">${portChips}${service.available === false ? '<span class="chip err">Not for this CPU</span>' : ''}</div>
      </div>
      ${serviceStatusBadge(service)}
    </div>
    <div class="app-desc">${esc(service.description || '')}</div>
    <div class="app-foot">
      ${url && service.installed && service.status === 'running' ? `<a class="btn small teal" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')} Open</a>` : '<span></span>'}
      <div class="row gap-sm">${actions}</div>
    </div>
  </article>`
}
