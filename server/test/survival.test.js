import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DockerClient } from '../src/docker.js'
import { validateCatalog } from '../src/catalog.js'
import { RadioService } from '../src/radio.js'
import { HouseholdService } from '../src/household.js'
import { bleachDrops, num, solarPlan, toCsv } from '../public/js/tools.js'
import { createTestApp, startTestServer } from './helpers.js'

const publicDir = new URL('../public/', import.meta.url)

test('radio apps get USB access without extra privileges', async () => {
  const calls = []
  const docker = new DockerClient({ mode: 'cli', runFile: async (file, args) => { calls.push(args); return { stdout: 'id\n', stderr: '' } } })
  await docker.runContainer({ name: 'x', image: 'img:1', usb: true, tmpfs: ['/tmp:mode=1777'] })
  await docker.runContainer({ name: 'y', image: 'img:1' })
  assert.equal(calls[0][calls[0].indexOf('--device-cgroup-rule') + 1], 'c 189:* rmw')
  assert.equal(calls[0][calls[0].indexOf('--tmpfs') + 1], '/tmp:mode=1777')
  assert.ok(!calls[0].includes('--privileged'))
  assert.ok(!calls[1].join(' ').includes('usb'))
})

test('one receiver serves one app at a time', async (t) => {
  const { app } = await createTestApp(t)
  const state = async (id) => (await app.services.getService(id)).status
  for (const id of ['openwebrx', 'kiwix', 'aircraft-map']) await app.services.installService(id)
  await app.services.whenIdle()
  assert.deepEqual([await state('openwebrx'), await state('aircraft-map'), await state('kiwix')], ['stopped', 'running', 'running'])
  await app.services.controlService('openwebrx', 'start')
  assert.deepEqual([await state('openwebrx'), await state('aircraft-map')], ['running', 'stopped'])
  await app.services.reconcile()
  assert.deepEqual([await state('openwebrx'), await state('aircraft-map')], ['running', 'stopped'])
  await assert.rejects(app.services.createCustomApp({ friendlyName: 'X', image: 'a/b:1', ports: [{ host: 8650, container: 80 }], volumes: [{ source: 'a', target: '/dev/bus/usb' }] }), { status: 400 })
})

test('the receiver password is random, kept on updates and new after a purge', async (t) => {
  const { app } = await createTestApp(t)
  const install = async () => {
    await app.services.installService('openwebrx')
    await app.services.whenIdle()
    return app.docker.simContainers.get('beacon_openwebrx').env.OPENWEBRX_ADMIN_PASSWORD
  }
  const first = await install()
  assert.ok(first.length >= 16)
  assert.equal((await app.radio.status()).admin.password, first)
  await app.services.uninstallService('openwebrx')
  await app.services.whenIdle()
  assert.equal(await install(), first)
  await app.services.uninstallService('openwebrx', { purge: true })
  await app.services.whenIdle()
  assert.notEqual(await install(), first)
})

test('the receiver starts with useful bands and keeps the settings people change', async (t) => {
  const { app } = await createTestApp(t)
  const file = path.join(app.config.storageDir, 'openwebrx/var/settings.json')
  await app.services.installService('openwebrx')
  await app.services.whenIdle()
  const settings = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(settings.bot_ban_enabled, false)
  for (const [id, band] of Object.entries(settings.sdrs.rtlsdr.profiles)) {
    assert.ok(Math.abs(band.start_freq - band.center_freq) < band.samp_rate / 2, `${id} starts outside its band`)
  }
  await fs.writeFile(file, '{"receiver_name":"Mine"}')
  await app.services.controlService('openwebrx', 'restart')
  assert.equal(await fs.readFile(file, 'utf8'), '{"receiver_name":"Mine"}')
  await fs.writeFile(file, '{}\n')
  await app.services.controlService('openwebrx', 'start')
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).receiver_name, 'Beacon radio')
  const service = app.catalog.services.find((entry) => entry.id === 'openwebrx')
  const bad = { services: { services: [{ ...service, defaultFiles: [{ path: 'openwebrx/var/../../x', json: {} }] }] } }
  assert.ok(validateCatalog(bad).some((problem) => problem.includes('defaultFiles')))
})

