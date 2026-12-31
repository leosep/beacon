import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DockerClient } from '../src/docker.js'
import { mergeEnv, replaceImageTag, splitCommand } from '../src/services.js'
import { createTestApp } from './helpers.js'

const custom = (extra = {}) => ({ friendlyName: 'My app', image: 'ghcr.io/me/app:1.0.0', ports: [{ host: 8650, container: 80 }], ...extra })

test('install, stop, start and uninstall an app with its dependency', async (t) => {
  const { app, home } = await createTestApp(t)
  const { services, docker } = app
  await services.installService('ollama')
  await assert.rejects(services.installService('ollama'), { code: 'service_busy' })
  await services.whenIdle()
  assert.deepEqual([...docker.simContainers.keys()].sort(), ['beacon_ollama', 'beacon_qdrant'])
  assert.equal((await services.getService('ollama')).status, 'running')
  assert.equal((await services.controlService('ollama', 'stop')).status, 'stopped')
  assert.equal((await services.controlService('ollama', 'restart')).status, 'running')
  await assert.rejects(services.controlService('ollama', 'pause'), { code: 'invalid_action' })
  await services.uninstallService('ollama', { purge: true })
  await services.whenIdle()
  assert.equal((await services.getService('ollama')).installed, false)
  await fs.access(path.join(home, 'storage')) // Purge stays inside the app's own folders.
})

test('x86-only apps are refused on ARM64', async (t) => {
  const { app } = await createTestApp(t)
  const x86 = app.catalog.services.find((service) => !app.catalog.isArchSupported(service, 'arm64'))
  assert.ok(x86)
  await assert.rejects(app.services.installService(x86.id), { code: 'arch_not_supported' })
})

test('a failed update puts the previous version back', async (t) => {
  const { app } = await createTestApp(t)
  const { services, docker } = app
  await services.installService('kiwix')
  await services.whenIdle()
  const before = (await services.getService('kiwix')).installedImage
  const run = docker.runContainer.bind(docker)
  docker.runContainer = async (spec) => {
    if (spec.image.endsWith(':99.0.0')) throw new Error('exec format error')
    return run(spec)
  }
  await services.updateService('kiwix', { version: '99.0.0' })
  await services.whenIdle()
  const after = await services.getService('kiwix')
  assert.equal(after.status, 'running')
  assert.equal(after.installedImage, before)
  assert.equal(after.image, before)
  assert.match(after.lastError, /previous one was restored/)
  await assert.rejects(services.updateService('kiwix', { version: 'x y' }), { code: 'invalid_version' })
})

test('a first install continues once after a power cut', async (t) => {
  const { app } = await createTestApp(t)
  const runtime = app.services.runtime('kiwix')
  runtime.installationStatus = 'installing'
  app.services.recoverInterrupted()
  await app.services.resumeInterrupted()
  await app.services.whenIdle()
  assert.equal(runtime.status, 'running')

  const second = app.services.runtime('filebrowser')
  Object.assign(second, { installationStatus: 'installing', resumed: true })
  app.services.recoverInterrupted()
  await app.services.resumeInterrupted()
  assert.equal(second.installationStatus, 'error')
})

test('Homebox gets a key that is long enough and keeps it', async (t) => {
  const { app } = await createTestApp(t)
  await app.services.installService('homebox')
  await app.services.whenIdle()
  const key = app.services.runtime('homebox').generatedEnv.HBOX_AUTH_API_KEY_PEPPER
  assert.ok(Buffer.byteLength(key) >= 32)
  await app.services.updateService('homebox', { version: '99.0.0' })
  await app.services.whenIdle()
  assert.equal(app.services.runtime('homebox').generatedEnv.HBOX_AUTH_API_KEY_PEPPER, key)
})

test('an app is not reported as removed while Docker does not answer', async (t) => {
  const { app } = await createTestApp(t)
  await app.services.installService('kiwix')
  await app.services.whenIdle()
  const available = app.docker.available
  app.docker.available = async () => false
  await app.services.uninstallService('kiwix', { purge: true })
  await app.services.whenIdle()
  assert.equal(app.services.runtime('kiwix').installed, true)
  assert.match(app.services.runtime('kiwix').lastError, /nothing was removed/)
  app.docker.available = available
  await app.services.uninstallService('kiwix')
  await app.services.whenIdle()
  assert.equal(app.services.runtime('kiwix').installed, false)
})

test('removing or updating an app frees its old image', async (t) => {
  const { app } = await createTestApp(t)
  const removed = []
  app.docker.removeImage = async (image) => removed.push(image)
  await app.services.installService('kiwix')
  await app.services.whenIdle()
  const before = app.services.runtime('kiwix').installedImage
  await app.services.updateService('kiwix', { version: '99.0.0' })
  await app.services.whenIdle()
  assert.deepEqual(removed, [before])
  await app.services.uninstallService('kiwix')
  await app.services.whenIdle()
  assert.match(removed[1], /:99\.0\.0$/)
})

