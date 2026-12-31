import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { extractPdfText, extractText, isSupportedDocument, scoreChunks } from '../src/rag.js'
import { isValidModelName, readNdjson } from '../src/ollama.js'
import { createTestApp } from './helpers.js'

const builds = async () => new Response(JSON.stringify([{ key: '20260101.pmtiles', uploaded: '2026-01-01' }, { key: '20260201.pmtiles', uploaded: '2026-02-01' }, { key: '../evil.pmtiles', uploaded: '2027-01-01' }]))

test('map regions are extracted from the newest build and served by a fixed list of names', async (t) => {
  const calls = []
  const { app } = await createTestApp(t, {
    fetchImpl: builds,
    mapsExec: async (file, args, { onLine }) => {
      calls.push(args)
      onLine('fetching 10 tiles')
      await fs.writeFile(args[2], Buffer.alloc(4096))
    },
  })
  const region = app.catalog.maps.regions[0]
  await app.maps.installRegion(region.id)
  await assert.rejects(app.maps.installRegion(region.id), { code: 'already_running' })
  await app.jobs.waitForIdle()
  assert.equal(app.jobs.jobs[0].error ?? null, null)
  assert.match(calls[0][1], /20260201\.pmtiles$/)
  assert.ok(calls[0].includes(`--bbox=${region.bbox.join(',')}`))
  assert.deepEqual((await app.maps.listFiles()).map((file) => file.filename), [`${region.id}.pmtiles`])
  for (const name of ['../data/auth.json', 'x.pmtiles']) assert.throws(() => app.maps.resolveTileFile(name), { code: 'map_not_found' })
  await assert.rejects(app.maps.createMarker({ name: 'A', lat: 91, lon: 0 }), { code: 'invalid_coordinates' })
  await app.maps.removeMap(region.id)
  assert.equal((await app.maps.listFiles()).length, 0)
})

test('a failed extraction leaves nothing behind', async (t) => {
  const { app, home } = await createTestApp(t, {
    fetchImpl: builds,
    mapsExec: async (file, args) => { await fs.writeFile(args[2], 'x'); throw new Error('network down') },
  })
  const job = await app.maps.installWorld()
  await app.jobs.waitForIdle()
  assert.equal(app.jobs.require(job.id).status, 'failed')
  assert.deepEqual(await fs.readdir(path.join(home, 'storage', 'maps')), [])
})

test('documents: formats, compressed PDF text and decompression bombs', () => {
  assert.equal(isSupportedDocument('a.md'), true)
  assert.equal(isSupportedDocument('a.exe'), false)
  assert.match(extractText(Buffer.from('<p>Hello <b>you</b></p><script>bad()</script>'), 'a.html').text, /Hello you/)
  const pdf = (stream) => Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj << /Filter /FlateDecode >>\nstream\n'), zlib.deflateSync(stream), Buffer.from('\nendstream\nendobj\n')])
  assert.match(extractPdfText(pdf(Buffer.from('BT (Clean water) Tj ET'))), /Clean water/)
  const bomb = pdf(Buffer.alloc(200 * 1024 * 1024))
  const started = Date.now()
  extractPdfText(bomb)
  assert.ok(Date.now() - started < 5000)
})

test('keyword scoring prefers relevant passages', () => {
  const chunks = [{ chunk: 'About bicycles and tyres.' }, { chunk: 'Purify water by boiling the water.' }]
  assert.match(scoreChunks('purify water', chunks)[0].chunk, /Purify/)
})

test('model names cannot smuggle paths or options', () => {
  for (const name of ['llama3.2:1b', 'user/model:tag']) assert.equal(isValidModelName(name), true, name)
  for (const name of ['', '../x', 'a b', '-x', 'http://evil/x']) assert.equal(isValidModelName(name), false, name)
})

test('streamed model output may split anywhere', async () => {
  const bytes = new TextEncoder().encode('{"a":"ñ"}\n{"a":2}\n')
  const seen = []
  await readNdjson(new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })), (value) => seen.push(value.a))
  assert.deepEqual(seen, ['ñ', 2])
})

test('the Kiwix library repeats the identifier inside each archive', async (t) => {
  const { app } = await createTestApp(t)
  const header = Buffer.alloc(200)
  header.writeUInt32LE(0x044d495a, 0)
  Buffer.from('d8c254af49b8f1a326d5ad830cbf506b', 'hex').copy(header, 8)
  await fs.writeFile(path.join(app.zim.zimDir(), 'recipes_en_all_2026-11.zim'), header)
  const { books } = await app.zim.syncLibraryXml()
  assert.equal(books[0].id, 'd8c254af-49b8-f1a3-26d5-ad830cbf506b')
  assert.match(await fs.readFile(app.zim.libraryFile(), 'utf8'), /id="d8c254af-49b8-f1a3-26d5-ad830cbf506b"/)
})
