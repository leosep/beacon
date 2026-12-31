import { api, setSession } from './api.js'
import { requireSession } from './views/login.js'
import { icon, esc, toast, openModal, confirmDialog, promptDialog } from './ui.js'
import * as setupView from './views/setup.js'
import * as dashboardView from './views/dashboard.js'
import * as appView from './views/app.js'
import * as appsView from './views/apps.js'
import * as libraryView from './views/library.js'
import * as aiView from './views/ai.js'
import * as mapsView from './views/maps.js'
import * as jobsView from './views/jobs.js'
import * as benchmarkView from './views/benchmark.js'
import * as settingsView from './views/settings.js'
import * as docsView from './views/docs.js'
import * as searchView from './views/search.js'
import * as healthView from './views/health.js'
import * as survivalView from './views/survival.js'
import * as radioView from './views/radio.js'
import * as hardwareView from './views/hardware.js'
import * as referenceView from './views/reference.js'

const NAV = [
  { group: 'Overview' },
  { path: '/dashboard', label: 'Dashboard', icon: 'dashboard' },
  { group: 'Knowledge' },
  { path: '/apps', label: 'Apps', icon: 'grid' },
  { path: '/library', label: 'Library', icon: 'book' },
  { path: '/search', label: 'Search', icon: 'search' },
  { path: '/ai', label: 'AI Assistant', icon: 'spark' },
  { path: '/maps', label: 'Offline Maps', icon: 'globe' },
  { path: '/health', label: 'Health Reference', icon: 'heart' },
  { group: 'Be prepared' },
  { path: '/survival', label: 'Survival', icon: 'shield' },
  { path: '/radio', label: 'Radio', icon: 'antenna' },
  { path: '/hardware', label: 'Hardware Guides', icon: 'wrench' },
  { group: 'System' },
  { path: '/jobs', label: 'Jobs', icon: 'jobs', badge: true },
  { path: '/benchmark', label: 'Benchmark', icon: 'speed' },
  { path: '/settings', label: 'Settings', icon: 'settings' },
  { path: '/docs', label: 'Documentation', icon: 'docs' },
]

const ROUTES = [
  { pattern: /^\/setup$/, view: setupView, title: 'Setup', chrome: false },
  { pattern: /^\/dashboard$/, view: dashboardView, title: 'Dashboard' },
  { pattern: /^\/app\/([^/]+)$/, view: appView, title: 'App' },
  { pattern: /^\/apps$/, view: appsView, title: 'Apps' },
  { pattern: /^\/library$/, view: libraryView, title: 'Library' },
  { pattern: /^\/ai$/, view: aiView, title: 'AI Assistant' },
  { pattern: /^\/maps$/, view: mapsView, title: 'Offline Maps' },
  { pattern: /^\/search$/, view: searchView, title: 'Search' },
  { pattern: /^\/health$/, view: healthView, title: 'Health Reference' },
  { pattern: /^\/survival$/, view: survivalView, title: 'Survival' },
  { pattern: /^\/radio$/, view: radioView, title: 'Radio' },
  { pattern: /^\/hardware$/, view: hardwareView, title: 'Hardware Guides' },
  { pattern: /^\/api$/, view: referenceView, title: 'API Reference' },
  { pattern: /^\/jobs$/, view: jobsView, title: 'Background Jobs' },
  { pattern: /^\/benchmark$/, view: benchmarkView, title: 'Benchmark' },
  { pattern: /^\/settings$/, view: settingsView, title: 'Settings' },
  { pattern: /^\/docs(?:\/([^/]+))?$/, view: docsView, title: 'Documentation' },
]

const state = {
  product: { name: 'Beacon', tagline: 'Offline knowledge, always on.', version: '' },
  setup: { completed: false, profile: 'generic', deviceName: '' },
  docker: { available: true, simulated: false },
  runtime: 'host',
  hostArch: 'unknown',
  theme: 'dark',
  aiModel: 'llama3.2:1b',
  jobs: { active: 0, running: 0, queued: 0 },
  counts: {},
}

const tickListeners = new Set()
let currentCleanup = null
let currentAbort = null
let currentRoute = { path: '/dashboard', params: [] }
let jobsTimer = null

const shell = document.getElementById('shell')
const boot = document.getElementById('boot')
const viewEl = document.getElementById('view')
const navEl = document.getElementById('nav')
const titleEl = document.getElementById('page-title')
const bannerEl = document.getElementById('banner')
const jobIndicator = document.getElementById('job-indicator')
const jobIndicatorText = document.getElementById('job-indicator-text')

