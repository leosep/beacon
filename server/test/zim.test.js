import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { buildKiwixLibraryXml, deriveZimFilename, isAllowedZimUrl, newestEdition, parseOpdsEntries, zimSeries } from '../src/zim.js'
import { createTestApp } from './helpers.js'

function zimFile(size = 5000) {
  const buffer = Buffer.alloc(size, 7)
  buffer.writeUInt32LE(0x044d495a, 0)
  buffer.writeUInt32LE(123, 24)
  buffer.writeBigUInt64LE(80n, 72)
  return buffer
}
const NAME = 'test_en_all_2026-01.zim'
const URL_ = `https://download.kiwix.org/zim/other/${NAME}`

/** A small Kiwix: checksum on the origin, content on a mirror that supports Range. */
function kiwix(content, { checksum = createHash('sha256').update(content).digest('hex'), cutFirst = 0, mirror = 'https://mirror.example.org/zim/' } = {}) {
  const log = []
  let cuts = cutFirst
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input)
    const range = new Headers(options.headers).get('range')
    log.push(`${url.hostname}${range ? ` ${range}` : ''}`)
    if (url.pathname.endsWith('.sha256')) return new Response(`${checksum}  ${NAME}\n`)
    if (url.hostname === 'download.kiwix.org') return new Response(null, { status: 302, headers: { location: `${mirror}${NAME}` } })
    const from = range ? Number(/bytes=(\d+)-/.exec(range)[1]) : 0
    let body = content.subarray(from)
    const headers = { 'content-length': String(body.length) }
    if (range) headers['content-range'] = `bytes ${from}-${content.length - 1}/${content.length}`
    if (cuts > 0) {
      cuts -= 1
      body = body.subarray(0, 1000)
    }
    return new Response(body, { status: range ? 206 : 200, headers })
  }
  return { fetchImpl, log }
}

async function download(t, server, options = {}) {
  const context = await createTestApp(t, { fetchImpl: server.fetchImpl, ...options })
  context.app.zim.retryDelayMs = 1
  const job = await context.app.zim.installRemote({ url: URL_, title: 'Test' })
  await context.app.jobs.waitForIdle()
  return { ...context, job: context.app.jobs.require(job.id), dir: path.join(context.home, 'storage', 'zim') }
}

test('an archive is downloaded from a mirror, verified and listed', async (t) => {
  const { app, job, dir } = await download(t, kiwix(zimFile()))
  assert.equal(job.status, 'completed', job.error)
  const { items } = await app.zim.list()
  assert.equal(items[0].filename, NAME)
  assert.equal(items[0].articleCount, 123)
  assert.match(await fs.readFile(path.join(dir, 'kiwix-library.xml'), 'utf8'), /title="Test"/)
  await assert.rejects(app.zim.installRemote({ url: URL_ }), { code: 'already_installed' })
  await app.zim.deleteZim(NAME)
  assert.equal((await app.zim.list()).items.length, 0)
})

test('dropped connections resume where they stopped', async (t) => {
  const content = zimFile()
  const server = kiwix(content, { cutFirst: 2 })
  const { job, dir } = await download(t, server)
  assert.equal(job.status, 'completed', job.error)
  assert.ok(server.log.includes('mirror.example.org bytes=1000-'), server.log.join('\n'))
  assert.deepEqual(await fs.readFile(path.join(dir, NAME)), content)
})

test('tampered content is discarded', async (t) => {
  const { job, dir } = await download(t, kiwix(zimFile(), { checksum: 'a'.repeat(64) }))
  assert.equal(job.status, 'failed')
  assert.match(job.error, /did not match the checksum/)
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.includes('.zim')), [])
})

test('redirects to private addresses or plain HTTP are refused', async (t) => {
  const { assertPublicHttpUrl } = await import('../src/util.js')
  for (const mirror of ['https://127.0.0.1/zim/', 'http://mirror.example.org/zim/']) {
    const { job } = await download(t, kiwix(zimFile(), { mirror }), { assertUrl: assertPublicHttpUrl })
    assert.equal(job.status, 'failed', mirror)
  }
})

test('URLs, editions and feeds are parsed strictly', () => {
  assert.equal(isAllowedZimUrl(URL_), true)
  for (const url of ['http://download.kiwix.org/a.zim', 'https://kiwix.org.evil.example/a.zim', 'https://download.kiwix.org/a.exe']) assert.equal(isAllowedZimUrl(url), false, url)
  assert.throws(() => deriveZimFilename('https://download.kiwix.org/zim/%2e%2e%2fa.zim'))
  assert.equal(zimSeries('ifixit_en_all_2025-12.zim'), 'ifixit_en_all')
  assert.equal(newestEdition('<a href="a_en_2025-01.zim"><a href="a_en_2026-02.zim"><a href="ab_en_2027-01.zim">', 'a_en_2024-01.zim'), 'a_en_2026-02.zim')
  assert.match(buildKiwixLibraryXml([{ id: '1', path: 'a', title: '"<&' }]), /&quot;&lt;&amp;/)
  const entry = (href) => `<entry><title>T</title><link type="application/x-zim" href="${href}" length="10"/></entry>`
  assert.equal(parseOpdsEntries(entry(URL_) + entry('https://evil.example/a.zim')).length, 1)
})
