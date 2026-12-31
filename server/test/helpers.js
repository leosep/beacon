import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApp, startServer } from '../src/index.js'
import { Logger } from '../src/logger.js'

export const SETUP_CODE = 'TEST1-CODE2'
export const PASSWORD = 'correct horse battery'

export async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'beacon-test-'))
}

export async function removeDir(dir) {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

/** Tests must never reach the network by accident. */
export const offlineFetch = async (url) => {
  throw new Error(`Unexpected network request: ${url}`)
}

function overridesFor(home, overrides) {
  const { env, config, ...rest } = overrides
  return {
    env: { BEACON_DOCKER_MODE: 'simulation', BEACON_HOME: home, BEACON_SETUP_CODE: SETUP_CODE, BEACON_DISABLE_SCHEDULER: '1', ...env },
    config: { ...config },
    logger: new Logger({ silent: true }),
    fetchImpl: offlineFetch,
    assertUrl: async (url) => new URL(url),
    arch: 'arm64',
    hostArch: 'arm64',
    ...rest,
  }
}

/** Build the backend without a network listener. */
export async function createTestApp(t, overrides = {}, home = null) {
  const dir = home || (await tempDir())
  const app = await createApp(overridesFor(dir, overrides))
  t.after(async () => {
    await app.shutdown()
    if (!home) await removeDir(dir)
  })
  return { app, home: dir }
}

/** Start the real HTTP server on a free port, signed in unless `signIn: false`. */
export async function startTestServer(t, { signIn = true, ...overrides } = {}) {
  const home = await tempDir()
  const app = await startServer({ overrides: overridesFor(home, overrides), port: 0, host: '127.0.0.1' })
  let token = ''
  const request = async (pathname, { method = 'GET', body, headers = {}, auth = true } = {}) => {
    const response = await fetch(`${app.url}${pathname}`, {
      method,
      headers: {
        ...(auth && token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined || body instanceof FormData || typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      // Not JSON.
    }
    return { status: response.status, headers: response.headers, text, json }
  }
  if (signIn) {
    const created = await request('/api/auth/setup', { method: 'POST', body: { code: SETUP_CODE, password: PASSWORD } })
    token = created.json.token
  }
  t.after(async () => {
    await app.close()
    await removeDir(home)
  })
  return { app, home, request, get token() { return token }, set token(value) { token = value } }
}