function parseRoute() {
  let raw = window.location.hash.replace(/^#/, '')
  if (!raw || raw === '/') raw = '/dashboard'
  const [pathPart, queryPart] = raw.split('?')
  const path = pathPart.replace(/\/+$/, '') || '/dashboard'
  const query = Object.fromEntries(new URLSearchParams(queryPart || ''))
  for (const route of ROUTES) {
    const match = route.pattern.exec(path)
    if (match) return { route, path, params: match.slice(1).filter(Boolean).map((part) => decodeURIComponent(part)), query }
  }
  return { route: ROUTES[1], path: '/dashboard', params: [], query: {}, notFound: true }
}

function navigate(hash) {
  const next = hash.startsWith('#') ? hash : `#${hash}`
  if (window.location.hash === next) renderRoute()
  else window.location.hash = next
}

function setTitle(text) {
  titleEl.textContent = text || 'Beacon'
  document.title = text ? `${text} — Beacon` : 'Beacon — Offline knowledge, always on.'
}

function renderNav(activePath) {
  navEl.innerHTML = NAV.map((item) => {
    if (item.group) return `<div class="nav-group-label">${esc(item.group)}</div>`
    const active = activePath === item.path || (item.path !== '/dashboard' && activePath.startsWith(`${item.path}/`)) || (item.path === '/docs' && activePath.startsWith('/docs'))
    return `<a class="nav-item${active ? ' active' : ''}" href="#${item.path}"${active ? ' aria-current="page"' : ''}>
      <span class="nav-icon">${icon(item.icon).replace('<span class="icon" aria-hidden="true">', '').replace(/<\/span>$/, '')}</span>
      <span class="grow">${esc(item.label)}</span>
      ${item.badge && state.jobs.active ? `<span class="nav-badge" data-job-badge>${state.jobs.active}</span>` : item.badge ? '<span class="nav-badge" data-job-badge hidden>0</span>' : ''}
    </a>`
  }).join('')
}

function updateChrome() {
  const chip = document.getElementById('device-chip')
  if (chip) {
    const profileNames = { pi3: 'Pi 3 profile', pi4: 'Pi 4 profile', generic: 'Standard profile' }
    const parts = [`${profileNames[state.setup.profile] || 'Standard profile'}`, state.hostArch !== 'unknown' ? state.hostArch : null].filter(Boolean)
    chip.textContent = parts.join(' · ')
  }
  let bannerText = ''
  let bannerKind = ''
  if (!state.docker.available && !state.docker.simulated) {
    bannerText = 'Docker is not reachable. Apps cannot be installed or started until the Docker socket is available. Everything else keeps working.'
    bannerKind = 'error'
  } else if (state.docker.simulated) {
    bannerText = 'Simulation mode is active. App installs and lifecycle actions are simulated; no containers are started.'
    bannerKind = ''
  }
  if (bannerText) {
    bannerEl.className = `banner ${bannerKind}`.trim()
    bannerEl.textContent = bannerText
    bannerEl.hidden = false
  } else {
    bannerEl.hidden = true
  }
  const themeBtn = document.getElementById('theme-toggle')
  if (themeBtn) themeBtn.innerHTML = icon(state.theme === 'light' ? 'moon' : 'sun')
  const activeNav = currentRoute.path.startsWith('/app/') ? '/apps' : currentRoute.path
  navEl.querySelectorAll('.nav-item').forEach((link) => {
    const href = link.getAttribute('href') || ''
    link.classList.toggle('active', href === `#${activeNav}`)
  })
}

function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark'
  document.documentElement.dataset.theme = state.theme
  try {
    localStorage.setItem('beacon-theme', state.theme)
  } catch {
    // private mode
  }
  const themeBtn = document.getElementById('theme-toggle')
  if (themeBtn) themeBtn.innerHTML = icon(state.theme === 'light' ? 'moon' : 'sun')
}

async function refreshBootstrap() {
  const data = await api('/api/bootstrap')
  state.product = data.product || state.product
  state.setup = data.setup || state.setup
  state.docker = data.docker || state.docker
  state.runtime = data.runtime || state.runtime
  state.hostArch = data.hostArch || state.hostArch
  state.jobs = data.jobs || state.jobs
  state.counts = data.counts || {}
  updateChrome()
  updateJobIndicator(state.jobs)
  return data
}

function updateJobIndicator(jobs) {
  const active = Number(jobs?.active || 0)
  state.jobs = { active, running: Number(jobs?.running || 0), queued: Number(jobs?.queued || 0) }
  if (jobIndicator) {
    jobIndicator.hidden = active === 0
    jobIndicatorText.textContent = active === 1 ? '1 job active' : `${active} jobs active`
  }
  const badge = navEl.querySelector('[data-job-badge]')
  if (badge) {
    badge.textContent = String(active)
    badge.hidden = active === 0
  }
}

async function checkInternet() {
  const chip = document.getElementById('internet-chip')
  try {
    const { online } = await api('/api/system/internet')
    chip.hidden = false
    chip.textContent = online ? 'Internet available' : 'Offline mode'
    chip.classList.toggle('ok', online)
    chip.title = online ? 'New content and updates can be downloaded.' : 'No internet connection. Everything already on this device keeps working.'
  } catch {
    chip.hidden = true
  }
}

function onTick(fn) {
  tickListeners.add(fn)
  return () => tickListeners.delete(fn)
}

