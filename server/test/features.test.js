import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { parseListing } from '../src/content.js'
import { parseSearchResults } from '../src/librarysearch.js'
import { drugNames, labelRecords, sentencesAbout, summarizeLabel, unzipSingle } from '../src/health.js'
import { scoreResults } from '../src/benchmark.js'
import { buildOpenApi } from '../src/openapi.js'
import { createRouter } from '../src/routes.js'
import { createTestApp, startTestServer } from './helpers.js'

function zimFile(size = 5000) {
  const buffer = Buffer.alloc(size, 7)
  buffer.writeUInt32LE(0x044d495a, 0)
  buffer.writeBigUInt64LE(80n, 72)
  return buffer
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

async function putZim(home, name) {
  const dir = path.join(home, 'storage', 'zim')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, name), zimFile())
}

// ── Library ──────────────────────────────────────────────────────────────────

test('a newer edition replaces the old archive only after it is verified', async (t) => {
  const { createHash } = await import('node:crypto')
  const fresh = zimFile(6000)
  let digest = '0'.repeat(64)
  const fetchImpl = async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/')) return new Response('<a href="demo_en_all_2025-01.zim">a</a><a href="demo_en_all_2026-05.zim">b</a>')
    if (url.pathname.endsWith('.sha256')) return new Response(`${digest}  demo_en_all_2026-05.zim`)
    return new Response(fresh, { headers: { 'content-length': String(fresh.length) } })
  }
  const { app, home } = await createTestApp(t, { fetchImpl })
  app.zim.retryDelayMs = 1
  await putZim(home, 'demo_en_all_2025-01.zim')
  app.libraryStore.data.zims['demo_en_all_2025-01.zim'] = { title: 'Demo', url: 'https://download.kiwix.org/zim/other/demo_en_all_2025-01.zim' }
  const { items } = await app.content.checkUpdates()
  assert.equal(items[0].newFilename, 'demo_en_all_2026-05.zim')

  await app.content.applyUpdate(items[0].filename)
  await app.jobs.waitForIdle()
  const files = async () => (await app.zim.list()).items.map((item) => item.filename)
  assert.deepEqual(await files(), ['demo_en_all_2025-01.zim'], 'a tampered download must not remove the old edition')

  digest = createHash('sha256').update(fresh).digest('hex')
  await app.content.applyAll()
  await app.jobs.waitForIdle()
  assert.deepEqual(await files(), ['demo_en_all_2026-05.zim'])
  assert.equal(app.content.updates().items.length, 0)
})

