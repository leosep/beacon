import { compareSemver, parseSemver, fetchWithTimeout } from './util.js'

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

export function parseImageReference(image) {
  const value = String(image || '').trim()
  if (!value) throw new Error('Image reference is empty.')
  const withoutDigest = value.split('@')[0]
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  let tag = 'latest'
  let namePart = withoutDigest
  if (lastColon > lastSlash) {
    tag = withoutDigest.slice(lastColon + 1)
    namePart = withoutDigest.slice(0, lastColon)
  }
  const segments = namePart.split('/')
  let registry = 'docker.io'
  let repository = namePart
  if (segments.length > 1 && (segments[0].includes('.') || segments[0].includes(':') || segments[0] === 'localhost')) {
    registry = segments.shift()
    repository = segments.join('/')
  }
  if (registry === 'docker.io' || registry === 'registry-1.docker.io') {
    registry = 'docker.io'
    if (!repository.includes('/')) repository = `library/${repository}`
  }
  return { registry, repository, tag, fullName: `${registry}/${repository}` }
}

function sameTagShape(candidate, current) {
  if (!candidate || !parseSemver(candidate)) return false
  if (current.startsWith('v') !== candidate.startsWith('v')) return false
  const parsed = parseSemver(candidate)
  const currentParsed = parseSemver(current)
  if (!currentParsed) return false
  // Stable lines only: do not silently jump from a stable release to a prerelease.
  if (parsed.prerelease && !currentParsed.prerelease) return false
  return true
}

/** Choose the highest semantic-version tag newer than the current tag. */
export function pickLatestVersionTag(tags, currentTag) {
  const current = parseSemver(currentTag)
  if (!current) return null
  const candidates = [...new Set(tags)]
    .filter((tag) => sameTagShape(tag, currentTag))
    .filter((tag) => compareSemver(tag, currentTag) > 0)
    .sort((a, b) => compareSemver(b, a) || String(b).localeCompare(String(a)))
  return candidates[0] || null
}

function parseAuthChallenge(header) {
  const text = String(header || '')
  if (!/^Bearer\s+/i.test(text)) return null
  const fields = {}
  for (const match of text.matchAll(/([a-zA-Z]+)="([^"]*)"/g)) fields[match[1].toLowerCase()] = match[2]
  if (!fields.realm) return null
  return fields
}

/**
 * Minimal OCI/Docker registry client used for update checks. It understands
 * multi-arch indexes and single-manifest images (by reading the image config),
 * so ARM64 hosts are never offered an x86_64-only update.
 */
export class RegistryService {
  constructor({ fetchImpl = fetch, logger = null } = {}) {
    this.fetch = fetchImpl
    this.logger = logger
    this.tokenCache = new Map()
  }

