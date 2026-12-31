import test from 'node:test'
import assert from 'node:assert/strict'
import { RegistryService, parseImageReference, pickLatestVersionTag } from '../src/registry.js'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status })

test('image references', () => {
  assert.deepEqual(parseImageReference('nginx'), { registry: 'docker.io', repository: 'library/nginx', tag: 'latest', fullName: 'docker.io/library/nginx' })
  assert.equal(parseImageReference('localhost:5000/a/b:1@sha256:x').registry, 'localhost:5000')
})

test('only newer stable tags of the same shape are offered', () => {
  assert.equal(pickLatestVersionTag(['1.0.0', '1.10.0', '1.9.0', '2.0.0-rc.1', 'v3.0.0', 'latest'], '1.0.0'), '1.10.0')
  assert.equal(pickLatestVersionTag(['1.0.0'], 'latest'), null)
})

test('updates are offered only when the architecture is published', async () => {
  const hosts = new Set()
  const fetchImpl = async (input) => {
    const url = new URL(input)
    hosts.add(url.hostname)
    if (url.hostname === 'auth.docker.io') return json({ token: 't' })
    if (url.hostname === 'hub.docker.com') return json({ results: [{ name: '1.0.0' }, { name: '1.1.0' }, { name: '1.2.0' }] })
    if (url.pathname.endsWith('/manifests/1.2.0')) return json({ manifests: [{ platform: { os: 'linux', architecture: 'amd64' } }] })
    if (url.pathname.endsWith('/manifests/1.1.0')) return json({ config: { digest: 'sha256:c' } })
    if (url.pathname.includes('/blobs/')) return json({ os: 'linux', architecture: 'arm64' })
    return json({}, 404)
  }
  const registry = new RegistryService({ fetchImpl })
  assert.equal((await registry.getAvailableUpdates('owner/app:1.0.0', 'arm64')).latest, '1.1.0')
  assert.equal((await registry.getAvailableUpdates('owner/app:1.0.0', 'amd64')).latest, '1.2.0')
  assert.ok(hosts.has('registry-1.docker.io') && !hosts.has('docker.io'))
})
