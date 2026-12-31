import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { PASSWORD, SETUP_CODE, createTestApp, removeDir, tempDir } from './helpers.js'

test('a full backup restores settings and content, and keeps this device usable', async (t) => {
  const home = await tempDir()
  t.after(() => removeDir(home))
  const file = (...parts) => path.join(home, ...parts)
  const { app } = await createTestApp(t, {}, home)
  await app.auth.setup({ code: SETUP_CODE, password: PASSWORD })
  await app.system.updateSettings({ deviceName: 'Before' })
  await fs.mkdir(file('storage', 'flatnotes'), { recursive: true })
  await fs.mkdir(file('storage', 'ollama'), { recursive: true })
  await fs.writeFile(file('storage', 'flatnotes', 'canción ñ.md'), 'original')
  await fs.writeFile(file('storage', 'ollama', 'model.bin'), 'model')
  await app.services.installService('kiwix')
  await app.services.whenIdle()

  const queued = await app.system.queueBackup({ includeContent: true, stopApps: true })
  await app.jobs.waitForIdle()
  const job = app.jobs.require(queued.id)
  assert.equal(job.status, 'completed', job.error)
  assert.equal(app.docker.simContainers.get('beacon_kiwix_server').state, 'running', 'apps are started again')
  const { name } = job.meta
  if (process.platform !== 'win32') assert.equal((await fs.stat(app.system.backupPath(name))).mode & 0o777, 0o600)

  await app.system.updateSettings({ deviceName: 'After' })
  await fs.writeFile(file('storage', 'flatnotes', 'canción ñ.md'), 'changed')
  const result = await app.system.restoreBackup(name)
  assert.equal(result.includesContent, true)
  await app.shutdown() // A real restore restarts; shutdown must not overwrite restored state.

  assert.equal(await fs.readFile(file('storage', 'flatnotes', 'canción ñ.md'), 'utf8'), 'original')
  assert.equal(await fs.readFile(file('restore-previous', 'storage', 'flatnotes', 'canción ñ.md'), 'utf8'), 'changed')
  assert.equal(await fs.readFile(file('storage', 'ollama', 'model.bin'), 'utf8'), 'model')

  const { app: restarted } = await createTestApp(t, {}, home)
  assert.equal(restarted.system.getSettings().deviceName, 'Before')
  assert.ok((await restarted.auth.login({ password: PASSWORD })).token, 'the password is not part of the backup')
  await restarted.services.whenIdle()
  assert.equal((await restarted.services.getService('kiwix')).status, 'running', 'missing containers are recreated')
  await assert.rejects(fs.access(file('data', 'restore-pending.json')))
})

/** Minimal tar writer, to craft archives a normal tar would refuse to create. */
function tar(entries) {
  const blocks = []
  for (const { name, type = '0', link = '', body = '' } of entries) {
    const header = Buffer.alloc(512)
    header.write(name, 0)
    header.write('0000644\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.write('        ', 148)
    header.write(type, 156)
    header.write(link, 157)
    header.write('ustar\x0000', 257)
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148)
    const content = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512)
    content.write(body)
    blocks.push(header, content)
  }
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

test('unsafe or foreign archives are refused before anything changes', async (t) => {
  const { app, home } = await createTestApp(t)
  await app.system.updateSettings({ deviceName: 'Untouched' })
  const state = { name: 'data/state.json', body: '{}' }
  const archives = [
    [state, { name: '../escape.txt', body: 'x' }],
    [state, { name: '/etc/cron.d/x', body: 'x' }],
    [state, { name: 'data/link', type: '2', link: '/etc' }],
    [state, { name: 'data/hard', type: '1', link: 'data/state.json' }],
    [state, { name: '.env', body: 'x' }],
    [{ name: 'data/other.json', body: '{}' }],
  ]
  await fs.mkdir(path.join(home, 'backups'), { recursive: true })
  for (const [index, entries] of archives.entries()) {
    const name = `beacon-upload-20260101-00000${index}.tar.gz`
    await fs.writeFile(path.join(home, 'backups', name), tar(entries))
    await assert.rejects(app.system.restoreBackup(name), { code: 'invalid_backup' }, JSON.stringify(entries))
  }
  await assert.rejects(app.system.saveUploadedBackup(Buffer.from('not gzip')), { code: 'invalid_backup' })
  await assert.rejects(app.system.restoreBackup('../../etc/passwd'), { code: 'invalid_backup_name' })
  assert.equal(app.system.getSettings().deviceName, 'Untouched')
  await app.system.updateSettings({ deviceName: 'Still works' })
})

