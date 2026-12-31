import { esc, fmtBytes, fmtNumber, icon, debounce } from '../ui.js'

const TABS = [
  { id: 'medicines', label: 'Medicines' },
  { id: 'interactions', label: 'Compare medicines' },
  { id: 'conditions', label: 'Conditions' },
  { id: 'care', label: 'Home care' },
]
const SECTIONS = {
  boxedWarning: 'Most serious warning', uses: 'What it is used for', dosage: 'How to take it', doNotUse: 'Do not use if', warnings: 'Warnings',
  askDoctor: 'Ask a professional first', interactions: 'Interactions', sideEffects: 'Side effects', pregnancy: 'Pregnancy and breastfeeding',
  children: 'Children', overdose: 'Overdose', storage: 'Storage',
}
const title = (name) => String(name).replace(/(^|[\s,(/-])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase())

export async function render(container, ctx) {
  const { api, toast, confirmDialog, navigate } = ctx
  const query = ctx.query
  const tab = TABS.some((item) => item.id === query.tab) ? query.tab : 'medicines'
  const medicine = query.medicine || ''
  const chosen = new Set((query.with || '').split('|').filter(Boolean).slice(0, 8))
  let status = await api('/api/medicine')
  const reference = await api('/api/medicine/conditions').catch(() => ({ groups: [], remedies: [] }))
  if (!ctx.isActive()) return undefined
  const names = new Map(reference.groups.flatMap((group) => group.conditions).map((entry) => [entry.id, entry.name]))
  const link = (params) => `#/health?${new URLSearchParams(params)}`

  const notice = `<div class="notice warn mb">${icon('alert')} <span>This is reference material, not medical advice. Labels come from the United States and may differ where you live. In an emergency, get professional help first whenever it can be reached.</span></div>`

  function installHtml() {
    const { job } = status
    if (job) {
      return `<div class="empty"><span class="spinner lg"></span><strong>Preparing the medicine reference</strong>
        <span id="medicine-progress">${esc(job.message || '')} ${Number(job.progress || 0)}%</span><a class="btn small" href="#/jobs">${icon('jobs')} Open Jobs</a></div>`
    }
    return `<div class="empty">${icon('heart')}<strong>Download the medicine reference</strong>
      <span style="max-width:60ch">Beacon reads about 1.8 GB of public drug labels from openFDA and keeps a compact copy of roughly 100 MB. A small computer needs several minutes; a Raspberry Pi can need more than an hour. It works offline afterwards.</span>
      <button class="btn primary" type="button" data-action="install">${icon('download')} Download</button></div>`
  }

  function drugRow(drug, action = '') {
    return `<div class="list-item"><div class="list-main">
      <a class="list-title" href="${link({ medicine: drug.name })}">${esc(title(drug.name))}</a>
      <div class="list-sub">${esc([drug.brands.join(', '), drug.route].filter(Boolean).join(' · '))}</div></div>
      <div class="list-actions"><span class="chip">${drug.prescription ? 'Prescription' : 'Over the counter'}</span>${action}</div></div>`
  }

  function medicinesHtml() {
    if (!status.installed) return installHtml()
    return `<section class="card stack-sm">
      ${query.condition ? `<div class="row between"><h3>Labels that mention: ${esc(names.get(query.condition) || query.condition)}</h3><a class="btn small" href="#/health">${icon('x')} Clear</a></div>` : ''}
      <div class="field"><label for="drug-q">Name, brand or type of medicine</label><input id="drug-q" type="search" maxlength="100" placeholder="ibuprofen" autocomplete="off"></div>
      <div id="drug-results" aria-live="polite"></div></section>
      <div class="row between mt small muted"><span>${esc(fmtNumber(status.drugs))} medicines · openFDA data of ${esc(status.edition || 'unknown date')} · ${esc(fmtBytes(status.sizeBytes))}</span>
      <span class="row gap-sm">${status.job ? '<span>Updating…</span>' : '<button class="btn small" type="button" data-action="install">Update</button>'}<button class="btn small danger" type="button" data-action="remove">Remove</button></span></div>`
  }

  async function searchDrugs(target, extra = {}, action = null) {
    const q = container.querySelector('#drug-q')?.value.trim() || ''
    const params = new URLSearchParams({ q, limit: 40, ...extra })
    const result = await api(`/api/medicine/drugs?${params}`)
    if (!ctx.isActive() || !target.isConnected) return
    target.innerHTML = result.drugs.length
      ? result.drugs.map((drug) => drugRow(drug, action ? action(drug) : '')).join('') + (result.total > result.drugs.length ? `<p class="small muted">Showing ${result.drugs.length} of ${esc(fmtNumber(result.total))}. Type more to narrow the list.</p>` : '')
      : '<p class="muted">No medicine matches.</p>'
  }

  async function drugHtml() {
    const drug = await api(`/api/medicine/drug?name=${encodeURIComponent(medicine)}`)
    return `<div class="row mb"><a class="btn small" href="#/health">${icon('arrowLeft')} All medicines</a>
      <a class="btn small" href="${link({ tab: 'interactions', with: drug.name })}">${icon('layers')} Compare with another</a></div>
      <section class="card"><h2>${esc(title(drug.name))}</h2>
        <div class="chips mb"><span class="chip">${drug.prescription ? 'Prescription' : 'Over the counter'}</span>${drug.route ? `<span class="chip">${esc(drug.route)}</span>` : ''}${drug.classes.map((name) => `<span class="chip">${esc(name)}</span>`).join('')}</div>
        <dl class="kv"><dt>Brands</dt><dd>${esc(drug.brands.join(', ') || '—')}</dd><dt>Active ingredients</dt><dd>${esc(drug.ingredients.map(title).join(', ') || '—')}</dd><dt>Label date</dt><dd>${esc(drug.updated || '—')}</dd></dl>
      </section>
      ${Object.entries(SECTIONS).filter(([key]) => drug.sections[key]).map(([key, label]) => `<details class="card mt" ${['boxedWarning', 'uses', 'dosage', 'doNotUse'].includes(key) ? 'open' : ''}><summary><strong>${esc(label)}</strong></summary><p class="${key === 'boxedWarning' ? 'notice err' : ''}" style="margin-top:10px">${esc(drug.sections[key])}</p></details>`).join('')}`
  }

  async function interactionsHtml() {
    if (!status.installed) return installHtml()
    let results = ''
    if (chosen.size > 1) {
      const { pairs } = await api('/api/medicine/interactions', { method: 'POST', body: { drugs: [...chosen] } })
      results = pairs.map((pair) => `<section class="card mt"><h3>${esc(pair.drugs.map(title).join(' + '))}</h3>
        ${pair.sharedIngredients.length ? `<div class="notice err">Both contain ${esc(pair.sharedIngredients.map(title).join(', '))}. Taking them together can mean a double dose.</div>` : ''}
        ${pair.mentions.length ? pair.mentions.map((entry) => `<div class="notice warn mt"><span><strong>Label of ${esc(title(entry.label))}:</strong> ${esc(entry.text)}</span></div>`).join('')
          : pair.sharedIngredients.length ? '' : '<p class="muted">Neither label names the other medicine. <strong>This does not mean the combination is safe.</strong> Labels often describe groups of medicines instead of names.</p>'}</section>`).join('')
    }
    return `<section class="card stack-sm"><p>Choose two to eight medicines to see what their labels say about each other.</p>
      <div class="chips">${[...chosen].map((name) => `<button class="chip" type="button" data-remove-drug="${esc(name)}" aria-label="Remove ${esc(name)}">${esc(title(name))} ${icon('x')}</button>`).join('') || '<span class="muted">Nothing chosen yet.</span>'}</div>
      ${chosen.size < 8 ? '<div class="field"><label for="drug-q">Add a medicine</label><input id="drug-q" type="search" maxlength="100" autocomplete="off"></div><div id="drug-results" aria-live="polite"></div>' : ''}</section>${results}`
  }

  function conditionsHtml() {
    return `<div class="grid wide">${reference.groups.map((group) => `<section class="card"><h3>${esc(group.name)}</h3>
      ${group.conditions.map((entry) => `<div class="list-item"><div class="list-main"><div class="list-title">${esc(entry.name)}</div></div><div class="list-actions">
        ${reference.remedies.some((remedy) => remedy.conditions.includes(entry.id)) ? `<a class="btn small" href="${link({ tab: 'care', condition: entry.id })}">Home care</a>` : ''}
        ${entry.medicines ? `<a class="btn small" href="${link({ condition: entry.id })}">${esc(fmtNumber(entry.medicines))} medicines</a>` : ''}</div></div>`).join('')}</section>`).join('')}</div>`
  }

  function careHtml() {
    const list = reference.remedies.filter((remedy) => !query.condition || remedy.conditions.includes(query.condition))
    return `${query.condition ? `<div class="row between mb"><h3>${esc(names.get(query.condition) || '')}</h3><a class="btn small" href="${link({ tab: 'care' })}">Show all</a></div>` : ''}
      <div class="grid wide">${list.map((remedy) => `<article class="card stack-sm"><h3>${esc(remedy.name)}</h3><p>${esc(remedy.advice)}</p>
        <div class="notice warn small"><span><strong>Get help:</strong> ${esc(remedy.caution)}</span></div>
        <div class="chips">${remedy.conditions.map((id) => `<span class="chip">${esc(names.get(id) || id)}</span>`).join('')}</div>
        <a class="small" href="${esc(remedy.source.url)}" target="_blank" rel="noopener noreferrer">Source: ${esc(remedy.source.name)}</a></article>`).join('')}</div>`
  }

  async function draw() {
    let body
    try {
      if (medicine) body = await drugHtml()
      else body = await { medicines: medicinesHtml, interactions: interactionsHtml, conditions: conditionsHtml, care: careHtml }[tab]()
    } catch (error) {
      body = `<div class="notice err">${esc(error.message)}</div>`
    }
    if (!ctx.isActive()) return
    container.innerHTML = `${notice}<div class="tabs" role="tablist">${TABS.map((item) => `<button class="tab${item.id === tab ? ' active' : ''}" type="button" role="tab" aria-selected="${item.id === tab}" data-tab="${item.id}">${esc(item.label)}</button>`).join('')}</div>${body}`
    const input = container.querySelector('#drug-q')
    const target = container.querySelector('#drug-results')
    if (!input) return
    const adding = tab === 'interactions'
    const search = () => {
      if (adding && !input.value.trim()) {
        target.innerHTML = ''
        return
      }
      searchDrugs(target, query.condition && !adding ? { condition: query.condition } : {}, adding ? (drug) => `<button class="btn small primary" type="button" data-add-drug="${esc(drug.name)}">${icon('plus')} Add</button>` : null)
        .catch((error) => toast(error.message, 'err'))
    }
    input.addEventListener('input', debounce(search, 250))
    search()
  }

  const listeners = new AbortController()
  container.addEventListener('click', async (event) => {
    const button = event.target.closest('button')
    if (!button) return
    const compare = () => navigate(link({ tab: 'interactions', with: [...chosen].join('|') }))
    if (button.dataset.tab) navigate(link({ tab: button.dataset.tab }))
    else if (button.dataset.addDrug) { chosen.add(button.dataset.addDrug); compare() }
    else if (button.dataset.removeDrug) { chosen.delete(button.dataset.removeDrug); compare() }
    else if (button.dataset.action) {
      button.disabled = true
      try {
        if (button.dataset.action === 'install') {
          await api('/api/medicine', { method: 'POST' })
          toast('Download started. You can follow it on the Jobs page.')
        } else if (await confirmDialog({ title: 'Remove the medicine reference?', message: 'You can download it again when there is an internet connection.', confirmLabel: 'Remove', danger: true })) {
          await api('/api/medicine', { method: 'DELETE' })
        }
        status = await api('/api/medicine')
        await draw()
      } catch (error) {
        toast(error.message, 'err')
        button.disabled = false
      }
    }
  }, { signal: listeners.signal })

  await draw()
  const off = ctx.onTick(async () => {
    if (!status.job) return
    const next = await api('/api/medicine').catch(() => null)
    if (!next || !ctx.isActive()) return
    status = next
    const progress = container.querySelector('#medicine-progress')
    if (!next.job) await draw()
    else if (progress) progress.textContent = `${next.job.message || ''} ${next.job.progress || 0}%`
  })
  return () => {
    off()
    listeners.abort()
  }
}
