// Validate catalog/*.json. Add --online to ask the registries and Kiwix whether everything still exists.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadCatalog } from '../server/src/catalog.js'
import { RegistryService, parseImageReference } from '../server/src/registry.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const catalog = loadCatalog(path.join(root, 'catalog'))
console.log(`Catalog is valid: ${catalog.services.length} apps, ${catalog.curatedResources.size} library files, ${catalog.maps.regions.length} map regions, ${catalog.countries.length} countries.`)

if (process.argv.includes('--online')) {
  const registry = new RegistryService({ fetchImpl: fetch })
  const urls = [...[...catalog.curatedResources.values()].map(({ resource }) => resource.url), ...catalog.curated.wikipediaOptions.map((option) => option.url).filter(Boolean)]
  const checks = [
    ...catalog.services.flatMap((service) => service.architectures.map((arch) => async () => {
      const ref = parseImageReference(service.image)
      if (!(await registry.checkArchSupport(ref, ref.tag, arch))) throw new Error(`${service.id}: ${service.image} is not published for ${arch}`)
    })),
    ...urls.map((url) => async () => {
      const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
    }),
  ]
  const failures = []
  const total = checks.length
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (checks.length) await checks.pop()().catch((error) => failures.push(error.message))
  }))
  if (failures.length) {
    console.error(`${failures.length} of ${total} online checks failed:\n- ${failures.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`All ${total} online checks passed.`)
}