test('archives upload in ordered parts and must be ZIM files', async (t) => {
  const { app, token, request } = await startTestServer(t)
  const send = (name, offset, total, body) => fetch(`${app.url}/api/zim/uploads/${name}?offset=${offset}&total=${total}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body,
  })
  const file = zimFile(3000)
  assert.equal((await (await send('mine.zim', 0, 3000, file.subarray(0, 1000))).json()).complete, false)
  assert.equal((await send('mine.zim', 2000, 3000, file.subarray(2000))).status, 409)
  assert.equal((await (await send('mine.zim', 1000, 3000, file.subarray(1000))).json()).complete, true)
  assert.equal((await request('/api/zim')).json.items[0].filename, 'mine.zim')
  assert.equal((await send('fake.zim', 0, 200, Buffer.alloc(200, 1))).status, 400)
  assert.equal((await send('..%2Fevil.zim', 0, 200, Buffer.alloc(200, 1))).status, 404)
  assert.equal((await send('big.zim', 0, 100, Buffer.alloc(200, 1))).status, 413)
  const left = await fs.readdir(path.join(app.config.storageDir, 'zim'))
  assert.ok(!left.includes('fake.zim.upload'))
})

test('directory listings only yield their own children', () => {
  const html = '<a href="../">up</a><a href="books/">b</a><a href="a_en.zim">a</a><a href="https://evil.example/x.zim">x</a><a href="/other/y.zim">y</a><a href="readme.txt">r</a>'
  assert.deepEqual(parseListing(html, 'http://nas.local/zim/'), { folders: ['books'], files: [{ filename: 'a_en.zim', url: 'http://nas.local/zim/a_en.zim' }] })
})

test('custom sources download without leaving their server', async (t) => {
  let redirect = false
  const fetchImpl = async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('.sha256')) return new Response('', { status: 404 })
    if (redirect) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/a.zim' } })
    return new Response(zimFile())
  }
  const { app } = await createTestApp(t, { fetchImpl })
  app.zim.retryDelayMs = 1
  const source = app.content.addSource({ name: 'NAS', url: 'http://192.168.1.5/zim' })
  assert.throws(() => app.content.addSource({ name: 'Bad', url: 'file:///etc/' }))
  await app.content.download(source.id, { filename: 'a.zim' })
  await app.jobs.waitForIdle()
  assert.equal((await app.zim.list()).items.length, 1)
  redirect = true
  await app.content.download(source.id, { filename: 'b.zim' })
  await app.jobs.waitForIdle()
  assert.equal((await app.zim.list()).items.length, 1)
  await assert.rejects(app.content.browse(source.id, '../..'), { code: 'invalid_folder' })
})

const FEED = `<rss><channel><title>Search</title>
<item><title>Water &amp; purification</title><link>/content/demo/A/Water</link><description>Boil <b>water</b> for one minute.</description><book><title>Demo book</title></book></item>
<item><title>Bad</title><link>//evil.example/x</link><description></description></item></channel></rss>`

test('library search reads Kiwix results and feeds the assistant', async (t) => {
  assert.deepEqual(parseSearchResults(FEED), [{ title: 'Water & purification', path: '/content/demo/A/Water', excerpt: 'Boil water for one minute.', book: 'Demo book' }])
  const asked = []
  const fetchImpl = async (input) => {
    const url = new URL(input)
    asked.push(url)
    if (url.pathname === '/search') return new Response(FEED)
    if (url.pathname.startsWith('/content/')) return new Response(`<html><head><style>x</style></head><body><p>To make water safe to drink, boil the water for one full minute and let it cool.</p></body></html>`)
    throw new Error('offline')
  }
  const { app, home } = await createTestApp(t, { fetchImpl })
  await putZim(home, 'demo.zim')
  assert.equal((await app.librarySearch.search('water')).reason, 'not_installed')
  app.services.runtime('kiwix').installed = true
  assert.equal((await app.librarySearch.search('water')).results.length, 1)
  assert.ok(asked.some((url) => url.searchParams.get('books.id')))
  const passages = await app.librarySearch.passages('How do I make water safe?')
  assert.match(passages[0].chunk, /one full minute/)
  const answer = await app.chat.answer({ content: 'How do I make water safe?' })
  assert.equal(answer.sources.find((source) => source.type === 'article').path, '/content/demo/A/Water')
})

// ── Maps ─────────────────────────────────────────────────────────────────────

test('your own map areas are estimated, prepared and removed', async (t) => {
  const calls = []
  const exec = async (_file, args, { onLine } = {}) => {
    calls.push(args)
    if (args.includes('--dry-run')) onLine?.('Region tiles 100, result tile entries 90, archive size of 12 MB')
    else await fs.writeFile(args[2], Buffer.alloc(3000, 1))
    return { stdout: '', stderr: '' }
  }
  const { app } = await createTestApp(t)
  app.maps.exec = exec
  app.maps.fetchLatestBuild = async () => ({ key: '20260101.pmtiles', url: 'https://build.protomaps.com/20260101.pmtiles' })
  const area = { bbox: [-70, 18, -69, 19], maxzoom: 10 }
  assert.equal((await app.maps.estimateArea(area)).sizeBytes, 12_000_000)
  await assert.rejects(app.maps.estimateArea({ bbox: [1, 2, 0, 3] }), { code: 'invalid_area' })
  await assert.rejects(app.maps.createArea({ name: 'x y', bbox: ['--help', 1, 2, 3] }), { code: 'invalid_area' })
  const { area: made } = await app.maps.createArea({ name: 'Home valley', ...area })
  await app.jobs.waitForIdle()
  assert.ok(app.maps.isKnownFile(`${made.id}.pmtiles`))
  assert.ok((await app.maps.status()).regions.find((region) => region.id === made.id).installed)
  await app.maps.removeMap(made.id)
  assert.ok(!app.maps.isKnownFile(`${made.id}.pmtiles`))
})

test('a remote map must be a PMTiles file on a public server', async (t) => {
  const good = Buffer.alloc(400)
  good.write('PMTiles')
  good[7] = 3
  good[101] = 9
  ;[-10, 5, 12, 20].forEach((value, index) => good.writeInt32LE(value * 1e7, 102 + index * 4))
  let body = good
  const { app } = await createTestApp(t, { fetchImpl: async () => new Response(body) })
  await assert.rejects(app.maps.addRemoteMap({ name: 'Local', url: 'https://127.0.0.1/a.pmtiles' }))
  app.maps.assertUrl = async (url) => new URL(url)
  const { area } = await app.maps.addRemoteMap({ name: 'City', url: 'https://maps.example.org/city.pmtiles' })
  await app.jobs.waitForIdle()
  assert.deepEqual(app.maps.region(area.id).bbox, [-10, 5, 12, 20])
  body = Buffer.alloc(400, 5)
  const { area: bad } = await app.maps.addRemoteMap({ name: 'Broken', url: 'https://maps.example.org/bad.pmtiles' })
  await app.jobs.waitForIdle()
  assert.ok(!(await app.maps.status()).regions.find((region) => region.id === bad.id).installed)
})

test('marker layers, export and import round trip', async (t) => {
  const { app } = await createTestApp(t)
  const layer = app.maps.createLayer({ name: 'Water' })
  const marker = await app.maps.createMarker({ name: 'Well', lat: 1.5, lon: 2.5 })
  assert.equal(app.maps.moveMarkers({ ids: [marker.id], layerId: layer.id }).moved, 1)
  const file = app.maps.exportMarkers()
  app.maps.deleteLayer(layer.id, { deleteMarkers: true })
  assert.equal(app.maps.data().markers.length, 0)
  assert.equal(app.maps.importMarkers(file).imported, 1)
  assert.equal(app.maps.data().layers[0].name, 'Water')
  file.features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [500, 0] }, properties: {} })
  assert.throws(() => app.maps.importMarkers(file))
  assert.equal(app.maps.data().markers.length, 1, 'a bad file must change nothing')
})