test('settings are validated as a whole', async (t) => {
  const { app } = await createTestApp(t)
  await assert.rejects(async () => app.system.updateSettings({ theme: 'light', aiRemoteUrl: 'ftp://x' }), { status: 400 })
  await assert.rejects(async () => app.system.updateSettings({ autoUpdate: { windowStart: '99:00' } }), { status: 400 })
  assert.equal(app.system.getSettings().theme, 'dark')
})

test('profiles follow architecture and memory', async (t) => {
  const { app } = await createTestApp(t)
  const gb = 1024 ** 3
  assert.equal(app.system.detectProfile(1 * gb), 'pi3')
  assert.equal(app.system.detectProfile(4 * gb), 'pi4')
  app.system.hostArchOverride = 'amd64'
  assert.equal(app.system.detectProfile(1 * gb), 'generic')
})

test('core updates are checked, requested and never downgraded', async (t) => {
  let version = '99.0.0'
  const { app, home } = await createTestApp(t, {
    env: { BEACON_UPDATE_MANIFEST_URL: 'https://updates.example.org/beacon.json' },
    fetchImpl: async () => new Response(JSON.stringify({ version, notes: '<b>New</b>' })),
  })
  assert.equal((await app.system.checkCoreUpdate()).updateAvailable, true)
  version = '0.0.1'
  assert.equal((await app.system.checkCoreUpdate()).updateAvailable, false)
  version = 'latest'
  await assert.rejects(app.system.checkCoreUpdate(), { code: 'update_check_failed' })
  await app.system.requestCoreUpdate()
  assert.equal(JSON.parse(await fs.readFile(path.join(home, 'update.requested'), 'utf8')).source, 'admin-ui')
})

test('automatic updates report apps that failed', async (t) => {
  const { app } = await createTestApp(t, {
    registry: { getAvailableUpdates: async (image) => ({ image, latest: '99.0.0', candidates: [] }) },
  })
  await app.services.installService('kiwix')
  await app.services.whenIdle()
  await app.system.updateSettings({ autoUpdate: { enabled: true, includeApps: true } })
  app.docker.pull = async () => { throw new Error('no space left on device') }
  const result = await app.system.runAppUpdateCheck({ apply: true, ignoreWindow: true })
  assert.deepEqual(result.updated, [])
  assert.deepEqual(result.failed.map((entry) => entry.id), ['kiwix'])
  assert.equal((await app.services.getService('kiwix')).status, 'running')
})

test('first-time setup installs the selection once', async (t) => {
  const { app } = await createTestApp(t)
  const result = await app.system.completeSetup({ profile: 'pi4', deviceName: 'School', apps: ['kiwix', 'nope'], resources: [] })
  assert.deepEqual(result.queued.apps, ['kiwix'])
  assert.equal(result.warnings.length, 1)
  await assert.rejects(app.system.completeSetup({}), { code: 'setup_already_completed' })
})

test('the wizard downloads every file of the recommended packs', async (t) => {
  const { app } = await createTestApp(t)
  const { profiles, resources } = await app.system.setupOptions()
  const packs = profiles.find((profile) => profile.id === 'pi3').resources
  assert.ok(packs.length)
  const result = await app.system.completeSetup({ profile: 'pi3', apps: [], resources: packs })
  const files = packs.flatMap((id) => resources.find((pack) => pack.id === id).resourceIds)
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(result.queued.downloads.map((entry) => entry.resourceId).sort(), files.sort())
})

test('the offline maintenance command backs up and restores with the same rules', async () => {
  const { maintenance } = await import('../src/maintenance.js')
  const home = await tempDir()
  const overrides = { env: { BEACON_HOME: home, BEACON_DOCKER_MODE: 'simulation', BEACON_DISABLE_SCHEDULER: '1' } }
  const name = (await maintenance(['backup'], overrides)).replace('Backup created: ', '')
  const stateFile = path.join(home, 'data', 'state.json')
  const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'))
  await fs.writeFile(stateFile, JSON.stringify({ ...saved, setup: { ...saved.setup, deviceName: 'Changed later' } }))
  assert.match(await maintenance(['restore', name], overrides), /^Restored beacon-backup-/)
  assert.notEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')).setup.deviceName, 'Changed later')
  await assert.rejects(maintenance(['restore', '../state.json'], overrides))
  await assert.rejects(maintenance(['remove']), /Usage/)
  await removeDir(home)
})