async function pollJobs() {
  try {
    const data = await api('/api/jobs?active=1&limit=1')
    const active = Number(data.counts?.queued || 0) + Number(data.counts?.running || 0)
    updateJobIndicator({ active, running: data.counts?.running || 0, queued: data.counts?.queued || 0 })
    for (const fn of tickListeners) {
      try {
        fn()
      } catch {
        // Listener errors must not break polling.
      }
    }
  } catch {
    // Server unreachable: the banner/next request will surface it.
  }
}

function closeSidebar() {
  document.getElementById('sidebar')?.classList.remove('open')
  const scrim = document.getElementById('sidebar-scrim')
  if (scrim) scrim.hidden = true
  document.getElementById('menu-toggle')?.setAttribute('aria-expanded', 'false')
}

async function renderRoute() {
  const parsed = parseRoute()
  currentRoute = parsed
  const { route, params, query } = parsed

  if (route.view === docsView && params.length === 0) setTitle('Documentation')
  else if (route.view !== appView) setTitle(route.title)

  // First-run: force the setup wizard until it is completed.
  if (state.setup && state.setup.completed === false && route.view !== setupView && route.view !== docsView) {
    navigate('#/setup')
    return
  }
  if (state.setup?.completed && route.view === setupView) {
    // Allow revisiting only through the hash directly; the wizard shows a summary.
  }

  closeSidebar()
  if (currentCleanup) {
    try {
      currentCleanup()
    } catch {
      // ignore cleanup errors
    }
    currentCleanup = null
  }
  currentAbort?.abort()
  currentAbort = new AbortController()

  const noChrome = route.chrome === false
  shell.classList.toggle('no-sidebar', noChrome)
  renderNav(parsed.path)

  const ctx = {
    api,
    state,
    params,
    query,
    navigate,
    setTitle,
    refresh: refreshBootstrap,
    refreshChrome: updateChrome,
    toast,
    openModal,
    confirmDialog,
    promptDialog,
    onTick,
    renderNav: () => renderNav(parsed.path),
    signal: currentAbort.signal,
    isActive: () => currentAbort?.signal === ctx.signal && !ctx.signal.aborted,
  }

  viewEl.innerHTML = '<div class="row" style="padding:28px 4px;color:var(--muted)"><span class="spinner"></span><span>Loading…</span></div>'
  try {
    const cleanup = await route.view.render(viewEl, ctx)
    if (ctx.signal.aborted) {
      if (typeof cleanup === 'function') cleanup()
      return
    }
    currentCleanup = typeof cleanup === 'function' ? cleanup : null
  } catch (error) {
    if (ctx.signal.aborted) return
    viewEl.innerHTML = `
      <div class="card">
        <div class="card-head"><h3>${icon('alert')} Something went wrong</h3></div>
        <p class="muted">${esc(error?.message || 'The page could not be loaded.')}</p>
        <button class="btn primary" id="retry-view" type="button">${icon('refresh')} Try again</button>
      </div>`
    viewEl.querySelector('#retry-view')?.addEventListener('click', () => renderRoute())
  }
}

async function bootApp() {
  try {
    const stored = localStorage.getItem('beacon-theme')
    if (stored === 'light' || stored === 'dark') applyTheme(stored)
  } catch {
    // ignore
  }
  try {
    const status = await api('/api/auth/status')
    if (!status.authenticated) await requireSession(boot, status)
    await refreshBootstrap()
  } catch (error) {
    boot.innerHTML = `
      <img src="/brand/logo.svg" alt="" width="72" height="72">
      <p><strong>Beacon is not responding.</strong></p>
      <p class="small muted" style="max-width:42ch;text-align:center">${esc(error?.message || 'The server could not be reached.')}</p>
      <button class="btn primary" type="button" id="boot-retry">Try again</button>`
    boot.querySelector('#boot-retry')?.addEventListener('click', () => window.location.reload())
    return
  }
  applyTheme(localStorage.getItem('beacon-theme') || state.theme)
  boot.hidden = true
  shell.hidden = false
  updateChrome()

  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const next = state.theme === 'light' ? 'dark' : 'light'
    applyTheme(next)
    api('/api/settings', { method: 'PATCH', body: { theme: next } }).catch(() => {})
  })
  const signOut = document.getElementById('sign-out')
  signOut.innerHTML = icon('lock')
  signOut.addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {})
    setSession('')
    window.location.reload()
  })
  const menuToggle = document.getElementById('menu-toggle')
  const scrim = document.getElementById('sidebar-scrim')
  menuToggle?.addEventListener('click', () => {
    const sidebar = document.getElementById('sidebar')
    const open = sidebar.classList.toggle('open')
    scrim.hidden = !open
    menuToggle.setAttribute('aria-expanded', String(open))
  })
  scrim?.addEventListener('click', closeSidebar)
  jobIndicator?.addEventListener('click', () => navigate('#/jobs'))
  window.addEventListener('hashchange', () => renderRoute())

  jobsTimer = setInterval(pollJobs, 2200)
  checkInternet()
  setInterval(checkInternet, 120_000)
  pollJobs()
  renderRoute()
}

bootApp()
