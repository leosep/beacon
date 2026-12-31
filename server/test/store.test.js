import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { JsonStore } from '../src/store.js'
import { removeDir, tempDir } from './helpers.js'

async function setup(t) {
  const dir = await tempDir()
  t.after(() => removeDir(dir))
  const file = path.join(dir, 'state.json')
  return { dir, file, open: (defaults = { a: 1, nested: { b: 2 } }) => new JsonStore({ name: 'state', file, defaults }).init() }
}

test('defaults fill gaps and data survives a restart', async (t) => {
  const { file, open } = await setup(t)
  await fs.writeFile(file, JSON.stringify({ nested: { c: 3 } }))
  const store = await open()
  assert.deepEqual(store.data, { a: 1, nested: { b: 2, c: 3 } })
  for (let i = 0; i <= 50; i += 1) store.update((data) => { data.a = i })
  await store.flush()
  assert.equal((await open()).data.a, 50)
})

test('a damaged file is set aside and the last good copy is used', async (t) => {
  const { dir, file, open } = await setup(t)
  const first = await open()
  first.data.a = 42
  await first.flush()
  first.scheduleSave()
  await first.flush()
  await open() // A clean start refreshes the safety copy.
  await fs.writeFile(file, '{"a": 4')
  assert.equal((await open()).data.a, 42)
  assert.ok((await fs.readdir(dir)).some((name) => name.includes('.corrupt-')))
})

test('a failed write does not reject callers, is reported by flush and is retried', async (t) => {
  const { open } = await setup(t)
  const store = await open()
  const save = store.saveNow.bind(store)
  store.saveNow = async () => { throw new Error('disk full') }
  store.data.a = 7
  await store.scheduleSave()
  await assert.rejects(store.flush(), /disk full/)
  store.saveNow = save
  await store.flush()
  assert.equal((await open()).data.a, 7)
})

test('a frozen store never writes', async (t) => {
  const { open } = await setup(t)
  const store = await open()
  store.freeze()
  store.data.a = 99
  await store.scheduleSave()
  await store.flush()
  assert.equal((await open()).data.a, 1)
})

test('state files are owner-only', { skip: process.platform === 'win32' }, async (t) => {
  const { file, open } = await setup(t)
  await open()
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
})