test('the small assistant brings its model and becomes the AI server', async (t) => {
  const calls = []
  const fetchImpl = async (input) => {
    calls.push(String(input))
    // The first download loses its connection, as when the app restarts.
    if (String(input).endsWith('/api/pull') && calls.filter((url) => url.endsWith('/api/pull')).length === 1) {
      return new Response(new ReadableStream({ start: (controller) => controller.error(new Error('terminated')) }))
    }
    if (String(input).endsWith('/api/pull')) return new Response('{"status":"success"}\n')
    return new Response('{"version":"1"}')
  }
  const { app } = await createTestApp(t, { fetchImpl })
  await app.services.installService('ollama-mini')
  await app.services.whenIdle()
  app.config.dockerMode = 'auto'
  assert.equal(app.ollama.baseUrl(), 'http://beacon_ollama_mini:11434')
  app.ollama.retryDelayMs = 1
  assert.equal(app.ollama.options().contextSize, 2048)
  app.ollama.pullStarter('gemma3:270m')
  for (let i = 0; i < 100 && app.stateStore.data.settings.aiModel !== 'gemma3:270m'; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(app.chat.defaultModel(), 'gemma3:270m')
  assert.ok(calls.includes('http://beacon_ollama_mini:11434/api/pull'))
  await app.services.installService('ollama')
  await app.services.whenIdle()
  assert.notEqual(app.ollama.baseUrl(), 'http://beacon_ollama_mini:11434')
})

test('operations cut short by a power loss can be retried', async (t) => {
  const { app } = await createTestApp(t)
  const runtime = app.services.runtime('kiwix')
  runtime.installationStatus = 'installing'
  app.services.recoverInterrupted()
  assert.equal(runtime.installationStatus, 'error')
  await app.services.installService('kiwix')
  await app.services.whenIdle()
  assert.equal(runtime.status, 'running')
})

test('a container removed outside Beacon can be recreated', async (t) => {
  const { app } = await createTestApp(t)
  await app.services.installService('kiwix')
  await app.services.whenIdle()
  app.docker.simContainers.clear()
  assert.equal((await app.services.getService('kiwix')).status, 'missing')
  await app.services.installService('kiwix')
  await app.services.whenIdle()
  assert.equal((await app.services.getService('kiwix')).status, 'running')
})

test('custom apps validate every field that reaches Docker', async (t) => {
  const { app } = await createTestApp(t)
  const bad = [
    { image: '--privileged' }, { image: 'a b' }, { ports: [{ host: 80, container: 80 }] }, { ports: [{ host: app.config.port, container: 80 }] },
    { env: { 'A-B': '1' } }, { env: { A: 'x\0' } }, { command: '"open' }, { customUrl: 'javascript:alert(1)' },
    { volumes: [{ source: '../../etc', target: '/x' }] }, { volumes: [{ source: '/etc', target: '/x' }] },
    { volumes: [{ source: 'a', target: '/data:rshared' }] }, { volumes: [{ source: 'a', target: '/var/run/docker.sock' }] }, { volumes: [{ source: 'a', target: '/' }] },
  ]
  for (const fields of bad) await assert.rejects(app.services.createCustomApp(custom(fields)), { status: 400 }, JSON.stringify(fields))
  const created = await app.services.createCustomApp(custom({ volumes: [{ source: 'config', target: '/config' }], env: 'A=b=c' }))
  await app.services.whenIdle()
  const record = app.docker.simContainers.get(created.containerName)
  assert.equal(record.env.A, 'b=c')
  assert.equal(record.binds[0].hostPath, path.join(app.config.storageDir, 'custom', created.id, 'config'))
  await assert.rejects(app.services.createCustomApp(custom()), { code: 'port_in_use' })
  assert.notEqual(await app.services.suggestPort(), 8650)
})

test('command, environment and image helpers', () => {
  assert.deepEqual(splitCommand(`run --name "two words" 'a\\b' c\\ d`), ['run', '--name', 'two words', 'a\\b', 'c d'])
  assert.deepEqual(mergeEnv(['A=1', 'B=2'], { B: '3', A: null }), { B: '3' })
  assert.equal(replaceImageTag('host:5000/app:1.0@sha256:abc', '2.0'), 'host:5000/app:2.0')
})

test('docker receives argument arrays with safe defaults', async () => {
  const calls = []
  const docker = new DockerClient({ mode: 'cli', runFile: async (file, args) => { calls.push([file, ...args]); return { stdout: 'id\n', stderr: '' } } })
  await docker.runContainer({ name: 'x', image: 'img:1', env: { A: '$(reboot)' }, ports: [{ host: 1, container: 2, hostIp: '127.0.0.1' }], binds: [{ hostPath: '/h', target: '/t', readOnly: true }], command: ['; rm'] })
  const args = calls[0]
  assert.ok(args.includes('A=$(reboot)') && args.includes('127.0.0.1:1:2/tcp') && args.includes('/h:/t:ro'))
  assert.equal(args[args.indexOf('--security-opt') + 1], 'no-new-privileges')
  assert.ok(!args.includes('--privileged'))
  assert.deepEqual(args.slice(-2), ['img:1', '; rm'])
})

test('docker failures become readable errors', async () => {
  const docker = new DockerClient({ mode: 'cli', runFile: async () => { throw Object.assign(new Error('x'), { stderr: 'Error: No such container: a' }) } })
  await docker.remove('a')
  await assert.rejects(docker.logs('a'), { code: 'container_not_found' })
  assert.equal(await docker.available(), false)
  await assert.rejects(docker.listContainers(), { code: 'docker_unavailable' })
})