// ── Assistant ────────────────────────────────────────────────────────────────

test('OpenAI-compatible servers stream answers with the stored key', async (t) => {
  const seen = []
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input)
    if (url.hostname !== '192.168.1.9') throw new Error('offline')
    seen.push({ path: url.pathname, auth: new Headers(options.headers).get('authorization'), body: options.body ? JSON.parse(options.body) : null })
    if (url.pathname === '/v1/models') return json({ data: [{ id: 'my-model' }] })
    return new Response('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n')
  }
  const { app, request } = await startTestServer(t, { fetchImpl })
  await request('/api/settings', { method: 'PATCH', body: { aiRemoteUrl: 'http://192.168.1.9/v1', aiRemoteType: 'openai', aiRemoteKey: 'sk-test', aiModel: 'my-model', ai: { style: 'brief', instructions: 'Use metric units.' } } })
  const settings = await request('/api/settings')
  assert.ok(!settings.text.includes('sk-test'), 'the key is never sent back')
  assert.equal((await app.ollama.listModels()).models[0].name, 'my-model')
  const answer = await app.chat.answer({ content: 'Hi', images: [`/9j/${'A'.repeat(20)}`] })
  assert.equal(answer.content, 'Hello')
  const chat = seen.find((call) => call.path === '/v1/chat/completions')
  assert.equal(chat.auth, 'Bearer sk-test')
  assert.match(chat.body.messages[0].content, /Use metric units/)
  assert.match(chat.body.messages.at(-1).content[1].image_url.url, /^data:image\/jpeg;base64,/)
  await assert.rejects(app.chat.answer({ content: 'Hi', images: ['not an image'] }), { code: 'invalid_images' })
  await assert.rejects(app.ollama.deleteModel('my-model'), { code: 'remote_managed' })
})

test('very small models get short instructions and a warning', async (t) => {
  let sent = null
  const fetchImpl = async (input, options = {}) => {
    if (String(input).endsWith('/api/chat')) {
      sent = JSON.parse(options.body)
      return new Response('{"message":{"content":"Boil it."}}\n{"done":true}\n')
    }
    return json({ version: '1' })
  }
  const { app } = await createTestApp(t, { fetchImpl })
  const answer = await app.chat.answer({ content: 'How do I make water safe?', model: 'gemma3:270m' })
  assert.equal(answer.content, 'Boil it.')
  assert.equal(answer.tiny, true)
  assert.ok(sent.messages[0].content.length < 300)
  assert.equal((await app.chat.answer({ content: 'Hello', model: 'llama3.2:1b' })).tiny, undefined)
  assert.match(sent.messages[0].content, /Never invent citations/)
})

test('models on a remote Ollama are only deleted after confirmation', async (t) => {
  const { app } = await createTestApp(t, { fetchImpl: async () => json({}) })
  app.stateStore.data.settings.aiRemoteUrl = 'http://192.168.1.9:11434'
  await assert.rejects(app.ollama.deleteModel('llama3.2:1b'), { code: 'remote_model' })
  assert.equal((await app.ollama.deleteModel('llama3.2:1b', { remote: true })).deleted, true)
})

