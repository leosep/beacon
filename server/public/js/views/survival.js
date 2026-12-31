import { esc, fmtNumber, icon, openModal } from '../ui.js'
import { bleachDrops, downloadText, num, solarPlan } from '../tools.js'

const TABS = [
  { id: 'guides', label: 'Guides' },
  { id: 'supplies', label: 'Supplies' },
  { id: 'plan', label: 'Family plan' },
  { id: 'calculators', label: 'Calculators' },
]
const CATEGORIES = { water: 'Water', food: 'Food', medicine: 'Medicine', energy: 'Energy', tools: 'Tools', hygiene: 'Hygiene', other: 'Other' }
const PLAN = [
  ['members', 'Who is in the group', 'Names, birth dates, phone numbers'],
  ['contacts', 'Important contacts', 'Neighbors, doctor, school, work, rescue services'],
  ['outside', 'Contact outside the area', 'One person whom everybody calls to say that they are safe'],
  ['meetNear', 'Meeting place near home', 'For a fire or an earthquake'],
  ['meetFar', 'Meeting place farther away', 'For when nobody can return home'],
  ['routes', 'Ways out', 'First route, second route, transport'],
  ['radio', 'Radio', 'Channel, code, second channel, times to listen'],
  ['medical', 'Medical needs', 'Allergies, medicines and doses, blood types, devices that need power'],
  ['utilities', 'Water, gas and electricity', 'Where to turn them off, and which tool it takes'],
  ['notes', 'Other agreements', 'Who picks up the children, who looks after pets, where supplies are'],
]
const days = (value) => (value >= 100 ? fmtNumber(Math.floor(value)) : String(Math.floor(value * 10) / 10))

