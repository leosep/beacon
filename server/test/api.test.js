import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createRouter } from '../src/routes.js'
import { isAllowedHost, parseMultipart } from '../src/http.js'
import { PASSWORD, SETUP_CODE, createTestApp, startTestServer } from './helpers.js'

const PUBLIC = [
  'GET /api/auth/status', 'GET /api/health', 'GET /api/maps/files/:file', 'GET /api/portal',
  'GET /api/system/backups/:name/download', 'POST /api/auth/login', 'POST /api/auth/setup',
]

test('only the reviewed endpoints are public', async (t) => {
  const { app } = await createTestApp(t)
  const open = createRouter(app).routes.filter((route) => route.access !== 'admin').map((route) => `${route.method} ${route.pattern}`)
  assert.deepEqual(open.sort(), PUBLIC)
})

test('every other endpoint refuses anonymous and forged sessions', async (t) => {
  const server = await startTestServer(t)
  const routes = createRouter(server.app).routes.filter((route) => route.access === 'admin')
  assert.ok(routes.length > 80)
  for (const route of routes) {
    const path = route.pattern.replace(/:\w+/g, 'x')
    const result = await server.request(path, { method: route.method, auth: false, headers: { Authorization: `Bearer ${'A'.repeat(43)}` } })
    assert.equal(result.status, 401, `${route.method} ${route.pattern}`)
  }
})

test('first run, sign-in and sign-out over HTTP', async (t) => {
  const server = await startTestServer(t, { signIn: false })
  const { request } = server
  assert.deepEqual((await request('/api/auth/status')).json, { configured: false, authenticated: false, minPasswordLength: 10 })
  assert.equal((await request('/api/bootstrap')).json.error.code, 'password_not_set')
  assert.equal((await request('/api/auth/setup', { method: 'POST', body: { code: 'NOPE', password: PASSWORD } })).status, 403)
  server.token = (await request('/api/auth/setup', { method: 'POST', body: { code: SETUP_CODE, password: PASSWORD } })).json.token
  assert.equal((await request('/api/bootstrap')).status, 200)
  assert.equal((await request('/api/auth/logout', { method: 'POST' })).status, 200)
  assert.equal((await request('/api/bootstrap')).status, 401)
})

test('health, static files, errors and security headers', async (t) => {
  const { request } = await startTestServer(t)
  assert.equal((await request('/api/health')).json.status, 'ok')
  const page = await request('/')
  assert.match(page.text, /<title>Beacon/)
  const csp = page.headers.get('content-security-policy')
  assert.ok(!csp.includes('unsafe-eval') && csp.includes("frame-ancestors 'none'"))
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await request('/js/app.js', { headers: { 'If-Modified-Since': new Date(Date.now() + 1000).toUTCString() } })).status, 304)
  assert.equal((await request('/%2e%2e/%2e%2e/package.json')).status, 404)
  assert.equal((await request('/api/nope')).status, 404)
  const wrong = await request('/api/health', { method: 'DELETE' })
  assert.equal(wrong.status, 405)
  assert.match(wrong.headers.get('allow'), /GET/)
})

test('bodies must be bounded JSON', async (t) => {
  const { request } = await startTestServer(t, { config: { maxJsonBytes: 1024 } })
  const patch = (body, headers) => request('/api/settings', { method: 'PATCH', body, headers })
  assert.equal((await patch('{"theme":"light"}', { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await patch('{oops')).status, 400)
  assert.equal((await patch(JSON.stringify({ x: 'y'.repeat(2000) }))).status, 413)
  assert.equal((await patch('{"theme":"light"}')).json.theme, 'light')
})

test('unknown host names are refused to stop DNS rebinding', async (t) => {
  for (const host of ['192.168.1.4:8080', '[fd00::1]:8080', 'beacon', 'beacon.local:8080', 'pi.lan', 'localhost:8080']) assert.equal(isAllowedHost(host), true, host)
  for (const host of ['', 'evil.example', 'evil.example:8080', '192.168.1.4.evil.example', 'a b']) assert.equal(isAllowedHost(host), false, host)
  assert.equal(isAllowedHost('beacon.example.org', ['beacon.example.org']), true)
  const { app } = await startTestServer(t)
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: app.port, path: '/api/health', headers: { Host: 'evil.example' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  assert.equal(status, 421)
})

test('the portal lists running apps without exposing configuration', async (t) => {
  const { app, request } = await startTestServer(t)
  await request('/api/services/kiwix/install', { method: 'POST' })
  await request('/api/services/kiwix/env', { method: 'PUT', body: { env: 'SECRET_TOKEN=hunter2' } })
  await app.services.whenIdle()
  const portal = await request('/api/portal', { auth: false })
  assert.deepEqual(portal.json.apps.map((entry) => entry.id), ['kiwix'])
  assert.ok(!portal.text.includes('hunter2') && !portal.text.includes('image'))
  await request('/api/settings', { method: 'PATCH', body: { publicPortal: false } })
  assert.deepEqual((await request('/api/portal', { auth: false })).json, { enabled: false, deviceName: '', apps: [] })
})

test('documents upload, index and answer keyword searches offline', async (t) => {
  const { app, request } = await startTestServer(t)
  const form = new FormData()
  form.append('file', new Blob(['Boil water for one minute before drinking it.']), 'agua potable.txt')
  assert.equal((await request('/api/ai/documents', { method: 'POST', body: form })).status, 202)
  await app.jobs.waitForIdle()
  const found = await request('/api/ai/search?q=boil+water')
  assert.equal(found.json.mode, 'keyword')
  assert.match(found.json.results[0].chunk, /Boil water/)
  const chat = await request('/api/ai/chat', { method: 'POST', body: { message: 'How do I boil water?' } })
  assert.match(chat.text, /event: done/)
})

test('the server shuts down with an open chat stream', async (t) => {
  const never = new Promise(() => {})
  const { app, token } = await startTestServer(t)
  app.chat.answer = () => never
  const stream = await fetch(`${app.url}/api/ai/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: '{"message":"hi"}' })
  stream.text().catch(() => {})
  const started = Date.now()
  await app.close()
  assert.ok(Date.now() - started < 5000)
})

test('multipart parsing rejects malformed bodies', () => {
  const type = 'multipart/form-data; boundary=x'
  const part = (disposition, content) => `--x\r\nContent-Disposition: form-data; ${disposition}\r\n\r\n${content}\r\n`
  const parsed = parseMultipart(Buffer.from(`${part('name="a"', '1')}${part('name="f"; filename="n.txt"', 'data --x data')}--x--\r\n`), type)
  assert.equal(parsed.fields.a, '1')
  assert.equal(parsed.files[0].data.toString(), 'data --x data')
  assert.throws(() => parseMultipart(Buffer.from('--x\r\nbroken'), type))
  assert.throws(() => parseMultipart(Buffer.from('nothing'), type))
})
