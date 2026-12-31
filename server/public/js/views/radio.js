import { esc, fmtDate, fmtNumber, icon, serviceUrl, statusBadge } from '../ui.js'
import { downloadText, num } from '../tools.js'

const TABS = [
  { id: 'listen', label: 'Listen' },
  { id: 'frequencies', label: 'Frequencies' },
  { id: 'antenna', label: 'Antenna' },
  { id: 'log', label: 'Log' },
]
const MODES = ['FM', 'AM', 'WFM', 'USB', 'LSB', 'CW', 'Data', 'Other']
// An ordinary RTL-SDR tuner covers this range; lower bands need a model or adapter made for them.
const inRange = (mhz) => mhz >= 24 && mhz <= 1766
const freq = (channel) => `${channel.mhz}${channel.toMhz ? `–${channel.toMhz}` : ''}`

export async function render(container, ctx) {
  const { api, toast, confirmDialog, navigate } = ctx
  const tab = TABS.some((item) => item.id === ctx.query.tab) ? ctx.query.tab : 'listen'
  let status = await api('/api/radio')
  const table = tab === 'frequencies' ? await api('/api/radio/frequencies') : null
  let entries = tab === 'log' ? (await api('/api/radio/log')).entries : []
  if (!ctx.isActive()) return undefined

  function receiverHtml() {
    if (!status.receivers.length) {
      return `<div class="notice warn mb">${icon('alert')} <span><strong>No radio receiver found.</strong> Plug an RTL-SDR into a USB port, wait a few seconds and choose Check again. <a href="#/hardware?guide=radio-receiver">What to buy and how to connect it</a>. The frequency guide and the antenna calculator work without one.</span></div>`
    }
    return status.receivers.map((entry) => entry.blocked
      ? `<div class="notice warn mb">${icon('alert')} <div><strong>${esc(entry.name)} is connected, but the system is using it as a TV tuner.</strong><p>Run this once on the device, then start the app again:</p><pre class="mono">sudo beacon radio-setup</pre></div></div>`
      : `<div class="notice ok mb">${icon('check')} <span><strong>${esc(entry.name)}</strong> is ready.${entry.serial ? ` Serial number ${esc(entry.serial)}.` : ''}</span></div>`).join('')
  }

  function appHtml(app) {
    const url = serviceUrl(app)
    const busy = ['installing', 'updating', 'uninstalling'].includes(app.installationStatus)
    const running = app.status === 'running'
    return `<section class="card stack-sm"><div class="card-head"><h3>${icon(app.icon)} ${esc(app.friendlyName)}</h3>${statusBadge(app.status)}</div>
      <p>${esc(app.description)}</p>
      ${app.lastError ? `<div class="notice err">${esc(app.lastError)}</div>` : ''}
      ${app.id === 'openwebrx' && app.installed && status.admin ? `<details><summary>Admin sign-in for receiver settings</summary><dl class="kv mt"><dt>User</dt><dd class="mono">${esc(status.admin.user)}</dd><dt>Password</dt><dd class="mono wrap-any">${esc(status.admin.password)}</dd></dl><p class="small muted">This is the password from the first start. If you changed it inside the app, use yours.</p></details>` : ''}
      <div class="row">
        ${running && url ? `<a class="btn teal" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')} Open</a>` : ''}
        ${busy ? '<span class="spinner"></span>' : ''}
        ${!busy && app.installed && app.status === 'stopped' ? `<button class="btn primary" type="button" data-start="${esc(app.id)}">${icon('play')} Start</button>` : ''}
        ${!busy && running ? `<button class="btn" type="button" data-stop="${esc(app.id)}">${icon('stop')} Stop</button>` : ''}
        <a class="btn ghost" href="#/app/${esc(app.id)}">${app.installed ? 'Details' : `${icon('download')} View and install`}</a></div></section>`
  }

  function listenHtml() {
    const place = status.location || {}
    return `<div class="row between mb"><p class="muted">One receiver serves one app at a time. Starting one stops the other.</p><button class="btn small" type="button" data-action="refresh">${icon('refresh')} Check again</button></div>
      ${receiverHtml()}<div class="grid two">${status.apps.map(appHtml).join('')}</div>
      <section class="card mt"><h3>${icon('compass')} Antenna position</h3><p class="muted">Aircraft Map uses it to work out distances. It stays on this device. Saving restarts Aircraft Map if it is installed, and that stops Radio Receiver.</p>
        <form id="location-form" class="form-grid mt">
          <div class="field"><label for="loc-lat">Latitude</label><input type="text" id="loc-lat" inputmode="decimal" required value="${esc(place.lat ?? '')}" placeholder="18.4861"></div>
          <div class="field"><label for="loc-lon">Longitude</label><input type="text" id="loc-lon" inputmode="decimal" required value="${esc(place.lon ?? '')}" placeholder="-69.9312"></div>
          <div class="field"><label for="loc-alt">Altitude in meters</label><input type="text" id="loc-alt" inputmode="decimal" value="${esc(place.altitude ?? 0)}"></div>
          <div class="field"><button class="btn primary" type="submit">Save</button></div></form></section>`
  }

  function frequenciesHtml() {
    return `<div class="notice warn mb">${icon('alert')} <span><strong>An RTL-SDR only listens.</strong> Rules for listening and transmitting differ by country, and local services use other channels. Find out which ones your area uses while things are calm, and write them in the log.</span></div>
      <section class="card stack-sm"><div class="form-grid">
        <div class="field"><label for="freq-q">Find</label><input id="freq-q" type="search" maxlength="60" placeholder="marine, 146.52, weather" autocomplete="off"></div>
        <div class="field"><label for="freq-region">Region</label><select id="freq-region"><option value="">All</option>${Object.entries(table.regions).filter(([id]) => id !== 'world').map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('')}</select></div>
      </div><div id="freq-list" aria-live="polite"></div></section>`
  }

  function drawFrequencies() {
    const q = container.querySelector('#freq-q').value.trim().toLowerCase()
    const region = container.querySelector('#freq-region').value
    const regions = { us: ['world', 'us', 'americas'], americas: ['world', 'americas'], europe: ['world', 'europe'] }[region]
    const wanted = Number(q)
    const matches = (channel, group) => !q
      || (wanted > 0 && wanted >= channel.mhz && wanted <= (channel.toMhz || channel.mhz))
      || `${channel.name} ${freq(channel)} ${channel.note} ${group.name}`.toLowerCase().includes(q)
    const html = table.groups.map((group) => {
      const rows = group.channels.filter((channel) => (!regions || regions.includes(channel.region)) && matches(channel, group))
      return rows.length ? `<h3 class="section-title">${esc(group.name)}</h3><div class="table-wrap"><table class="table"><thead><tr><th>MHz</th><th>Mode</th><th>What you hear</th><th>Where</th><th>Transmitting</th></tr></thead><tbody>
        ${rows.map((channel) => `<tr><td class="mono nowrap">${esc(freq(channel))}</td><td>${esc(channel.mode)}</td><td><strong>${esc(channel.name)}</strong><br><span class="small muted">${esc(channel.note)}</span>${inRange(channel.mhz) ? '' : '<br><span class="chip">Below the range of a basic RTL-SDR</span>'}</td><td>${esc(table.regions[channel.region])}</td><td class="small">${esc(table.transmit[channel.transmit])}</td></tr>`).join('')}</tbody></table></div>` : ''
    }).join('')
    container.querySelector('#freq-list').innerHTML = html || '<p class="muted">Nothing matches.</p>'
  }

  function antennaHtml() {
    return `<div class="grid two"><section class="card stack-sm"><h3>Length calculator</h3>
      <div class="field"><label for="ant-mhz">Frequency in MHz</label><input type="text" id="ant-mhz" inputmode="decimal" value="${esc(ctx.query.mhz || '156.8')}"></div>
      <div id="ant-result" aria-live="polite"></div></section>
      <section class="card"><h3>Build a simple dipole</h3><img class="guide-image" src="/guides/dipole.svg" alt="Two equal wires in a line, one joined to the center of the cable and the other to its shield">
      <ol><li>Cut two wires to the length shown for each side.</li><li>Join one to the center of the antenna cable and the other to its shield. They must not touch.</li><li>Stretch them in a straight line: upright for aircraft, ships and walkie-talkies.</li><li>Place it outside or at a window, as high as is safe.</li></ol>
      <div class="notice warn">${icon('alert')} <span>Keep antennas well away from power lines. Unplug an outdoor antenna before a thunderstorm.</span></div></section></div>`
  }

  function drawAntenna() {
    const mhz = num(container.querySelector('#ant-mhz').value)
    const target = container.querySelector('#ant-result')
    if (!(mhz > 0)) {
      target.innerHTML = '<p class="muted">Enter a frequency.</p>'
      return
    }
    // Wire is electrically about 5 % longer than it measures.
    const quarter = (299.792458 / mhz / 4) * 0.95
    const show = (meters) => (meters >= 1 ? `${meters.toFixed(2)} m` : `${(meters * 100).toFixed(1)} cm`)
    target.innerHTML = `<dl class="kv"><dt>Each side of a dipole</dt><dd><strong>${show(quarter)}</strong></dd><dt>Whole dipole</dt><dd>${show(quarter * 2)}</dd><dt>Wavelength</dt><dd>${show(299.792458 / mhz)}</dd></dl><p class="small muted">Good enough for listening. An antenna for transmitting must be adjusted with a meter.</p>`
  }

  function logHtml() {
    return `<section class="card"><h3>Write down what you hear</h3><form id="log-form" class="form-grid mt">
        <div class="field"><label for="log-mhz">MHz</label><input type="text" id="log-mhz" inputmode="decimal" required></div>
        <div class="field"><label for="log-mode">Mode</label><select id="log-mode">${MODES.map((mode) => `<option>${mode}</option>`).join('')}</select></div>
        <div class="field span-2"><label for="log-text">Who, what, where</label><textarea id="log-text" rows="2" maxlength="500" required></textarea></div>
        <div class="field"><button class="btn primary" type="submit">${icon('plus')} Add</button></div></form></section>
      <section class="card mt"><div class="card-head"><h3>${esc(fmtNumber(entries.length))} entries</h3>${entries.length ? `<button class="btn small" type="button" data-action="export">${icon('download')} Export CSV</button>` : ''}</div>
      ${entries.map((entry) => `<div class="list-item"><div class="list-main"><div class="list-title"><span class="mono">${esc(entry.mhz)} MHz</span> ${esc(entry.mode)}</div><div class="wrap-any">${esc(entry.text)}</div><div class="list-sub">${esc(fmtDate(entry.at))}</div></div><div class="list-actions"><button class="icon-btn small danger" type="button" data-remove="${esc(entry.id)}" aria-label="Delete entry">${icon('trash')}</button></div></div>`).join('') || '<p class="muted">Nothing yet. Notes with time and frequency show patterns, such as when a local network meets.</p>'}</section>`
  }

  function draw() {
    container.innerHTML = `<div class="tabs" role="tablist">${TABS.map((item) => `<button class="tab${item.id === tab ? ' active' : ''}" type="button" role="tab" aria-selected="${item.id === tab}" data-tab="${item.id}">${esc(item.label)}</button>`).join('')}</div>${{ listen: listenHtml, frequencies: frequenciesHtml, antenna: antennaHtml, log: logHtml }[tab]()}`
    if (tab === 'frequencies') drawFrequencies()
    if (tab === 'antenna') drawAntenna()
  }

  async function refresh() {
    status = await api('/api/radio')
    if (ctx.isActive()) draw()
  }

  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  container.addEventListener('input', () => {
    if (tab === 'frequencies') drawFrequencies()
    if (tab === 'antenna') drawAntenna()
  }, options)
  container.addEventListener('submit', async (event) => {
    event.preventDefault()
    const value = (id) => event.target.querySelector(id).value.trim().replace(/^(-?\d+),(\d+)$/, '$1.$2')
    try {
      if (event.target.id === 'location-form') {
        await api('/api/radio/location', { method: 'PUT', body: { lat: value('#loc-lat'), lon: value('#loc-lon'), altitude: value('#loc-alt') } })
        toast('Position saved.')
        await refresh()
      } else {
        await api('/api/radio/log', { method: 'POST', body: { mhz: value('#log-mhz'), mode: event.target.querySelector('#log-mode').value, text: event.target.querySelector('#log-text').value } })
        entries = (await api('/api/radio/log')).entries
        if (ctx.isActive()) draw()
      }
    } catch (error) {
      toast(error.message, 'err')
    }
  }, options)
  container.addEventListener('click', async (event) => {
    const button = event.target.closest('button')
    if (!button || button.type === 'submit') return
    const { tab: next, action, start, stop, remove } = button.dataset
    if (next) return navigate(`#/radio?tab=${next}`)
    button.disabled = true
    try {
      if (action === 'refresh') await refresh()
      else if (action === 'export') downloadText('beacon-radio-log.csv', [['Time', 'MHz', 'Mode', 'Text'], ...entries.map((entry) => [entry.at, entry.mhz, entry.mode, entry.text])])
      else if (start || stop) {
        await api(`/api/services/${encodeURIComponent(start || stop)}/${start ? 'start' : 'stop'}`, { method: 'POST' })
        await refresh()
      } else if (remove && await confirmDialog({ title: 'Delete this entry?', message: 'It cannot be brought back.', confirmLabel: 'Delete', danger: true })) {
        await api(`/api/radio/log/${encodeURIComponent(remove)}`, { method: 'DELETE' })
        entries = entries.filter((entry) => entry.id !== remove)
        if (ctx.isActive()) draw()
      }
    } catch (error) {
      toast(error.message, 'err')
    } finally {
      button.disabled = false
    }
    return undefined
  }, options)

  draw()
  const off = ctx.onTick(() => {
    if (tab !== 'listen' || !status.apps.some((app) => ['installing', 'updating', 'uninstalling'].includes(app.installationStatus))) return
    refresh().catch(() => {})
  })
  return () => {
    off()
    listeners.abort()
  }
}
