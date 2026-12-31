import { esc, fmtBytes, fmtDate, timeAgo, icon } from '../ui.js'

const MODES = [
  { id: 'system', label: 'System', hint: 'Processor, memory and storage. A few seconds.' },
  { id: 'ai', label: 'AI model', hint: 'Speed of the default model. Up to several minutes on a small computer.' },
  { id: 'full', label: 'Everything', hint: 'Both tests, one after the other.' },
]
const CLASSES = [
  ['Raspberry Pi 3 class', 'under 75 MB/s', 'Library, maps, notes and light apps. Avoid local AI models.'],
  ['Raspberry Pi 4 class', '75 – 260 MB/s', 'Everything above, plus small 1B–3B AI models.'],
  ['Small PC / mini PC class', '260 – 700 MB/s', 'Comfortable AI chat and document indexing.'],
  ['Fast x86_64 desktop class', '700 MB/s and above', 'Large models and quick map preparation.'],
]

export async function render(container, ctx) {
  const { api, toast, confirmDialog } = ctx
  let mode = 'system'
  let data = await api('/api/benchmark')
  if (!ctx.isActive()) return undefined

  const value = (number, unit) => (number ? `${esc(Number(number).toLocaleString('en-US'))} ${unit}` : '—')

  function resultHtml(result) {
    if (!result) return `<div class="empty">${icon('speed')}<strong>No results yet</strong><span>The test is safe on a Raspberry Pi 3 and deletes its temporary file.</span></div>`
    const rows = [
      ['Processor, one core', value(result.cpu?.hashMBs, 'MB/s')],
      [`Processor, ${esc(result.cpus)} cores`, value(result.cpu?.allCoresMBs, 'MB/s')],
      ['Memory copy', value(result.memory?.copyMBs, 'MB/s')],
      ['Storage write', value(result.disk?.writeMBs, 'MB/s')],
      ['Storage read', `${value(result.disk?.readMBs, 'MB/s')} <span class="small muted">may come from memory</span>`],
      ['AI answers', value(result.ai?.tokensPerSecond, 'tokens/s')],
      ['AI first word', result.ai?.firstTokenMs ? `${(result.ai.firstTokenMs / 1000).toFixed(1)} s` : '—'],
      ['Installed memory', esc(fmtBytes(result.memoryBytes))],
    ].filter(([, text]) => !text.startsWith('—'))
    return `<div class="row between mb"><div><div class="small muted">Score</div><div class="stat-value">${result.score ?? '—'}</div><div class="small muted">About 100 is a Raspberry Pi 4 with a memory card.</div></div>
        <div style="text-align:right"><strong>${esc(result.tier?.label || (result.ai?.model ? `Model ${result.ai.model}` : ''))}</strong><div class="small muted">${esc(fmtDate(result.ranAt))} · Beacon ${esc(result.engineVersion || '')}</div></div></div>
      <dl class="kv">${rows.map(([name, text]) => `<dt>${name}</dt><dd>${text}</dd>`).join('')}</dl>
      ${result.ai?.error ? `<div class="notice warn mt">${esc(result.ai.error)}</div>` : ''}`
  }

  function draw() {
    if (!ctx.isActive()) return
    const { history = [], running, stage, error, last } = data
    container.innerHTML = `<section class="card mb stack-sm">
        <div class="segmented" role="group" aria-label="What to measure">${MODES.map((item) => `<button type="button" data-mode="${item.id}" class="${item.id === mode ? 'active' : ''}" aria-pressed="${item.id === mode}" ${running ? 'disabled' : ''}>${esc(item.label)}</button>`).join('')}</div>
        <p class="small muted">${esc(MODES.find((item) => item.id === mode).hint)}</p>
        <div class="row" aria-live="polite">${running ? `<span class="spinner"></span><span>${esc(stage || 'Starting')}…</span><button class="btn small" type="button" data-bench="cancel">Cancel</button>` : `<button class="btn primary" type="button" data-bench="run">${icon('speed')} Run benchmark</button>`}</div>
        ${error && !running ? `<div class="notice warn">${esc(error)}</div>` : ''}</section>
      <section class="card">${resultHtml(last)}</section>
      ${history.length ? `<section class="card mt"><div class="card-head"><h3>${icon('clock')} History</h3><button class="btn small danger" type="button" data-bench="clear">${icon('trash')} Clear</button></div>
        <div class="table-wrap"><table class="table"><thead><tr><th>When</th><th>Test</th><th>Score</th><th>One core</th><th>Write</th><th>AI</th></tr></thead><tbody>
        ${history.map((entry) => `<tr><td>${esc(timeAgo(entry.ranAt))}</td><td>${esc(MODES.find((item) => item.id === (entry.mode || 'system'))?.label || '')}</td><td>${esc(entry.score ?? '—')}</td><td>${value(entry.cpu?.hashMBs, 'MB/s')}</td><td>${value(entry.disk?.writeMBs, 'MB/s')}</td><td>${value(entry.ai?.tokensPerSecond, 'tok/s')}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
      <section class="card mt"><h3>${icon('info')} What the classes mean</h3><div class="table-wrap"><table class="table"><thead><tr><th>Class</th><th>One core</th><th>Good for</th></tr></thead><tbody>${CLASSES.map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></section>`
  }

  const refresh = async () => {
    const next = await api('/api/benchmark')
    const changed = JSON.stringify(next) !== JSON.stringify(data)
    data = next
    if (changed) draw()
  }
  const actions = {
    run: () => api('/api/benchmark', { method: 'POST', body: { mode } }),
    cancel: () => api('/api/benchmark/cancel', { method: 'POST' }),
    clear: async () => {
      if (await confirmDialog({ title: 'Clear the history?', message: 'All saved results are removed.', confirmLabel: 'Clear', danger: true })) await api('/api/benchmark', { method: 'DELETE' })
    },
  }
  container.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-mode], [data-bench]')
    if (!button) return
    if (button.dataset.mode) {
      mode = button.dataset.mode
      draw()
      return
    }
    button.disabled = true
    try {
      await actions[button.dataset.bench]()
      await refresh()
    } catch (error) {
      toast(error.message, 'err')
    }
    button.disabled = false
  }, { signal: ctx.signal })

  draw()
  return ctx.onTick(() => { if (data.running) refresh().catch(() => {}) })
}
