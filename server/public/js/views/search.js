import { esc, icon } from '../ui.js'

export function kiwixUrl(services, path = '/') {
  const kiwix = services.find((service) => service.id === 'kiwix')
  const port = kiwix?.ports?.[0]?.host || kiwix?.uiLocation || 8090
  return `http://${window.location.hostname}:${port}${path}`
}

export async function render(container, ctx) {
  const { api, navigate } = ctx
  const q = String(ctx.query.q || '').trim()
  container.innerHTML = `<form class="card tight mb" id="search-form"><div class="row">
      <input type="search" id="search-q" minlength="2" maxlength="200" required value="${esc(q)}" placeholder="Search everything on this device" aria-label="Search everything on this device" style="flex:1 1 240px">
      <button class="btn primary" type="submit">${icon('search')} Search</button></div></form>
    <div id="search-results" aria-live="polite">${q ? '<div class="row"><span class="spinner"></span><span class="muted">Searching…</span></div>' : `<div class="empty">${icon('search')}<strong>Search books, documents and places</strong><span>Results come only from this device.</span></div>`}</div>`
  container.querySelector('#search-form').addEventListener('submit', (event) => {
    event.preventDefault()
    navigate(`#/search?q=${encodeURIComponent(container.querySelector('#search-q').value.trim())}`)
  })
  if (!q) {
    container.querySelector('#search-q').focus()
    return
  }
  const target = container.querySelector('#search-results')
  try {
    const [result, { services }] = await Promise.all([api(`/api/search?q=${encodeURIComponent(q)}`), api('/api/services')])
    if (!ctx.isActive()) return
    const section = (name, rows) => rows.length ? `<section class="card mb"><h3>${esc(name)}</h3>${rows.join('')}</section>` : ''
    const row = (href, title, text, chip = '', external = false) => `<div class="list-item"><div class="list-main"><a class="list-title" href="${esc(href)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${esc(title)}</a><div class="list-sub">${esc(text || '')}</div></div>${chip ? `<span class="chip">${esc(chip)}</span>` : ''}</div>`
    const html = [
      section('Guides', (result.guides || []).map((guide) => row(guide.href, guide.name, guide.summary))),
      section('Articles', result.library.results.map((hit) => row(kiwixUrl(services, hit.path), hit.title, hit.excerpt, hit.book, true))),
      section('Books', result.books.map((book) => row(kiwixUrl(services, `/viewer#${encodeURIComponent(book.filename.replace(/\.zim$/i, ''))}`), book.title || book.filename, book.description, '', true))),
      section('Your documents', result.documents.map((doc) => row(`#/ai?tab=documents&view=${encodeURIComponent(doc.id)}`, doc.title, doc.excerpt))),
      section('Places', result.markers.map((marker) => row(`#/maps?marker=${encodeURIComponent(marker.id)}`, marker.name, marker.description))),
    ].join('')
    const missing = result.library.available ? '' : `<div class="notice warn mb">${result.library.reason === 'not_installed' ? 'Articles are not searched because the Kiwix Reader app is not installed.' : 'Articles are not searched because the Kiwix Reader app is not running.'} <a href="#/app/kiwix">Open the app</a></div>`
    target.innerHTML = missing + (html || `<div class="empty">${icon('search')}<strong>Nothing found for “${esc(q)}”</strong><span>Try fewer or different words.</span></div>`)
  } catch (error) {
    if (ctx.isActive()) target.innerHTML = `<div class="notice err">${esc(error.message)}</div>`
  }
}
