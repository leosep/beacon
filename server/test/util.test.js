import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  assertHttpUrl, chunkText, compareSemver, decodeEntities, isMinorOrPatch, isPrivateAddress,
  resolveInside, safeFilename, stripHtml, withinWindow,
} from '../src/util.js'

test('private address detection covers IPv4, IPv6 and embedded IPv4', () => {
  const blocked = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::7f00:1', '64:ff9b::c0a8:101', '2002:c0a8:101::1']
  for (const address of blocked) assert.equal(isPrivateAddress(address), true, address)
  for (const address of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:808:808', '2002:808:808::1']) {
    assert.equal(isPrivateAddress(address), false, address)
  }
})

test('URL validation rejects local targets, credentials and other schemes', () => {
  for (const url of ['http://localhost/', 'http://localhost./', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'https://nas.local/', 'file:///etc/passwd', 'https://a:b@example.com/', 'nope']) {
    assert.throws(() => assertHttpUrl(url), undefined, url)
  }
  assert.equal(assertHttpUrl('https://example.com/a').hostname, 'example.com')
  assert.equal(assertHttpUrl('http://192.168.1.5:9000', { allowPrivate: true }).port, '9000')
})

test('paths and filenames cannot escape their folder', () => {
  for (const name of ['../x', 'a/b', 'a\\b', '..', '', '.hidden', 'a\0b', 'x'.repeat(181)]) assert.throws(() => safeFilename(name), undefined, name)
  assert.equal(safeFilename('Notes (final).txt'), 'Notes (final).txt')
  assert.throws(() => safeFilename('a.exe', { extensions: ['.zim'] }))
  const base = path.resolve('/srv/data')
  assert.throws(() => resolveInside(base, '../data-other/x'))
  assert.equal(resolveInside(base, 'a/b'), path.join(base, 'a', 'b'))
})

test('semantic versions compare correctly', () => {
  assert.equal(compareSemver('1.10.0', '1.9.9'), 1)
  assert.equal(compareSemver('v2.0.0-rc.1', '2.0.0'), -1)
  assert.equal(isMinorOrPatch('1.2.3', '1.3.0'), true)
  assert.equal(isMinorOrPatch('1.2.3', '2.0.0'), false)
})

test('update windows may wrap past midnight', () => {
  const at = (hour) => new Date(2026, 0, 1, hour, 30)
  assert.equal(withinWindow('23:00', '04:00', at(1)), true)
  assert.equal(withinWindow('23:00', '04:00', at(12)), false)
  assert.equal(withinWindow('03:00', '05:00', at(4)), true)
})

test('text helpers survive hostile input', () => {
  assert.equal(decodeEntities('&#99999999;&#x110000;&amp;'), '\uFFFD\uFFFD&')
  assert.equal(stripHtml('<p>Hi <b>there</b></p>'), 'Hi there')
  const chunks = chunkText('Sentence one. '.repeat(400), { size: 300, overlap: 40 })
  assert.ok(chunks.length > 10 && chunks.every((chunk) => chunk.length <= 301))
})