export async function render(container, ctx) {
  const { api, toast, confirmDialog, navigate } = ctx
  const tab = TABS.some((item) => item.id === ctx.query.tab) ? ctx.query.tab : 'guides'
  const [reference, first] = await Promise.all([api('/api/survival'), api('/api/survival/household')])
  if (!ctx.isActive()) return undefined
  let home = first
  const guide = reference.guides.find((entry) => entry.id === ctx.query.guide)
  const list = (items, tag = 'ul', cls = '') => `<${tag} class="${cls}">${items.map((item) => `<li>${esc(item)}</li>`).join('')}</${tag}>`

  function guideHtml() {
    return `<div class="row between mb no-print"><a class="btn small" href="#/survival">${icon('arrowLeft')} All guides</a><button class="btn small" type="button" data-action="print">${icon('file')} Print</button></div>
      <article class="guide"><section class="card"><h2>${esc(guide.name)}</h2><p>${esc(guide.summary)}</p>${guide.image ? `<img class="guide-image" src="/guides/${esc(guide.image)}" alt="${esc(guide.imageAlt)}">` : ''}${list(guide.steps, 'ol', 'guide-steps')}</section>
      ${guide.never.length ? `<div class="notice err mt"><strong>Never</strong>${list(guide.never)}</div>` : ''}
      ${guide.help ? `<div class="notice warn mt"><strong>Get professional help:</strong> ${esc(guide.help)}</div>` : ''}
      ${guide.more.length ? `<section class="card mt"><h3>Good to know</h3>${list(guide.more)}</section>` : ''}
      ${guide.links.length ? `<div class="row mt no-print">${guide.links.map((entry) => `<a class="btn" href="${esc(entry.href)}">${esc(entry.label)}</a>`).join('')}</div>` : ''}
      <p class="small muted mt">${guide.sources.length ? `Based on: ${guide.sources.map((source) => `<a href="${esc(source.url)}" target="_blank" rel="noopener noreferrer">${esc(source.name)}</a>`).join(' · ')}. Written in our own words; the sources do not endorse Beacon.` : 'General advice written for Beacon. It has no single official source.'}</p></article>`
  }

  function guidesHtml() {
    return `<div class="notice warn mb">${icon('alert')} <span>In an emergency, call for professional help first whenever it can be reached. These guides are for when it cannot, and they do not replace a first aid course. Print the important ones now.</span></div>
      ${Object.entries(reference.groups).map(([id, name]) => `<h2 class="section-title">${esc(name)}</h2><div class="grid">${reference.guides.filter((entry) => entry.group === id).map((entry) => `<a class="card tight clickable guide-card" href="#/survival?guide=${esc(entry.id)}"><h3>${esc(entry.name)}</h3><p class="small muted">${esc(entry.summary)}</p></a>`).join('')}</div>`).join('')}`
  }

  function expiryChip(item) {
    if (!item.expires) return ''
    const left = Math.round((Date.parse(item.expires) - Date.parse(home.today)) / 86_400_000)
    if (left < 0) return '<span class="chip err">Expired</span>'
    return left <= 60 ? `<span class="chip amber">${left === 0 ? 'Last day' : `${left} days left`}</span>` : ''
  }

  function suppliesHtml() {
    const { supply, items, checked } = home
    return `<div class="grid compact mb">
        <section class="card tight"><div class="stat-label">Water lasts</div><strong class="supply">${esc(days(supply.waterDays))} days</strong><div class="stat-sub">${esc(fmtNumber(Math.round(supply.waterLiters)))} liters, 4 per person and day</div></section>
        <section class="card tight"><div class="stat-label">Food lasts</div><strong class="supply">${esc(days(supply.foodDays))} days</strong><div class="stat-sub">${esc(fmtNumber(Math.round(supply.foodKcal)))} kcal, 2,000 per person and day</div></section>
        <form class="card tight" id="people-form"><div class="field"><label for="people">People</label><div class="row nowrap-row"><input id="people" type="number" min="1" max="1000" required value="${esc(home.people)}"><button class="btn small" type="submit">Save</button></div></div></form></div>
      <section class="card"><div class="card-head"><h3>Inventory</h3><div class="row gap-sm">${items.length ? `<button class="btn small" type="button" data-action="export">${icon('download')} Export CSV</button>` : ''}<button class="btn small primary" type="button" data-action="add">${icon('plus')} Add</button></div></div>
        ${items.map((item) => `<div class="list-item"><div class="list-main"><div class="list-title">${esc(item.name)}</div><div class="list-sub">${esc([`${item.quantity} ${item.unit}`.trim(), item.place, item.expires ? `use by ${item.expires}` : ''].filter(Boolean).join(' · '))}</div></div><div class="list-actions">${expiryChip(item)}<span class="chip">${esc(CATEGORIES[item.category])}</span>
          <button class="btn small" type="button" data-edit="${esc(item.id)}">Edit</button><button class="icon-btn small danger" type="button" data-remove="${esc(item.id)}" aria-label="Delete ${esc(item.name)}">${icon('trash')}</button></div></div>`).join('') || '<p class="muted">Nothing yet. Start with water and food: Beacon counts how many days they last. Expired items are not counted.</p>'}</section>
      <section class="card mt"><div class="card-head"><h3>Checklist</h3><span class="muted" id="check-count">${checked.length} of ${reference.checklist.length}</span></div><div class="grid compact">${reference.checklist.map((entry) => `<label class="check-row"><input type="checkbox" data-check="${esc(entry.id)}"${checked.includes(entry.id) ? ' checked' : ''}> <span>${esc(entry.name)}</span></label>`).join('')}</div></section>`
  }

  function planHtml() {
    return `<p class="muted mb no-print">Fill this in together, print it and give everyone a copy. It is stored only on this device and in its backups. Anyone who knows the Beacon password can read it.</p>
      <form id="plan-form" class="card guide"><h2 class="print-only">Family plan</h2><div class="form-grid plan-grid">${PLAN.map(([id, label, hint]) => `<div class="field"><label for="plan-${id}">${esc(label)}</label><textarea id="plan-${id}" rows="4" maxlength="2000" placeholder="${esc(hint)}">${esc(home.plan[id] || '')}</textarea><div class="print-only plan-text">${esc(home.plan[id] || '')}</div></div>`).join('')}</div>
      <div class="row mt no-print"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="print-plan">${icon('file')} Save and print</button></div></form>`
  }

  function calculatorsHtml() {
    const field = (id, label, value) => `<div class="field"><label for="${id}">${label}</label><input type="text" id="${id}" inputmode="decimal" value="${esc(value)}"></div>`
    return `<div class="grid two">
      <section class="card stack-sm"><h3>Water and food</h3>${field('c-people', 'People', home.people)}${field('c-days', 'Days', 14)}<div id="r-supply" aria-live="polite"></div></section>
      <section class="card stack-sm"><h3>Bleach for drinking water</h3>${field('c-liters', 'Liters of water', 4)}
        <div class="field"><label for="c-percent">Bleach strength</label><select id="c-percent"><option value="6">6 % sodium hypochlorite</option><option value="8.25">8.25 % sodium hypochlorite</option></select></div>
        <label class="check-row"><input type="checkbox" id="c-cloudy"> <span>Cloudy, colored or very cold water</span></label><div id="r-bleach" aria-live="polite"></div>
        <p class="small muted">Only plain, unscented bleach of one of these strengths. Boiling is better. Based on the <a href="https://www.epa.gov/ground-water-and-drinking-water/emergency-disinfection-drinking-water" target="_blank" rel="noopener noreferrer">US EPA table</a>. <a href="#/survival?guide=water">Read the water guide first</a>.</p></section>
      <section class="card stack-sm"><h3>Battery and solar panel</h3>${field('c-watts', 'Steady load in watts', 12)}${field('c-auto', 'Days without sun', 2)}${field('c-sun', 'Hours of full sun per day, in the worst month', 4)}<div id="r-solar" aria-live="polite"></div>
        <p class="small muted">A Raspberry Pi 4 needs about 5 W and a small router about 7 W. Includes a 20 % battery reserve and 30 % losses for the panel.</p></section>
      <section class="card stack-sm"><h3>More tools</h3><a class="btn" href="#/radio?tab=antenna">${icon('antenna')} Antenna length</a><a class="btn" href="#/radio?tab=frequencies">${icon('radio')} Frequencies</a><a class="btn" href="#/hardware">${icon('wrench')} Hardware guides</a></section></div>`
  }

  function calculate() {
    const value = (id) => num(container.querySelector(id).value)
    const show = (id, rows) => {
      container.querySelector(id).innerHTML = rows ? `<dl class="kv">${rows.map(([name, result]) => `<dt>${esc(name)}</dt><dd><strong>${esc(result)}</strong></dd>`).join('')}</dl>` : '<p class="muted">Enter numbers above zero.</p>'
    }
    const people = value('#c-people')
    const time = value('#c-days')
    show('#r-supply', people > 0 && time > 0 && [['Water', `${fmtNumber(Math.ceil(people * time * 4))} liters`], ['Food', `${fmtNumber(Math.ceil(people * time * 2000))} kcal`], ['For example', `${fmtNumber(Math.ceil(people * time * 0.55))} kg of dry rice, beans and pasta`]])
    const liters = value('#c-liters')
    if (liters > 0) {
      const drops = bleachDrops({ liters, percent: Number(container.querySelector('#c-percent').value), cloudy: container.querySelector('#c-cloudy').checked })
      show('#r-bleach', [['Add', `${fmtNumber(drops)} drops${drops >= 40 ? ` (about ${(drops / 20).toFixed(1)} ml)` : ''}`], ['Then', 'Stir and wait 30 minutes']])
    } else show('#r-bleach', null)
    const watts = value('#c-watts')
    const auto = value('#c-auto')
    const sun = value('#c-sun')
    if (watts > 0 && auto > 0 && sun > 0) {
      const plan = solarPlan({ watts, days: auto, sunHours: sun })
      show('#r-solar', [['Energy per day', `${fmtNumber(Math.ceil(plan.dailyWh))} Wh`], ['Battery', `${fmtNumber(Math.ceil(plan.batteryWh))} Wh, or ${fmtNumber(Math.ceil(plan.batteryAh))} Ah at 12.8 V`], ['Solar panel', `${fmtNumber(Math.ceil(plan.panelWatts))} W`]])
    } else show('#r-solar', null)
  }

  function draw() {
    const body = guide ? guideHtml() : { guides: guidesHtml, supplies: suppliesHtml, plan: planHtml, calculators: calculatorsHtml }[tab]()
    container.innerHTML = `<div class="tabs no-print" role="tablist">${TABS.map((item) => `<button class="tab${item.id === tab ? ' active' : ''}" type="button" role="tab" aria-selected="${item.id === tab}" data-tab="${item.id}">${esc(item.label)}</button>`).join('')}</div>${body}`
    if (!guide && tab === 'calculators') calculate()
  }

  async function save(body) {
    home = await api('/api/survival/household', { method: 'PUT', body })
  }

  function editItem(item = null) {
    const value = (key, fallback = '') => esc(item?.[key] ?? fallback)
    openModal({
      title: item ? 'Edit item' : 'Add item',
      body: `<div class="form-grid"><div class="field span-2"><label for="i-name">Name</label><input type="text" id="i-name" maxlength="120" value="${value('name')}"></div>
        <div class="field"><label for="i-category">Category</label><select id="i-category">${Object.entries(CATEGORIES).map(([id, name]) => `<option value="${id}"${id === (item?.category || 'food') ? ' selected' : ''}>${name}</option>`).join('')}</select></div>
        <div class="field"><label for="i-quantity">Quantity</label><input type="text" id="i-quantity" inputmode="decimal" value="${value('quantity', 1)}"></div>
        <div class="field"><label for="i-unit">Unit</label><input type="text" id="i-unit" maxlength="20" placeholder="cans, bottles" value="${value('unit')}"></div>
        <div class="field" id="i-per-field"><label for="i-per" id="i-per-label"></label><input type="text" id="i-per" inputmode="decimal" value="${value('perUnit', 0)}"></div>
        <div class="field"><label for="i-expires">Use by</label><input id="i-expires" type="date" value="${value('expires')}"></div>
        <div class="field"><label for="i-place">Where it is</label><input type="text" id="i-place" maxlength="120" value="${value('place')}"></div></div>`,
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Save', kind: 'primary', close: false, onClick: async () => {
        const dialog = document.querySelector('dialog[open]')
        const read = (id) => dialog.querySelector(id).value.trim()
        const body = { name: read('#i-name'), category: read('#i-category'), quantity: num(read('#i-quantity')), unit: read('#i-unit'), perUnit: num(read('#i-per')) || 0, expires: read('#i-expires') || null, place: read('#i-place') }
        try {
          await api(item ? `/api/survival/items/${encodeURIComponent(item.id)}` : '/api/survival/items', { method: item ? 'PUT' : 'POST', body })
          home = await api('/api/survival/household')
          dialog.close()
          if (ctx.isActive()) draw()
        } catch (error) {
          toast(error.message, 'err')
        }
      } }],
      onMount: (dialog) => {
        const category = dialog.querySelector('#i-category')
        const update = () => {
          dialog.querySelector('#i-per-field').hidden = !['water', 'food'].includes(category.value)
          dialog.querySelector('#i-per-label').textContent = category.value === 'water' ? 'Liters in each unit' : 'Kilocalories in each unit'
        }
        category.addEventListener('change', update)
        update()
      },
    })
  }

  const planValues = () => ({ plan: Object.fromEntries(PLAN.map(([id]) => [id, container.querySelector(`#plan-${id}`).value])) })
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  container.addEventListener('input', () => { if (!guide && tab === 'calculators') calculate() }, options)
  container.addEventListener('change', async (event) => {
    if (!event.target.dataset.check) return
    try {
      await save({ checked: [...container.querySelectorAll('[data-check]:checked')].map((box) => box.dataset.check) })
      const count = container.querySelector('#check-count')
      if (count) count.textContent = `${home.checked.length} of ${reference.checklist.length}`
    } catch (error) {
      event.target.checked = !event.target.checked
      toast(error.message, 'err')
    }
  }, options)
  container.addEventListener('submit', async (event) => {
    event.preventDefault()
    try {
      await save(event.target.id === 'people-form' ? { people: Number(container.querySelector('#people').value) } : planValues())
      if (!ctx.isActive()) return
      draw()
      toast('Saved.')
    } catch (error) {
      toast(error.message, 'err')
    }
  }, options)
  container.addEventListener('click', async (event) => {
    const button = event.target.closest('button')
    if (!button || button.type === 'submit') return
    const { action, edit, remove } = button.dataset
    if (button.dataset.tab) navigate(`#/survival?tab=${button.dataset.tab}`)
    else if (action === 'print') window.print()
    else if (action === 'add') editItem()
    else if (edit) editItem(home.items.find((item) => item.id === edit))
    else if (action === 'export') downloadText('beacon-supplies.csv', [['Name', 'Category', 'Quantity', 'Unit', 'Liters or kcal per unit', 'Use by', 'Place'], ...home.items.map((item) => [item.name, CATEGORIES[item.category], item.quantity, item.unit, item.perUnit || '', item.expires, item.place])])
    else {
      try {
        if (action === 'print-plan') {
          await save(planValues())
          if (!ctx.isActive()) return
          draw()
          window.print()
        } else if (remove && await confirmDialog({ title: 'Delete this item?', message: 'It is removed from the inventory.', confirmLabel: 'Delete', danger: true })) {
          await api(`/api/survival/items/${encodeURIComponent(remove)}`, { method: 'DELETE' })
          home = await api('/api/survival/household')
          if (ctx.isActive()) draw()
        }
      } catch (error) {
        toast(error.message, 'err')
      }
    }
  }, options)

  draw()
  if (guide) ctx.setTitle(guide.name)
  return () => listeners.abort()
}
