import { esc, fmtBytes, fmtMb, icon, iconSvg, toast, statusBadge } from '../ui.js'

const STEP_LABELS = ['Profile', 'Apps', 'Library', 'Review']

export async function render(container, ctx) {
  const { api } = ctx
  ctx.setTitle('Setup')
  let options
  try {
    options = await api('/api/setup')
  } catch (error) {
    container.innerHTML = `<div class="setup-wrap"><div class="card"><h3>Setup could not be loaded</h3><p class="muted">${esc(error.message)}</p></div></div>`
    return
  }
  if (!ctx.isActive()) return

  if (options.completed || ctx.state.setup?.completed) {
    renderCompleted(container, ctx, options)
    return
  }

  const profileById = Object.fromEntries((options.profiles || []).map((profile) => [profile.id, profile]))
  let profile = profileById[options.detectedProfile] ? options.detectedProfile : (profileById[options.profile] ? options.profile : options.profiles[0]?.id)
  let deviceName = ctx.state.setup?.deviceName || ''
  let selectedApps = new Set(profileById[profile]?.apps || [])
  let selectedResources = new Set(profileById[profile]?.resources || [])
  let wikipedia = 'none'
  let step = 0
  let submitting = false
  let result = null

  function memoryLabel() {
    return options.host?.memoryBytes ? fmtBytes(options.host.memoryBytes, 0) : '—'
  }

  function profileWarnings() {
    return profileById[profile]?.warnings || []
  }

  function chooseProfile(id) {
    if (profile === id) return
    profile = id
    selectedApps = new Set(profileById[profile]?.apps || [])
    selectedResources = new Set(profileById[profile]?.resources || [])
    draw()
  }

  function stepPills() {
    return STEP_LABELS.map((label, index) => {
      const cls = index === step ? 'active' : index < step ? 'done' : ''
      return `<button type="button" class="step-pill ${cls}" data-step="${index}" ${index > step ? 'disabled style="opacity:.55;cursor:default"' : ''}>
        <span class="num">${index < step ? '✓' : index + 1}</span>${esc(label)}</button>`
    }).join('')
  }

  function hostSummary() {
    const host = options.host || {}
    return `
      <div class="chips">
        <span class="chip mono">${esc(host.arch || 'unknown')}</span>
        <span class="chip">${esc(memoryLabel())} RAM</span>
        <span class="chip">${esc(String(host.cpus || '—'))} CPUs</span>
        <span class="chip">${host.simulated ? 'Simulation mode' : host.dockerAvailable ? 'Docker ready' : 'Docker unavailable'}</span>
      </div>`
  }

  function renderStepProfile() {
    const cards = (options.profiles || []).map((item) => {
      const selected = item.id === profile
      const recommended = item.id === options.detectedProfile
      return `<button type="button" class="choice${selected ? ' selected' : ''}" data-profile="${esc(item.id)}" aria-pressed="${selected}">
        <span class="app-icon">${iconSvg(item.id === 'pi3' ? 'cpu' : item.id === 'pi4' ? 'cpu' : 'hard-drive')}</span>
        <span class="grow">
          <strong>${esc(item.label)}${recommended ? ' <span class="chip amber">Detected</span>' : ''}</strong>
          <small>${esc(item.summary || '')}</small>
          <span class="chips" style="margin-top:8px">
            <span class="chip">${(item.apps || []).length} recommended apps</span>
            <span class="chip">${(item.resources || []).length} library packs</span>
          </span>
        </span>
      </button>`
    }).join('')
    return `
      <div class="hero" style="margin-bottom:16px">
        <img class="hero-mark" src="/brand/logo.svg" alt="">
        <h2>Welcome to Beacon</h2>
        <p>Your own offline knowledge server. Pick the hardware profile that fits this device, then choose which apps and library packs to install first. You can add or remove anything later.</p>
        <div style="margin-top:12px">${hostSummary()}</div>
      </div>
      <div class="card">
        <div class="card-head"><h3>Choose a profile</h3><span class="muted small">The installer's profile is authoritative for container limits.</span></div>
        <div class="choice-grid">${cards}</div>
        <div class="field mt">
          <label for="setup-device">Device name <span class="muted">(optional)</span></label>
          <input id="setup-device" type="text" maxlength="40" placeholder="e.g. Classroom Beacon" value="${esc(deviceName)}" autocomplete="off">
          <span class="hint">Shown in the interface and logs. Up to 40 characters.</span>
        </div>
        ${profileWarnings().length ? `<div class="notice warn mt"><strong>Keep in mind for this profile</strong><ul style="margin:6px 0 0;padding-left:18px">${profileWarnings().map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul></div>` : ''}
      </div>`
  }

  function renderStepApps() {
    const apps = options.apps?.[profile] || []
    const rows = apps.map((app) => {
      const checked = selectedApps.has(app.id)
      return `<label class="pick-row${checked ? ' selected' : ''}">
        <input type="checkbox" data-app="${esc(app.id)}" ${checked ? 'checked' : ''}>
        <span class="app-icon">${iconSvg(app.icon || 'box')}</span>
        <span class="grow">
          <span class="row" style="gap:6px"><strong>${esc(app.friendlyName)}</strong>${app.recommended ? '<span class="chip amber">Recommended</span>' : ''}${app.poweredBy ? `<span class="muted small">by ${esc(app.poweredBy)}</span>` : ''}</span>
          <span class="small muted" style="display:block">${esc(app.description || '')}</span>
          <span class="chips" style="margin-top:5px"><span class="chip">~${esc(String(app.minMemoryMB || 128))} MB RAM</span><span class="chip">~${esc(String(app.minDiskMB || 64))} MB disk</span></span>
        </span>
      </label>`
    }).join('')
    return `
      <div class="card">
        <div class="card-head">
          <div><h3>Install your first apps</h3><div class="muted small">Apps install in the background after setup. The Kiwix Reader opens your library.</div></div>
          <div class="row gap-sm">
            <button type="button" class="btn small ghost" id="apps-recommended">Select recommended</button>
            <button type="button" class="btn small ghost" id="apps-clear">Clear all</button>
          </div>
        </div>
        ${apps.length ? `<div class="choice-list">${rows}</div>` : '<div class="empty"><strong>No apps are recommended for this profile.</strong></div>'}
        <div class="notice mt">Installing several apps at once is fine: installs run one at a time so the device stays responsive. On a Pi 3 with 1 GB RAM, start with one or two.</div>
      </div>`
  }

  function renderStepLibrary() {
    const resources = options.resources || []
    const rows = resources.map((item) => {
      const checked = selectedResources.has(item.id)
      return `<label class="pick-row${checked ? ' selected' : ''}">
        <input type="checkbox" data-resource="${esc(item.id)}" ${checked ? 'checked' : ''}>
        <span class="app-icon">${iconSvg(item.categoryIcon || 'book')}</span>
        <span class="grow">
          <span class="row" style="gap:6px"><strong>${esc(item.name)}</strong>${item.recommended ? '<span class="chip amber">Recommended</span>' : ''}<span class="chip">${esc(fmtMb(item.totalSizeMb))}</span></span>
          <span class="small muted" style="display:block">${esc(item.description || '')}</span>
          <span class="small muted" style="display:block">${esc((item.titles || []).slice(0, 4).join(' · '))}${(item.titles || []).length > 4 ? ' …' : ''}</span>
        </span>
      </label>`
    }).join('')
    const wikiOptions = options.wikipedia || []
    const wikiRows = wikiOptions.map((option) => `
      <label class="pick-row${wikipedia === option.id ? ' selected' : ''}">
        <input type="radio" name="setup-wikipedia" data-wikipedia="${esc(option.id)}" ${wikipedia === option.id ? 'checked' : ''}>
        <span class="grow">
          <strong>${esc(option.name)}</strong>${option.id !== 'none' && option.sizeMb ? ` <span class="chip">${esc(fmtMb(option.sizeMb))}</span>` : ''}
          <span class="small muted" style="display:block">${esc(option.description || '')}</span>
        </span>
      </label>`).join('')
    return `
      <div class="card">
        <div class="card-head">
          <div><h3>Starter library packs</h3><div class="muted small">Curated ZIM files download in the background and appear on the Library page.</div></div>
          <button type="button" class="btn small ghost" id="res-recommended">Select recommended</button>
        </div>
        ${rows.length ? `<div class="choice-list">${rows}</div>` : '<div class="empty"><strong>No starter packs are listed.</strong></div>'}
        <div class="notice mt small">Library downloads can be large. You can always cancel a download from the Jobs page and add packs later.</div>
      </div>
      ${wikiOptions.length ? `<div class="card mt">
        <div class="card-head"><h3>Wikipedia picker</h3><span class="muted small">Optional full encyclopedia</span></div>
        <div class="choice-list">${wikiRows}</div>
      </div>` : ''}`
  }

  function renderStepReview() {
    const appNames = [...selectedApps].map((id) => (options.apps?.[profile] || []).find((app) => app.id === id)?.friendlyName || id)
    const resourceNames = [...selectedResources].map((id) => (options.resources || []).find((item) => item.id === id)?.name || id)
    const wikiOption = (options.wikipedia || []).find((option) => option.id === wikipedia)
    const totalMb = [...selectedResources].reduce((sum, id) => sum + ((options.resources || []).find((item) => item.id === id)?.totalSizeMb || 0), 0) + (wikipedia !== 'none' ? (wikiOption?.sizeMb || 0) : 0)
    return `
      <div class="card">
        <div class="card-head"><h3>Review and finish</h3></div>
        <dl class="kv">
          <dt>Profile</dt><dd>${esc(profileById[profile]?.label || profile)}</dd>
          <dt>Device name</dt><dd>${deviceName.trim() ? esc(deviceName.trim()) : '<span class="muted">Not set</span>'}</dd>
          <dt>Apps to install</dt><dd>${appNames.length ? appNames.map((name) => `<span class="chip" style="margin:2px 4px 2px 0">${esc(name)}</span>`).join('') : '<span class="muted">None</span>'}</dd>
          <dt>Library packs</dt><dd>${resourceNames.length ? resourceNames.map((name) => `<span class="chip" style="margin:2px 4px 2px 0">${esc(name)}</span>`).join('') : '<span class="muted">None</span>'}${totalMb ? ` <div class="small muted" style="margin-top:4px">About ${esc(fmtMb(totalMb))} of downloads</div>` : ''}</dd>
          <dt>Wikipedia</dt><dd>${wikiOption && wikipedia !== 'none' ? `${esc(wikiOption.name)}${wikiOption.sizeMb ? ` (${esc(fmtMb(wikiOption.sizeMb))})` : ''}` : '<span class="muted">Skip for now</span>'}</dd>
        </dl>
        <div class="notice mt">After you finish, apps install and downloads start in the background. You can follow progress on the dashboard and the Jobs page. Everything can be changed later on the Apps, Library and Settings pages.</div>
      </div>`
  }

  function draw() {
    if (!ctx.isActive()) return
    const body = step === 0 ? renderStepProfile() : step === 1 ? renderStepApps() : step === 2 ? renderStepLibrary() : renderStepReview()
    const nextLabel = step === 3 ? (submitting ? 'Setting up…' : 'Finish setup') : 'Continue'
    container.innerHTML = `
      <div class="setup-wrap">
        <div class="steps" role="tablist" aria-label="Setup steps">${stepPills()}</div>
        ${body}
        <div class="row between mt-lg">
          <button type="button" class="btn ghost" id="setup-back" ${step === 0 || submitting ? 'disabled' : ''}>${icon('arrowLeft')} Back</button>
          <button type="button" class="btn primary" id="setup-next" ${submitting ? 'disabled' : ''}>${step === 3 ? `${submitting ? '<span class="spinner"></span>' : icon('check')} ` : ''}${esc(nextLabel)}${step < 3 ? ` ${icon('chevronRight')}` : ''}</button>
        </div>
      </div>`

    container.querySelectorAll('[data-step]').forEach((button) => {
      button.addEventListener('click', () => {
        const target = Number(button.dataset.step)
        if (target <= step && !submitting) {
          step = target
          draw()
        }
      })
    })
    container.querySelectorAll('[data-profile]').forEach((button) => {
      button.addEventListener('click', () => chooseProfile(button.dataset.profile))
    })
    const deviceInput = container.querySelector('#setup-device')
    deviceInput?.addEventListener('input', () => { deviceName = deviceInput.value })
    container.querySelectorAll('[data-app]').forEach((input) => {
      input.addEventListener('change', () => {
        if (input.checked) selectedApps.add(input.dataset.app)
        else selectedApps.delete(input.dataset.app)
        input.closest('.pick-row')?.classList.toggle('selected', input.checked)
      })
    })
    container.querySelectorAll('[data-resource]').forEach((input) => {
      input.addEventListener('change', () => {
        if (input.checked) selectedResources.add(input.dataset.resource)
        else selectedResources.delete(input.dataset.resource)
        input.closest('.pick-row')?.classList.toggle('selected', input.checked)
      })
    })
    container.querySelectorAll('[data-wikipedia]').forEach((input) => {
      input.addEventListener('change', () => {
        if (!input.checked) return
        wikipedia = input.dataset.wikipedia
        container.querySelectorAll('[data-wikipedia]').forEach((other) => other.closest('.pick-row')?.classList.toggle('selected', other.checked))
      })
    })
    container.querySelector('#apps-recommended')?.addEventListener('click', () => {
      selectedApps = new Set((options.apps?.[profile] || []).filter((app) => app.recommended).map((app) => app.id))
      draw()
    })
    container.querySelector('#apps-clear')?.addEventListener('click', () => {
      selectedApps = new Set()
      draw()
    })
    container.querySelector('#res-recommended')?.addEventListener('click', () => {
      selectedResources = new Set((options.resources || []).filter((item) => item.recommended).map((item) => item.id))
      if ((options.wikipedia || []).some((option) => option.id === 'none')) wikipedia = 'none'
      draw()
    })
    container.querySelector('#setup-back')?.addEventListener('click', () => {
      if (step > 0 && !submitting) {
        step -= 1
        draw()
      }
    })
    container.querySelector('#setup-next')?.addEventListener('click', async () => {
      if (submitting) return
      if (step < 3) {
        step += 1
        draw()
        return
      }
      submitting = true
      draw()
      try {
        result = await api('/api/setup', {
          method: 'POST',
          body: {
            profile,
            deviceName: deviceName.trim(),
            apps: [...selectedApps],
            resources: [...selectedResources],
            wikipedia,
          },
        })
        await ctx.refresh()
        ctx.toast('Setup complete. Installations and downloads are running in the background.')
        renderResult()
      } catch (error) {
        submitting = false
        toast(error.message, 'err')
        draw()
      }
    })
  }

  function renderResult() {
    if (!ctx.isActive()) return
    const warnings = result?.warnings || []
    const queuedApps = result?.queued?.apps || []
    const downloads = result?.queued?.downloads || []
    container.innerHTML = `
      <div class="setup-wrap">
        <div class="hero" style="margin-bottom:16px">
          <img class="hero-mark" src="/brand/logo.svg" alt="">
          <h2>Beacon is ready</h2>
          <p>Setup is complete. ${queuedApps.length ? `${queuedApps.length} app${queuedApps.length === 1 ? '' : 's'} queued to install. ` : ''}${downloads.length ? `${downloads.length} download${downloads.length === 1 ? '' : 's'} started.` : ''} You can watch progress from the dashboard and the Jobs page.</p>
        </div>
        <div class="card">
          <div class="card-head"><h3>What happens next</h3></div>
          <ul style="margin:0;padding-left:20px">
            <li>Apps install one at a time; each appears on the dashboard as soon as it is running.</li>
            <li>Library downloads run in the background and are listed on the Jobs page. Large files can take a while on a slow connection.</li>
            <li>Install the offline maps and AI assistant later from the Apps page when you need them.</li>
          </ul>
          ${warnings.length ? `<div class="notice warn mt"><strong>Notes</strong><ul style="margin:6px 0 0;padding-left:18px">${warnings.map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul></div>` : ''}
          <div class="row mt-lg">
            <a class="btn primary" href="#/dashboard">${icon('dashboard')} Go to dashboard</a>
            <a class="btn" href="#/jobs">${icon('jobs')} View jobs</a>
            <a class="btn ghost" href="#/library">Open library</a>
          </div>
        </div>
      </div>`
  }

  draw()
}

function renderCompleted(container, ctx, options) {
  const setup = ctx.state.setup || {}
  container.innerHTML = `
    <div class="setup-wrap">
      <div class="hero" style="margin-bottom:16px">
        <img class="hero-mark" src="/brand/logo.svg" alt="">
        <h2>Setup is already complete</h2>
        <p>This Beacon is configured with the ${esc(setup.profile || options.profile || 'standard')} profile${setup.deviceName ? ` as “${esc(setup.deviceName)}”` : ''}. You can add apps, library packs and maps from the main navigation.</p>
      </div>
      <div class="row">
        <a class="btn primary" href="#/dashboard">${icon('dashboard')} Dashboard</a>
        <a class="btn" href="#/apps">Apps</a>
        <a class="btn" href="#/library">Library</a>
        <a class="btn ghost" href="#/settings">Settings</a>
      </div>
    </div>`
}
