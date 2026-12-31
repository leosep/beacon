import { esc, icon } from '../ui.js'

export async function render(container, ctx) {
  const { guides, priorities } = await ctx.api('/api/hardware')
  if (!ctx.isActive()) return undefined
  const guide = guides.find((entry) => entry.id === ctx.query.guide)
  const picture = (entry) => `<img class="guide-image" src="/guides/${esc(entry.image)}" alt="${esc(entry.imageAlt)}" loading="lazy">`
  const list = (items, tag = 'ul') => `<${tag}>${items.map((item) => `<li>${esc(item)}</li>`).join('')}</${tag}>`
  const code = (text) => (text ? `<pre class="mono guide-code">${esc(text)}</pre>` : '')

  if (!guide) {
    container.innerHTML = `<p class="muted mb">What to add to Beacon so that it keeps running and stays useful without power, internet or shops. Set everything up and test it while things are calm.</p>
      ${Object.entries(priorities).map(([id, name]) => `<h2 class="section-title">${esc(name)}</h2><div class="grid wide">${guides.filter((entry) => entry.priority === id).map((entry) => `<a class="card clickable guide-card" href="#/hardware?guide=${esc(entry.id)}">${picture(entry)}<h3>${esc(entry.name)}</h3><p>${esc(entry.summary)}</p><span class="chip">${icon('bolt')} ${esc(entry.power)}</span></a>`).join('')}</div>`).join('')}`
    return undefined
  }

  ctx.setTitle(guide.name)
  container.innerHTML = `<div class="row between mb no-print"><a class="btn small" href="#/hardware">${icon('arrowLeft')} All hardware</a><button class="btn small" type="button" id="print">${icon('file')} Print</button></div>
    <article class="guide"><section class="card"><h2>${esc(guide.name)}</h2><p>${esc(guide.summary)}</p>${picture(guide)}<div class="chips mt"><span class="chip">${esc(priorities[guide.priority])}</span><span class="chip">${icon('bolt')} ${esc(guide.power)}</span></div></section>
    <div class="grid two mt"><section class="card"><h3>What it is for</h3>${list(guide.why)}</section><section class="card"><h3>What to choose</h3>${list(guide.choose)}</section></div>
    <section class="card mt"><h3>Set it up</h3><ol class="guide-steps">${guide.steps.map((step) => `<li>${esc(step.text)}${code(step.code)}</li>`).join('')}</ol></section>
    ${(guide.extra || []).map((entry) => `<section class="card mt"><h3>${esc(entry.title)}</h3><p>${esc(entry.text)}</p>${code(entry.code)}</section>`).join('')}
    <div class="notice ok mt"><strong>Test it:</strong> ${esc(guide.check)}</div>
    ${guide.warnings.length ? `<div class="notice warn mt"><strong>Be careful</strong>${list(guide.warnings)}</div>` : ''}
    ${guide.links.length ? `<div class="row mt no-print">${guide.links.map((entry) => `<a class="btn" href="${esc(entry.href)}">${esc(entry.label)}</a>`).join('')}</div>` : ''}</article>`
  container.querySelector('#print').addEventListener('click', () => window.print())
  return undefined
}