test('receivers are found, and a TV driver is reported', async (t) => {
  const { app } = await createTestApp(t)
  // Windows cannot create folders with a colon, so the kernel's tree is an object here.
  const tree = {
    '/usb/1-1/idVendor': '046d\n', '/usb/1-1/idProduct': 'c52b\n', '/usb/1-1/product': 'Mouse\n',
    '/usb/1-1.4/idVendor': '0bda\n', '/usb/1-1.4/idProduct': '2838\n', '/usb/1-1.4/product': 'RTL2838UHIDIR\n', '/usb/1-1.4/serial': '00000001\n',
  }
  const read = async (file) => {
    if (!(file in tree)) throw new Error('ENOENT')
    return tree[file]
  }
  const files = { readdir: async () => ['1-1', '1-1.4', '1-1.4:1.0', '1-1.4:1.1'], readFile: read, readlink: read }
  const radio = new RadioService({ store: app.libraryStore, catalog: app.catalog, services: app.services, docker: { simulated: false }, usbDir: '/usb', files })
  assert.deepEqual(await radio.receivers(), [{ id: '0bda:2838', name: 'RTL2838UHIDIR', serial: '00000001', blocked: false }])
  tree['/usb/1-1.4:1.0/driver'] = '../../../../bus/usb/drivers/dvb_usb_rtl28xxu'
  assert.equal((await radio.receivers())[0].blocked, true)
  files.readdir = async () => { throw new Error('ENOENT') }
  assert.deepEqual(await radio.receivers(), [])
})

test('radio position and log validate their input', async (t) => {
  const { app } = await createTestApp(t)
  for (const bad of [{}, { lat: '', lon: 1 }, { lat: 91, lon: 0 }, { lat: 0, lon: 181 }, { lat: 1, lon: 1, altitude: 'high' }]) await assert.rejects(app.radio.setLocation(bad), { code: 'invalid_location' })
  await app.radio.setLocation({ lat: '18.5', lon: '-69.9', altitude: 20 })
  await app.services.installService('aircraft-map')
  await app.services.whenIdle()
  const { env } = app.docker.simContainers.get('beacon_aircraft_map')
  assert.deepEqual([env.READSB_LAT, env.READSB_LON, env.READSB_ALT], ['18.5', '-69.9', '20m'])
  for (const bad of [{ mhz: 0, mode: 'FM', text: 'x' }, { mhz: 100, mode: 'XX', text: 'x' }, { mhz: 100, mode: 'FM', text: ' ' }]) assert.throws(() => app.radio.addLog(bad), { status: 400 })
  const entry = app.radio.addLog({ mhz: '156.8', mode: 'FM', text: 'Coast guard' })
  assert.equal(app.radio.log().entries[0].mhz, 156.8)
  app.radio.removeLog(entry.id)
  assert.throws(() => app.radio.removeLog(entry.id), { status: 404 })
})

test('supplies count the days they last and skip expired items', async (t) => {
  const { app } = await createTestApp(t)
  const household = new HouseholdService({ store: app.libraryStore, catalog: app.catalog, now: () => new Date(2027, 0, 10, 23, 30) })
  household.update({ people: 2 })
  const add = (extra) => household.addItem({ name: 'Item', category: 'water', quantity: 4, unit: 'bottles', perUnit: 10, ...extra })
  add({ expires: '2027-01-10' })
  add({ expires: '2027-01-09' })
  const food = add({ category: 'food', perUnit: 2000 })
  assert.deepEqual(household.get().supply, { waterLiters: 40, foodKcal: 8000, waterDays: 5, foodDays: 2 })
  assert.deepEqual(household.get().items.map((item) => item.expires), ['2027-01-09', '2027-01-10', null])
  household.updateItem(food.id, { ...food, quantity: 8 })
  assert.equal(household.get().supply.foodDays, 4)
  household.removeItem(food.id)
  for (const bad of [{ name: '' }, { category: 'x' }, { quantity: -1 }, { quantity: '' }, { expires: '2027-02-30' }, { expires: 'soon' }]) assert.throws(() => add(bad), { status: 400 }, JSON.stringify(bad))
  for (const bad of [{ people: 0 }, { people: 1.5 }, { plan: { notes: 'x'.repeat(2001) } }]) assert.throws(() => household.update(bad), { status: 400 })
  const saved = household.update({ plan: { meetNear: ' The big tree ', other: 'ignored' }, checked: ['whistle', 'made-up'] })
  assert.equal(saved.plan.meetNear, 'The big tree')
  assert.equal(saved.plan.other, undefined)
  assert.deepEqual(saved.checked, ['whistle'])
  assert.equal(saved.people, 2)
})

