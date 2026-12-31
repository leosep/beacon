import { esc, fmtBytes, fmtDate, icon, timeAgo } from '../ui.js'
import { saveBlob, setSession, uploadFile } from '../api.js'

const TABS = [
  { id: 'general', label: 'General' },
  { id: 'assistant', label: 'AI assistant' },
  { id: 'security', label: 'Security' },
  { id: 'updates', label: 'Updates' },
  { id: 'backups', label: 'Backups' },
  { id: 'logs', label: 'Logs' },
]

export async function render(container, ctx) {
  const { api, toast, confirmDialog } = ctx
  const tab = TABS.some((item) => item.id === ctx.query.tab) ? ctx.query.tab : 'general'
  let data = {}

  const loaders = {
    general: async () => ({ settings: await api('/api/settings'), info: await api('/api/system/info') }),
    assistant: async () => ({ settings: await api('/api/settings'), models: await api('/api/ai/models') }),
    security: async () => ({ settings: await api('/api/settings') }),
    updates: async () => ({ settings: await api('/api/settings'), core: await api('/api/system/update') }),
    backups: async () => ({ ...(await api('/api/system/backups')), active: (await api('/api/jobs?active=1&type=system.backup')).jobs }),
    logs: async () => api('/api/system/logs?limit=300'),
  }

  function generalHtml() {
    const { settings, info } = data
    const names = { zim: 'Library', maps: 'Maps', kb_uploads: 'Documents', kb_index: 'Document index', ollama: 'AI models', 'ollama-mini': 'Small AI model', qdrant: 'Vector index', custom: 'Custom apps' }
    const usage = Object.entries(info.storageBreakdown || {}).filter(([, bytes]) => bytes > 0)
    return `<div class="grid two">
      <form class="card stack-sm" data-form="general">
        <div class="card-head"><h3>${icon('settings')} Device</h3></div>
        <div class="field"><label for="device-name">Device name</label>
          <input id="device-name" type="text" maxlength="40" value="${esc(settings.deviceName)}" autocomplete="off"></div>
        <div><button class="btn primary" type="submit">${icon('check')} Save</button></div>
      </form>
      <section class="card">
        <div class="card-head"><h3>${icon('hard-drive')} Storage</h3></div>
        <dl class="kv">
          <dt>Free space</dt><dd>${esc(fmtBytes(info.storage?.freeBytes))} of ${esc(fmtBytes(info.storage?.totalBytes))}</dd>
          ${usage.map(([key, bytes]) => `<dt>${esc(names[key] || key)}</dt><dd>${esc(fmtBytes(bytes))}</dd>`).join('')}
          <dt>Profile</dt><dd>${esc(info.profile)}</dd>
          <dt>Version</dt><dd>${esc(info.version)}</dd>
        </dl>
      </section>
    </div>`
  }

  function assistantHtml() {
    const { settings, models } = data
    const names = [...new Set([settings.aiModel, ...models.models.filter((model) => model.installed).map((model) => model.name)])]
    const option = (value, label, selected) => `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`
    return `<div class="grid two">
      <form class="card stack-sm" data-form="answers">
        <div class="card-head"><h3>${icon('spark')} Answers</h3></div>
        <div class="field"><label for="ai-model">Default model</label><select id="ai-model">${names.map((name) => option(name, name, settings.aiModel)).join('')}</select></div>
        <div class="field"><label for="ai-style">Style</label><select id="ai-style">${[['balanced', 'Balanced'], ['brief', 'Brief'], ['detailed', 'Detailed'], ['simple', 'Plain words']].map(([id, label]) => option(id, label, settings.ai.style)).join('')}</select></div>
        <div class="field"><label for="ai-instructions">Your instructions <span class="muted">(optional)</span></label><textarea id="ai-instructions" rows="4" maxlength="2000" placeholder="We live at 2,000 metres and use metric units.">${esc(settings.ai.instructions)}</textarea></div>
        <div class="field"><label for="ai-context">Memory for each conversation</label><select id="ai-context">${[2048, 4096, 8192, 16384, 32768].map((size) => `<option value="${size}" ${size === settings.ai.contextSize ? 'selected' : ''}>${size.toLocaleString('en-US')} tokens</option>`).join('')}</select><span class="hint">Larger values need more RAM. 4,096 suits small computers.</span></div>
        <label class="check"><input type="checkbox" id="ai-thinking" ${settings.ai.thinking ? 'checked' : ''}><span>Let models think before answering<small>Only some models support it. Answers take longer.</small></span></label>
        <div><button class="btn primary" type="submit">${icon('check')} Save</button></div>
      </form>
      <form class="card stack-sm" data-form="ai-server">
        <div class="card-head"><h3>${icon('link')} Another AI server</h3></div>
        <p class="small muted">Use a faster computer for the assistant. Questions, images and document passages are sent to it, so choose one you trust. Leave the address empty to use this device.</p>
        <div class="field"><label for="remote-type">Type</label><select id="remote-type">${option('ollama', 'Ollama', settings.aiRemoteType)}${option('openai', 'OpenAI-compatible (LM Studio, llama.cpp, vLLM…)', settings.aiRemoteType)}</select></div>
        <div class="field"><label for="remote-url">Address</label><input id="remote-url" type="url" placeholder="http://192.168.1.20:11434" value="${esc(settings.aiRemoteUrl)}"></div>
        <div class="field"><label for="remote-key">Access key <span class="muted">(if the server asks for one)</span></label><input id="remote-key" type="password" autocomplete="off" maxlength="400" placeholder="${settings.aiRemoteKeySet ? 'Saved. Type to replace it.' : ''}"></div>
        ${settings.aiRemoteKeySet ? '<label class="check"><input type="checkbox" id="remote-key-clear"><span>Forget the saved key</span></label>' : ''}
        <div class="row"><button class="btn primary" type="submit">${icon('check')} Save</button><span class="chip ${models.available ? 'ok' : 'amber'}">${models.available ? 'Connected' : 'Not reachable'}</span></div>
      </form></div>`
  }

  function securityHtml() {
    return `<div class="grid two">
      <form class="card stack-sm" data-form="password">
        <div class="card-head"><h3>${icon('key')} Administrator password</h3></div>
        <input type="text" name="username" value="admin" autocomplete="username" hidden>
        <div class="field"><label for="current-password">Current password</label><input id="current-password" type="password" autocomplete="current-password" maxlength="200" required></div>
        <div class="field"><label for="new-password">New password</label><input id="new-password" type="password" autocomplete="new-password" minlength="10" maxlength="200" required>
          <span class="hint">At least 10 characters. Every other device is signed out.</span></div>
        <div class="field"><label for="repeat-password">Repeat the new password</label><input id="repeat-password" type="password" autocomplete="new-password" maxlength="200" required></div>
        <div><button class="btn primary" type="submit">${icon('check')} Change password</button></div>
      </form>
      <section class="card stack-sm">
        <div class="card-head"><h3>${icon('shield')} Access</h3></div>
        <label class="check"><input type="checkbox" data-setting="publicPortal" ${data.settings.publicPortal ? 'checked' : ''}>
          <span>Show running apps on the sign-in page<small>Lets people on your network open apps without the administrator password.</small></span></label>
        <div class="notice small">Installed apps have their own address and their own sign-in. This password protects Beacon itself, not those apps.</div>
      </section>
    </div>`
  }

  function updatesHtml() {
    const auto = data.settings.autoUpdate
    const core = data.core
    const host = core.hostStatus
    return `<div class="grid two">
      <section class="card stack-sm">
        <div class="card-head"><h3>${icon('refresh')} Beacon</h3>${core.updateAvailable ? '<span class="chip amber">Update available</span>' : ''}</div>
        <dl class="kv">
          <dt>Installed</dt><dd>${esc(core.currentVersion)}</dd>
          <dt>Latest known</dt><dd>${esc(core.info?.latestVersion || 'Not checked')}</dd>
          <dt>Last check</dt><dd>${esc(timeAgo(core.info?.checkedAt))}</dd>
          ${host ? `<dt>Last update</dt><dd>${esc(host.state || 'unknown')} · ${esc(timeAgo(host.finishedAt || host.startedAt))}${host.message ? ` — ${esc(host.message)}` : ''}</dd>` : ''}
        </dl>
        ${core.info?.error ? `<div class="notice warn small">${esc(core.info.error)}</div>` : ''}
        ${core.info?.latestNotes ? `<div class="notice small">${esc(core.info.latestNotes)}</div>` : ''}
        ${core.pendingRequest ? '<div class="notice small">An update was requested and is waiting for the host.</div>' : ''}
        <div class="row">
          ${core.manifestConfigured ? `<button class="btn" type="button" data-action="check-core">${icon('search')} Check for updates</button>` : ''}
          <button class="btn ${core.updateAvailable ? 'primary' : ''}" type="button" data-action="request-core">${icon('restart')} Rebuild and restart</button>
        </div>
        ${core.logTail ? `<details><summary class="small muted">Update log</summary><pre class="log-view">${esc(core.logTail)}</pre></details>` : ''}
      </section>
      <form class="card stack-sm" data-form="auto-update">
        <div class="card-head"><h3>${icon('clock')} Automatic updates</h3></div>
        <label class="check"><input type="checkbox" id="auto-apps" ${auto.enabled && auto.includeApps ? 'checked' : ''}><span>Installed apps<small>If a new version does not start, the previous one is put back.</small></span></label>
        <label class="check"><input type="checkbox" id="auto-content" ${auto.enabled && auto.includeContent ? 'checked' : ''}><span>Library files<small>New editions can be many gigabytes. The old file is removed after the new one is verified.</small></span></label>
        <label class="check"><input type="checkbox" id="auto-core" ${auto.enabled && auto.includeCore ? 'checked' : ''} ${core.manifestConfigured ? '' : 'disabled'}><span>Beacon itself<small>Minor versions only. Beacon restarts during the update.</small></span></label>
        <div class="form-grid">
          <div class="field"><label for="window-start">From</label><input id="window-start" type="time" value="${esc(auto.windowStart)}" required></div>
          <div class="field"><label for="window-end">Until</label><input id="window-end" type="time" value="${esc(auto.windowEnd)}" required></div>
        </div>
        <p class="small muted">Last check ${esc(timeAgo(auto.lastCheckAt))} · last run ${esc(timeAgo(auto.lastRunAt))}</p>
        <div class="row"><button class="btn primary" type="submit">${icon('check')} Save</button>
          <button class="btn" type="button" data-action="check-apps">${icon('search')} Check apps now</button></div>
      </form>
    </div>`
  }

  function backupsHtml() {
    const active = data.active?.[0]
    const rows = data.backups.map((backup) => `<tr>
      <td><strong>${esc(fmtDate(backup.createdAt))}</strong>${backup.uploaded ? ' <span class="chip">Uploaded</span>' : ''}<div class="small muted mono wrap-any">${esc(backup.name)}</div></td>
      <td>${esc(fmtBytes(backup.sizeBytes))}</td>
      <td><div class="row gap-sm">
        <button class="btn small" type="button" data-action="download-backup" data-name="${esc(backup.name)}">${icon('download')} Download</button>
        <button class="btn small" type="button" data-action="restore-backup" data-name="${esc(backup.name)}" ${active ? 'disabled' : ''}>${icon('restart')} Restore</button>
        <button class="btn small danger" type="button" data-action="delete-backup" data-name="${esc(backup.name)}">${icon('trash')} Delete</button>
      </div></td></tr>`).join('')
    return `<div class="stack">
      <form class="card stack-sm" data-form="backup">
        <div class="card-head"><h3>${icon('hard-drive')} Create a backup</h3></div>
        <label class="check"><input type="checkbox" id="backup-content" checked><span>Include content and app data<small>Library, maps, documents and app folders. AI models and the vector index are left out because they can be downloaded or rebuilt.</small></span></label>
        <label class="check"><input type="checkbox" id="backup-stop" checked><span>Stop apps while copying<small>Recommended. App databases copied while in use may not restore cleanly.</small></span></label>
        <div class="notice small">Backups contain private data and app credentials. Keep a copy on another device, stored encrypted.</div>
        <div class="row"><button class="btn primary" type="submit" ${active ? 'disabled' : ''}>${active ? '<span class="spinner"></span> Backup in progress…' : `${icon('plus')} Create backup`}</button>
          <button class="btn" type="button" data-action="upload-backup">${icon('upload')} Upload archive</button>
          <input type="file" id="backup-file" accept=".gz,application/gzip" hidden></div>
      </form>
      <section class="card">
        <div class="card-head"><h3>Saved backups</h3><span class="small muted mono">${esc(data.backupDir)}</span></div>
        ${rows ? `<div class="table-wrap"><table class="table"><thead><tr><th>Created</th><th>Size</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div>`
          : `<div class="empty">${icon('hard-drive')}<strong>No backups yet</strong><span>Create one before big changes and copy it to another device.</span></div>`}
      </section>
    </div>`
  }

  function logsHtml() {
    const lines = data.entries.map((entry) => `${entry.ts} [${entry.level}] ${entry.message}${entry.error ? ` (${entry.error})` : ''}`).join('\n')
    return `<section class="card">
      <div class="card-head"><h3>${icon('terminal')} Activity log</h3><div class="row gap-sm"><button class="btn small" type="button" data-action="debug">${icon('download')} Debug report</button><button class="btn small" type="button" data-action="reload">${icon('refresh')} Refresh</button></div></div>
      <p class="small muted">The debug report helps others help you. Addresses, names and keys are removed, but read it before you share it.</p>
      <pre class="log-view" tabindex="0">${esc(lines || 'No entries yet.')}</pre>
    </section>`
  }

  const views = { general: generalHtml, assistant: assistantHtml, security: securityHtml, updates: updatesHtml, backups: backupsHtml, logs: logsHtml }

  function draw() {
    if (!ctx.isActive()) return
    container.innerHTML = `
      <div class="tabs" role="tablist" aria-label="Settings sections">
        ${TABS.map((item) => `<button type="button" role="tab" class="tab${item.id === tab ? ' active' : ''}" aria-selected="${item.id === tab}" data-tab="${item.id}">${esc(item.label)}</button>`).join('')}
      </div>${views[tab]()}`
  }

  async function reload() {
    data = await loaders[tab]()
    draw()
  }

  /** The server restarts after a restore; wait for it before reloading the page. */
  async function waitForRestart() {
    container.innerHTML = '<div class="empty"><span class="spinner lg"></span><strong>Beacon is restarting…</strong><span>This page reloads when it is back.</span></div>'
    await new Promise((resolve) => setTimeout(resolve, 4000))
    for (let attempt = 0; attempt < 90; attempt += 1) {
      if (await api('/api/health').then(() => true, () => false)) break
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    window.location.reload()
  }

  const field = (id) => container.querySelector(id)

  const forms = {
    general: async () => {
      await api('/api/settings', { method: 'PATCH', body: { deviceName: field('#device-name').value } })
      await ctx.refresh()
      toast('Settings saved.')
    },
    password: async () => {
      if (field('#new-password').value !== field('#repeat-password').value) throw new Error('The two new passwords do not match.')
      const { token } = await api('/api/auth/password', { method: 'POST', body: { currentPassword: field('#current-password').value, newPassword: field('#new-password').value } })
      setSession(token)
      toast('Password changed. Other devices were signed out.')
    },
    answers: async () => {
      await api('/api/settings', { method: 'PATCH', body: { aiModel: field('#ai-model').value, ai: { style: field('#ai-style').value, instructions: field('#ai-instructions').value, contextSize: Number(field('#ai-context').value), thinking: field('#ai-thinking').checked } } })
      toast('Settings saved.')
    },
    'ai-server': async () => {
      const key = field('#remote-key').value
      const body = { aiRemoteType: field('#remote-type').value, aiRemoteUrl: field('#remote-url').value }
      if (key || field('#remote-key-clear')?.checked) body.aiRemoteKey = key
      await api('/api/settings', { method: 'PATCH', body })
      toast('Server saved.')
    },
    'auto-update': async () => {
      const includeApps = field('#auto-apps').checked
      const includeContent = field('#auto-content').checked
      const includeCore = field('#auto-core').checked
      await api('/api/settings', { method: 'PATCH', body: { autoUpdate: { enabled: includeApps || includeContent || includeCore, includeApps, includeContent, includeCore, windowStart: field('#window-start').value, windowEnd: field('#window-end').value } } })
      toast('Update schedule saved.')
    },
    backup: async () => {
      await api('/api/system/backups', { method: 'POST', body: { includeContent: field('#backup-content').checked, stopApps: field('#backup-stop').checked } })
      toast('Backup started. You can follow it on the Jobs page.')
    },
  }

  const actions = {
    reload: async () => {},
    debug: async () => {
      const report = await api('/api/system/debug')
      saveBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), 'beacon-debug.json')
    },
    'check-core': async () => { await api('/api/system/update/check', { method: 'POST' }) },
    'request-core': async () => {
      const ok = await confirmDialog({ title: 'Rebuild and restart Beacon?', message: 'The interface is unavailable for a few minutes. Installed apps keep running and no data is removed.', confirmLabel: 'Rebuild' })
      if (ok) toast((await api('/api/system/update/request', { method: 'POST' })).note)
    },
    'check-apps': async () => {
      const { checked } = await api('/api/system/app-updates/check', { method: 'POST' })
      const available = checked.filter((item) => item.latest).length
      const failed = checked.filter((item) => !item.ok).length
      toast(`${available ? `${available} update${available === 1 ? '' : 's'} available.` : 'No app updates found.'}${failed ? ` ${failed} could not be checked.` : ''}`, failed ? 'err' : 'ok')
    },
    'download-backup': async (name) => {
      const { url } = await api(`/api/system/backups/${encodeURIComponent(name)}/ticket`, { method: 'POST' })
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
    },
    'delete-backup': async (name) => {
      if (!(await confirmDialog({ title: 'Delete this backup?', message: `${name} is removed permanently.`, confirmLabel: 'Delete', danger: true }))) return
      await api(`/api/system/backups/${encodeURIComponent(name)}`, { method: 'DELETE' })
      toast('Backup deleted.')
    },
    'restore-backup': async (name) => {
      const ok = await confirmDialog({
        title: 'Restore this backup?',
        message: `Settings, and content if the backup includes it, go back to how they were in ${name}. Current files are moved to the restore-previous folder. Your password does not change. Beacon restarts.`,
        confirmLabel: 'Restore',
        danger: true,
      })
      if (!ok) return
      toast('Restoring. Large backups take a while.')
      await api(`/api/system/backups/${encodeURIComponent(name)}/restore`, { method: 'POST' })
      await waitForRestart()
    },
    'upload-backup': async () => field('#backup-file').click(),
  }

  async function run(button, work, { refresh = true } = {}) {
    if (button) button.disabled = true
    try {
      await work()
      if (refresh && ctx.isActive()) await reload()
    } catch (error) {
      if (error?.name !== 'AbortError') toast(error.message, 'err')
    } finally {
      if (button) button.disabled = false
    }
  }

  const listeners = new AbortController()
  const { signal } = listeners
  container.addEventListener('submit', (event) => {
    const work = forms[event.target.dataset.form]
    if (!work) return
    event.preventDefault()
    run(event.target.querySelector('button[type=submit]'), work)
  }, { signal })
  container.addEventListener('click', (event) => {
    const tabButton = event.target.closest('[data-tab]')
    if (tabButton) return ctx.navigate(`#/settings?tab=${tabButton.dataset.tab}`)
    const button = event.target.closest('[data-action]')
    const work = button && actions[button.dataset.action]
    if (work) run(button, () => work(button.dataset.name), { refresh: button.dataset.action !== 'upload-backup' })
    return undefined
  }, { signal })
  container.addEventListener('change', (event) => {
    const { target } = event
    if (target.dataset.setting) run(target, () => api('/api/settings', { method: 'PATCH', body: { [target.dataset.setting]: target.checked } }))
    if (target.id === 'backup-file' && target.files[0]) {
      run(null, async () => {
        await uploadFile('/api/system/backups/upload', target.files[0])
        toast('Archive uploaded.')
      })
    }
  }, { signal })

  await reload()
  // Follow a running backup without redrawing forms the user may be editing.
  const off = ctx.onTick(async () => {
    if (tab !== 'backups' || !data.active?.length || !ctx.isActive()) return
    const { jobs } = await api('/api/jobs?active=1&type=system.backup').catch(() => ({ jobs: data.active }))
    if (!jobs.length && ctx.isActive()) await reload().catch(() => {})
  })
  return () => {
    off()
    listeners.abort()
  }
}