test('paused documents and other collections stay out of answers', async (t) => {
  const { app } = await createTestApp(t)
  const add = async (filename, text, collection) => (await app.rag.addDocument({ filename, buffer: Buffer.from(text), collection })).document.id
  const garden = await add('garden.txt', 'Tomatoes need full sun and regular watering.', 'Garden')
  await add('radio.txt', 'Tomatoes are not useful for a radio antenna.', 'Radio')
  await app.jobs.waitForIdle()
  assert.equal((await app.rag.search('tomatoes')).results.length, 2)
  assert.equal((await app.rag.search('tomatoes', { collection: 'Garden' })).results[0].docId, garden)
  app.rag.updateDocument(garden, { active: false })
  assert.equal((await app.rag.search('tomatoes', { collection: 'Garden' })).results.length, 0)
  assert.match((await app.rag.documentText(garden)).text, /full sun/)
})

// ── Health reference ─────────────────────────────────────────────────────────

const label = (name, extra = {}, facts = {}) => ({
  indications_and_usage: ['Temporarily relieves headache and reduces fever.'],
  ...extra,
  openfda: { generic_name: [name.toUpperCase()], brand_name: [`Brand ${name}`], substance_name: [name.toUpperCase()], product_type: ['HUMAN OTC DRUG'], ...facts },
})
const dataset = (labels) => Buffer.from(JSON.stringify({ meta: { note: 'x' }, results: labels }, null, 2))
function zip(content) {
  const body = zlib.deflateRawSync(content)
  const head = Buffer.alloc(30)
  head.writeUInt32LE(0x04034b50, 0)
  head.writeUInt16LE(8, 8)
  head.writeUInt16LE(1, 26)
  return Buffer.concat([head, Buffer.from('a'), body, Buffer.from('PK central directory')])
}

test('dataset records survive any chunk boundary', async () => {
  const archive = zip(dataset([label('alpha', { note: ['odd "text" }, \n { inside'] }), label('beta')]))
  for (const size of [1, 7, 64, 100_000]) {
    async function* source() {
      for (let at = 0; at < archive.length; at += size) yield archive.subarray(at, at + size)
    }
    const names = []
    for await (const record of labelRecords(unzipSingle(source()))) names.push(record.openfda.generic_name[0])
    assert.deepEqual(names, ['ALPHA', 'BETA'], `chunk size ${size}`)
  }
})

test('labels are filtered and names are matched as whole words', () => {
  assert.equal(summarizeLabel(label('cat', {}, { product_type: ['VETERINARY'] })), null)
  assert.equal(summarizeLabel(label('arnica', { purpose: ['Homeopathic remedy'] })), null)
  assert.deepEqual(drugNames({ name: 'warfarin sodium', ingredients: ['warfarin sodium'] }), ['warfarin'])
  assert.deepEqual(sentencesAbout('Avoid warfarin. Prewarfarinized. Drink water.', ['warfarin']), ['Avoid warfarin.'])
})

test('the medicine reference builds, searches and compares labels', async (t) => {
  const archive = zip(dataset([
    label('ibuprofen', { warnings: ['Ask a doctor if you take warfarin. Do not drive.'] }),
    label('ibuprofen', {}, { brand_name: ['Second'] }),
    label('warfarin', { indications_and_usage: ['Prevents pulmonary embolism.'] }),
    label('acetaminophen'),
  ]))
  const fetchImpl = async (input) => String(input).endsWith('download.json')
    ? json({ results: { drug: { label: { export_date: '2026-01-01', partitions: [{ file: 'https://download.open.fda.gov/drug/label/a.json.zip', size_mb: '1' }, { file: 'https://evil.example/b.zip', size_mb: '1' }] } } } })
    : new Response(archive)
  const { app } = await createTestApp(t, { fetchImpl })
  await assert.rejects(app.health.search({ q: 'x' }), { code: 'health_not_installed' })
  app.health.install()
  await app.jobs.waitForIdle()
  assert.equal(app.health.status().drugs, 3)
  assert.equal((await app.health.search({ q: 'second' })).drugs[0].name, 'ibuprofen')
  assert.equal((await app.health.search({ condition: 'headache' })).total, 2)
  assert.match((await app.health.drug('ibuprofen')).sections.warnings, /warfarin/)
  const { pairs } = await app.health.interactions(['ibuprofen', 'warfarin', 'acetaminophen'])
  assert.equal(pairs.length, 3)
  assert.deepEqual(pairs[0].mentions, [{ label: 'ibuprofen', text: 'Ask a doctor if you take warfarin.' }])
  const { groups } = await app.health.conditions()
  assert.equal(groups.flatMap((group) => group.conditions).find((entry) => entry.id === 'blood-clots').medicines, 1)
  await app.health.remove()
  assert.equal(app.health.status().installed, false)
})

