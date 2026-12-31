import { esc, icon, markdown } from '../ui.js'

function groupDocs(docs) {
  const groups = new Map()
  for (const doc of docs) {
    const name = doc.group || 'Guides'
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(doc)
  }
  return [...groups.entries()]
}

export async function render(container, ctx) {
  const { api, params } = ctx
  const slug = params[0] || null
  let docs = []
  let doc = null
  let error = null

  try {
    const listed = await api('/api/docs')
    docs = listed.docs || []
  } catch (err) {
    if (!ctx.isActive()) return
    container.innerHTML = `<div class="card"><h3>Documentation unavailable</h3><p class="muted">${esc(err.message)}</p></div>`
    return
  }
  if (!ctx.isActive()) return

  if (slug) {
    try {
      doc = await api(`/api/docs/${encodeURIComponent(slug)}`)
    } catch (err) {
      error = err
    }
    if (!ctx.isActive()) return
  }

  const current = doc?.slug || null
  if (doc?.title) ctx.setTitle(doc.title)
  else if (slug) ctx.setTitle('Documentation')
  else ctx.setTitle('Documentation')

  function navHtml() {
    if (!docs.length) return ''
    return groupDocs(docs).map(([group, entries]) => `
      <div class="nav-group-label">${esc(group)}</div>
      ${entries.map((entry) => `<a href="#/docs/${encodeURIComponent(entry.slug)}" class="${entry.slug === current ? 'active' : ''}"${entry.slug === current ? ' aria-current="page"' : ''}>${esc(entry.title)}</a>`).join('')}`).join('')
  }

  function landingHtml() {
    return `
      <div class="doc-body">
        <h1>Beacon documentation</h1>
        <p>Everything you need to install, run and take care of your Beacon. These guides are stored inside the device and work without an internet connection.</p>
        <p>Developers can read the <a href="#/api">API reference</a>.</p>
      </div>
      <div class="grid wide mt">
        ${docs.map((entry) => `<a class="card clickable" href="#/docs/${encodeURIComponent(entry.slug)}" style="color:inherit;text-decoration:none">
          <div class="row" style="align-items:flex-start;gap:10px;flex-wrap:nowrap">
            <span class="app-icon" style="width:36px;height:36px;border-radius:10px">${icon('docs')}</span>
            <span class="grow" style="min-width:0">
              <strong style="display:block">${esc(entry.title)}</strong>
              <span class="small muted">${esc(entry.description || '')}</span>
            </span>
          </div>
        </a>`).join('')}
      </div>`
  }

  function contentHtml() {
    if (!docs.length && !doc) {
      return `<div class="empty">${icon('docs')}<strong>No documentation found</strong><span>The docs folder is empty. Documentation pages are plain Markdown files shipped with Beacon.</span></div>`
    }
    if (slug && error) {
      const missing = error.status === 404
      return `<div class="card">
        <div class="card-head"><h3>${icon('alert')} ${missing ? 'Page not found' : 'Page unavailable'}</h3></div>
        <p class="muted">${esc(missing ? `There is no documentation page named “${slug}”. It may have been renamed.` : error.message)}</p>
        <a class="btn primary" href="#/docs">${icon('arrowLeft')} All documentation</a>
      </div>`
    }
    if (!doc) return landingHtml()
    return `<article class="doc-body">${markdown((doc.content || '').replace(/\]\(([a-z0-9-]+)\.md\)/g, '](#/docs/$1)'))}</article>
      <div class="row mt">
        <a class="btn small ghost" href="#/docs">${icon('arrowLeft')} All documentation</a>
      </div>`
  }

  container.innerHTML = docs.length
    ? `<div class="docs-layout">
        <nav class="docs-nav" aria-label="Documentation pages">
          ${navHtml()}
        </nav>
        <div style="min-width:0">${contentHtml()}</div>
      </div>`
    : `<div class="card">${contentHtml()}</div>`

  return () => {}
}