  async #token(ref, force = false) {
    const key = `${ref.registry}/${ref.repository}`
    const cached = this.tokenCache.get(key)
    if (!force && cached && cached.expiresAt > Date.now()) return cached.value
    let tokenUrl
    if (ref.registry === 'docker.io') {
      tokenUrl = `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${ref.repository}:pull`
    } else if (ref.registry === 'ghcr.io') {
      tokenUrl = `https://ghcr.io/token?service=ghcr.io&scope=repository:${ref.repository}:pull`
    } else {
      tokenUrl = `https://${ref.registry}/token?service=${encodeURIComponent(ref.registry)}&scope=repository:${ref.repository}:pull`
    }
    try {
      const response = await fetchWithTimeout(tokenUrl, {}, 15_000, this.fetch)
      if (!response.ok) return null
      const body = await response.json()
      const value = body.token || body.access_token || null
      if (value) {
        const ttl = Math.max(60, Math.min(Number(body.expires_in) || 300, 1800))
        this.tokenCache.set(key, { value, expiresAt: Date.now() + (ttl - 15) * 1000 })
      }
      return value
    } catch (error) {
      this.logger?.debug('Registry token request failed.', { error: error.message })
      return null
    }
  }

  async #registryFetch(ref, path, { accept = null, forceToken = false } = {}) {
    // Docker Hub serves its registry API from a different host than its image names use.
    const host = ref.registry === 'docker.io' ? 'registry-1.docker.io' : ref.registry
    const url = `https://${host}/v2/${ref.repository}/${path}`
    const make = async (force) => {
      const token = await this.#token(ref, force)
      const headers = {}
      if (accept) headers.Accept = accept
      if (token) headers.Authorization = `Bearer ${token}`
      return fetchWithTimeout(url, { headers, redirect: 'follow' }, 20_000, this.fetch)
    }
    let response = await make(forceToken)
    if (response.status === 401) {
      response = await make(true)
    }
    return response
  }

  async #tags(ref) {
    if (ref.registry === 'docker.io') {
      const url = `https://hub.docker.com/v2/repositories/${ref.repository}/tags?page_size=100&ordering=last_updated`
      const response = await fetchWithTimeout(url, {}, 15_000, this.fetch)
      if (!response.ok) throw new Error(`Docker Hub returned HTTP ${response.status}.`)
      const body = await response.json()
      return (body.results || []).map((entry) => entry.name).filter(Boolean)
    }
    const response = await this.#registryFetch(ref, 'tags/list?n=200')
    if (!response.ok) throw new Error(`Registry returned HTTP ${response.status}.`)
    const body = await response.json()
    return Array.isArray(body.tags) ? body.tags : []
  }

  async #manifest(ref, tag) {
    const response = await this.#registryFetch(ref, `manifests/${encodeURIComponent(tag)}`, { accept: MANIFEST_ACCEPT })
    if (!response.ok) return { response, manifest: null }
    const manifest = await response.json()
    return { response, manifest }
  }

  /**
   * Check whether an image tag publishes a linux/<hostArch> build. Multi-arch
   * indexes are inspected directly; single-manifest images are resolved via the
   * config blob so architecture support is never guessed from the tag name.
   */
  async checkArchSupport(refOrImage, tag, hostArch) {
    const ref = typeof refOrImage === 'string' ? parseImageReference(refOrImage) : refOrImage
    const { response, manifest } = await this.#manifest(ref, tag)
    if (!response.ok || !manifest) return false
    const wanted = hostArch === 'x86_64' ? 'amd64' : hostArch === 'aarch64' ? 'arm64' : hostArch

    if (Array.isArray(manifest.manifests)) {
      return manifest.manifests.some((entry) => {
        const platform = entry.platform || {}
        return platform.os === 'linux' && platform.architecture === wanted
      })
    }
    if (manifest.config?.digest) {
      const blob = await this.#registryFetch(ref, `blobs/${manifest.config.digest}`)
      if (!blob.ok) return false
      try {
        const config = await blob.json()
        return config?.os === 'linux' && config?.architecture === wanted
      } catch {
        return false
      }
    }
    return false
  }

  async getAvailableUpdates(image, hostArch = 'amd64') {
    const ref = parseImageReference(image)
    const current = ref.tag
    const base = { image, current, latest: null, candidates: [], checkedAt: new Date().toISOString() }
    if (!parseSemver(current)) {
      return { ...base, note: 'This image uses a non-semantic tag (for example "latest"); check it manually.' }
    }
    const tags = await this.#tags(ref)
    const newer = [...new Set(tags)]
      .filter((tag) => sameTagShape(tag, current))
      .filter((tag) => compareSemver(tag, current) > 0)
      .sort((a, b) => compareSemver(b, a) || String(b).localeCompare(String(a)))
      .slice(0, 8)

    const supported = []
    for (const tag of newer) {
      try {
        if (await this.checkArchSupport(ref, tag, hostArch)) supported.push(tag)
      } catch (error) {
        this.logger?.debug('Architecture check failed for candidate tag.', { image, tag, error: error.message })
      }
      if (supported.length >= 3) break
    }
    return { ...base, latest: supported[0] || null, candidates: supported, checkedCount: newer.length }
  }
}