// ── System ───────────────────────────────────────────────────────────────────

test('benchmark modes, score and cancellation', async (t) => {
  assert.equal(scoreResults({ cpuSingle: 200, diskWrite: 30 }), 100)
  assert.equal(scoreResults({}), null)
  const { app, request } = await startTestServer(t, { benchmark: { cpuMs: 30, fileMB: 1 } })
  assert.equal((await request('/api/benchmark', { method: 'POST', body: { mode: 'nope' } })).status, 400)
  assert.equal((await request('/api/benchmark', { method: 'POST', body: { mode: 'full' } })).status, 202)
  while (app.benchmark.running) await new Promise((resolve) => setTimeout(resolve, 20))
  const { json: result } = await request('/api/benchmark')
  assert.ok(result.last.score > 0 && result.last.cpu.allCoresMBs > 0 && result.last.ai.error)
  await request('/api/benchmark', { method: 'POST', body: {} })
  await request('/api/benchmark/cancel', { method: 'POST' })
  while (app.benchmark.running) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.match(app.benchmark.last().error, /cancelled/)
  await request('/api/benchmark', { method: 'DELETE' })
  assert.equal(app.benchmark.last().last, null)
})

test('the debug report hides addresses and secrets', async (t) => {
  const { app, request } = await startTestServer(t)
  app.logger.warn('Failed at http://192.168.1.44:9999/x?token=abc from 10.0.0.7', { password: 'hunter2hunter2', mail: 'me@example.org' })
  const { text } = await request('/api/system/debug')
  for (const secret of ['192.168.1.44', '10.0.0.7', 'token=abc', 'hunter2hunter2', 'me@example.org']) assert.ok(!text.includes(secret), secret)
})

test('Beacon updates itself only inside the window and never across major versions', async (t) => {
  let version = '99.0.0'
  const { app } = await createTestApp(t, { config: { updateManifestUrl: 'https://example.org/release.json', version: '1.0.0' }, fetchImpl: async (url) => {
    if (String(url).includes('release.json')) return json({ version })
    throw new Error('offline')
  } })
  const auto = app.stateStore.data.settings.autoUpdate
  Object.assign(auto, { enabled: true, includeApps: false, includeCore: true, windowStart: '00:00', windowEnd: '23:59', lastCheckAt: new Date().toISOString() })
  await app.system.schedulerTick()
  assert.equal((await app.system.coreUpdateStatus()).pendingRequest, null)
  version = '1.1.0'
  auto.coreRunOn = null
  await app.system.schedulerTick()
  assert.equal((await app.system.coreUpdateStatus()).pendingRequest.targetVersion, '1.1.0')
})

test('the API description covers every route', async (t) => {
  const { app } = await createTestApp(t)
  const router = createRouter(app)
  const spec = buildOpenApi(router, { version: '1.0.0' })
  assert.equal(Object.values(spec.paths).flatMap(Object.keys).length, router.routes.length)
  assert.deepEqual(spec.paths['/api/health'].get.security, [])
  const ids = Object.values(spec.paths).flatMap(Object.values).map((operation) => operation.operationId)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(!Object.values(spec.paths).flatMap(Object.values).some((operation) => operation.tags[0] === 'Other'))
})

test('map styles only use zoom expressions MapLibre accepts', async () => {
  const { buildMapStyle } = await import('../src/maps.js')
  const check = (value, outer) => {
    if (!Array.isArray(value)) return
    if (['interpolate', 'step'].includes(value[0]) && JSON.stringify(value).includes('["zoom"]')) assert.ok(outer, `nested zoom expression: ${JSON.stringify(value)}`)
    value.forEach((part) => check(part, false))
  }
  for (const theme of ['dark', 'light']) {
    const style = buildMapStyle(theme, 'pmtiles://http://beacon.local/world.pmtiles', { glyphsUrl: 'x', spriteUrl: 'y' })
    for (const layer of style.layers) for (const value of Object.values({ ...layer.paint, ...layer.layout })) check(value, true)
    // These layers also hold rivers and coast lines, which must not be filled.
    for (const id of ['water', 'earth']) assert.match(JSON.stringify(style.layers.find((layer) => layer.id === id).filter), /Polygon/)
  }
})
