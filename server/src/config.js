import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const serverRoot = path.resolve(here, '..')
export const projectRoot = path.resolve(serverRoot, '..')

function readVersion(root) {
  for (const candidate of [path.join(root, 'VERSION'), path.join(projectRoot, 'VERSION')]) {
    try {
      const value = fs.readFileSync(candidate, 'utf8').trim()
      if (value) return value
    } catch {
      // Try the next location.
    }
  }
  return '0.0.0-dev'
}

function list(value) {
  return String(value || '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean)
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Resolve all filesystem locations and runtime switches from the environment.
 * Every path is absolute so that child processes (docker, pmtiles, openssl)
 * receive unambiguous arguments.
 */
export function loadConfig(env = process.env) {
  const homeDir = path.resolve(env.BEACON_HOME || path.join(projectRoot, 'var'))
  const dataDir = path.resolve(env.BEACON_DATA_DIR || path.join(homeDir, 'data'))
  const storageDir = path.resolve(env.BEACON_STORAGE_DIR || path.join(homeDir, 'storage'))
  const catalogDir = path.resolve(env.BEACON_CATALOG_DIR || path.join(projectRoot, 'catalog'))
  const docsDir = path.resolve(env.BEACON_DOCS_DIR || path.join(projectRoot, 'docs'))
  const publicDir = path.resolve(env.BEACON_PUBLIC_DIR || path.join(serverRoot, 'public'))

  return {
    version: readVersion(projectRoot),
    productName: 'Beacon',
    tagline: 'Offline knowledge, always on.',
    homeDir,
    dataDir,
    storageDir,
    catalogDir,
    docsDir,
    publicDir,
    port: positiveInt(env.BEACON_PORT, 8080),
    host: env.BEACON_HOST || '0.0.0.0',
    allowedHosts: list(env.BEACON_ALLOWED_HOSTS),
    trustProxy: env.BEACON_TRUST_PROXY === '1',
    tlsCert: env.BEACON_TLS_CERT || '',
    tlsKey: env.BEACON_TLS_KEY || '',
    setupCode: env.BEACON_SETUP_CODE || '',
    debug: env.BEACON_DEBUG === '1',
    profile: (env.BEACON_PROFILE || 'auto').toLowerCase(),
    runtime: (env.BEACON_RUNTIME || 'host').toLowerCase(),
    dockerMode: (env.BEACON_DOCKER_MODE || 'auto').toLowerCase(),
    dockerNetwork: env.BEACON_DOCKER_NETWORK || 'beacon',
    hostAgent: env.BEACON_HOST_AGENT === '1',
    pmtilesBin: env.BEACON_PMTILES_BIN || '/usr/local/bin/pmtiles',
    mapThreads: positiveInt(env.BEACON_MAP_THREADS, 0),
    ollamaUrl: env.BEACON_OLLAMA_URL || (env.BEACON_DOCKER_MODE === 'simulation' ? 'http://127.0.0.1:11434' : 'http://beacon_ollama:11434'),
    qdrantUrl: env.BEACON_QDRANT_URL || (env.BEACON_DOCKER_MODE === 'simulation' ? 'http://127.0.0.1:6333' : 'http://beacon_qdrant:6333'),
    kiwixUrl: env.BEACON_KIWIX_URL || (env.BEACON_DOCKER_MODE === 'simulation' ? 'http://127.0.0.1:8090' : 'http://beacon_kiwix_server:8080'),
    drugLabelIndexUrl: env.BEACON_DRUG_INDEX_URL || 'https://api.fda.gov/download.json',
    opdsUrl: env.BEACON_OPDS_URL || 'https://opds.library.kiwix.org/catalog/v2/entries',
    protomapsBuildsUrl: env.BEACON_PROTOMAPS_BUILDS_URL || 'https://build-metadata.protomaps.dev/builds.json',
    protomapsBuildBaseUrl: env.BEACON_PROTOMAPS_BUILD_BASE_URL || 'https://build.protomaps.com/',
    maxUploadBytes: positiveInt(env.BEACON_MAX_UPLOAD_MB, 64) * 1024 * 1024,
    maxJsonBytes: positiveInt(env.BEACON_MAX_JSON_KB, 2048) * 1024,
    updateRequestPath: path.join(homeDir, 'update.requested'),
    updateStatusPath: path.join(homeDir, 'updates', 'status.json'),
    updateLogPath: path.join(homeDir, 'updates', 'update.log'),
    updateManifestUrl: env.BEACON_UPDATE_MANIFEST_URL || '',
    jobsConcurrency: positiveInt(env.BEACON_JOBS_CONCURRENCY, 2),
    schedulerEnabled: env.BEACON_DISABLE_SCHEDULER !== '1',
  }
}