test('calculators follow their published figures', () => {
  assert.equal(bleachDrops({ liters: 3.785, percent: 6, cloudy: false }), 8)
  assert.equal(bleachDrops({ liters: 3.785, percent: 8.25, cloudy: false }), 6)
  assert.equal(bleachDrops({ liters: 3.785, percent: 8.25, cloudy: true }), 12)
  assert.deepEqual(solarPlan({ watts: 10, days: 2, sunHours: 4 }), { dailyWh: 240, batteryWh: 600, batteryAh: 46.875, panelWatts: 240 / 2.8 })
  assert.deepEqual([num('1,5'), num(' -2.25 '), num('.5')], [1.5, -2.25, 0.5])
  assert.ok([num(''), num('1.2.3'), num('abc')].every(Number.isNaN))
  assert.equal(toCsv([['a,b', '=1+1', '-1', 'say "hi"']]), `"a,b",'=1+1,-1,"say ""hi"""`)
})

test('guides are complete: pictures exist and internal links lead somewhere', async (t) => {
  const { app } = await createTestApp(t)
  const { survival, hardware, services } = app.catalog
  const appJs = await fs.readFile(new URL('js/app.js', publicDir), 'utf8')
  for (const guide of [...survival.guides, ...hardware.guides]) {
    if (guide.image) await fs.access(new URL(`guides/${guide.image}`, publicDir))
    for (const { href } of guide.links) {
      const [, page, rest] = /^#\/([a-z]+)(?:\/([a-z-]+))?/.exec(href)
      assert.ok(appJs.includes(`path: '/${page}'`) || page === 'app', href)
      if (page === 'app') assert.ok(services.some((service) => service.id === rest), href)
      if (page === 'docs') await fs.access(new URL(`../../docs/${rest}.md`, publicDir))
    }
  }
  const broken = { services: { services: [] }, survival: { groups: { aid: 'x' }, guides: [{ id: 'a', group: 'aid', name: 'A', summary: 'A', steps: ['A'] }] }, radio: { regions: {}, transmit: {}, groups: [{ id: 'g', name: 'G', channels: [{ id: 'c', mhz: -1 }] }] } }
  const problems = validateCatalog(broken).join('\n')
  assert.match(problems, /first aid needs a source/)
  assert.match(problems, /invalid frequency/)
})

test('the new endpoints need a session and search finds guides', async (t) => {
  const { request } = await startTestServer(t)
  for (const url of ['/api/survival', '/api/survival/household', '/api/radio', '/api/radio/frequencies', '/api/radio/log', '/api/hardware']) {
    assert.equal((await request(url, { auth: false })).status, 401, url)
    assert.equal((await request(url)).status, 200, url)
  }
  const created = await request('/api/survival/items', { method: 'POST', body: { name: 'Rice', category: 'food', quantity: 2, perUnit: 3500 } })
  assert.equal(created.status, 201)
  assert.equal((await request(`/api/survival/items/${created.json.id}`, { method: 'DELETE' })).status, 200)
  const { guides } = (await request('/api/search?q=bleach%20liter')).json
  assert.ok(guides.some((guide) => guide.href === '#/survival?guide=water'))
})
