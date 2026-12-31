import { esc, icon, iconSvg, serviceIcon, serviceUrl } from '../ui.js'
import { api, setSession } from '../api.js'

function portalHtml(portal) {
  const apps = (portal?.apps || []).map((app) => ({ ...app, url: serviceUrl(app) })).filter((app) => app.url)
  if (!apps.length) return ''
  return `<section class="login-portal" aria-labelledby="portal-title">
    <h2 id="portal-title" class="section-title">Open an app</h2>
    <div class="grid compact">
      ${apps.map((app) => `<a class="card clickable" href="${esc(app.url)}" target="_blank" rel="noopener noreferrer">
        <span class="app-icon">${iconSvg(serviceIcon(app.icon))}</span>
        <span class="grow"><strong>${esc(app.friendlyName)}</strong><span class="small muted">${esc(app.description || '')}</span></span>
      </a>`).join('')}
    </div>
  </section>`
}

/** Render the sign-in (or first-run password) screen and resolve once a session exists. */
export async function requireSession(container, status) {
  const portal = status.configured ? await api('/api/portal').catch(() => null) : null
  const minimum = Number(status.minPasswordLength) || 10
  const creating = !status.configured
  return new Promise((resolve) => {
    container.classList.add('login-screen')
    container.innerHTML = `
      <div class="login-wrap">
        <form class="card login-card" id="login-form">
          <img src="/brand/logo.svg" alt="" width="56" height="56">
          <h1>${creating ? 'Create the administrator password' : esc(portal?.deviceName || 'Sign in to Beacon')}</h1>
          <p class="muted">${creating
            ? 'Anyone who signs in can install apps and change this device, so only people with access to it can set the password.'
            : 'Sign in to manage apps, library, maps and the assistant.'}</p>
          ${creating ? `<div class="field">
            <label for="login-code">Setup code</label>
            <input id="login-code" type="text" class="mono" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
            <span class="hint">Shown at the end of the installation. To see it again, run <code>beacon setup-code</code> on the device.</span>
          </div>` : ''}
          <input type="text" name="username" value="admin" autocomplete="username" hidden>
          <div class="field">
            <label for="login-password">${creating ? 'New password' : 'Password'}</label>
            <input id="login-password" type="password" autocomplete="${creating ? 'new-password' : 'current-password'}" maxlength="200" ${creating ? `minlength="${minimum}"` : ''} required>
            ${creating ? `<span class="hint">At least ${minimum} characters. A short sentence works well.</span>` : ''}
          </div>
          ${creating ? `<div class="field">
            <label for="login-repeat">Repeat the password</label>
            <input id="login-repeat" type="password" autocomplete="new-password" maxlength="200" required>
          </div>` : ''}
          <div class="notice err" id="login-error" role="alert" hidden></div>
          <button class="btn primary block" type="submit">${icon('key')} ${creating ? 'Create password' : 'Sign in'}</button>
          ${creating ? '' : '<p class="small muted">Forgot the password? Run <code>beacon reset-password</code> on the device.</p>'}
        </form>
        ${portalHtml(portal)}
      </div>`
    const form = container.querySelector('#login-form')
    const errorBox = container.querySelector('#login-error')
    const button = form.querySelector('button[type=submit]')
    const value = (id) => container.querySelector(id)?.value || ''
    const showError = (message) => {
      errorBox.textContent = message
      errorBox.hidden = !message
    }
    form.querySelector('input:not([hidden])').focus()
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      showError('')
      if (creating && value('#login-password') !== value('#login-repeat')) {
        showError('The two passwords do not match.')
        return
      }
      button.disabled = true
      try {
        const { token } = creating
          ? await api('/api/auth/setup', { method: 'POST', body: { code: value('#login-code'), password: value('#login-password') } })
          : await api('/api/auth/login', { method: 'POST', body: { password: value('#login-password') } })
        setSession(token)
        container.classList.remove('login-screen')
        resolve()
      } catch (error) {
        showError(error.message)
        button.disabled = false
        container.querySelector('#login-password').select()
      }
    })
  })
}
