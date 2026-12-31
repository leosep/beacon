import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const REQUIRED_SERVICE_FIELDS = ['id', 'containerName', 'friendlyName', 'image', 'category', 'architectures']
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CONTAINER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/

function readCatalogFile(dir, name) {
  const file = path.join(dir, name)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** Validate catalog integrity. Returns human-readable problems; empty means valid. */
export function validateCatalog(catalog) {
  const problems = []
  const serviceIds = new Set()
  const names = new Set()
  const ports = new Map()

  if (!Array.isArray(catalog.services?.services)) problems.push('services.json: services must be an array')
  for (const service of catalog.services?.services || []) {
    for (const field of REQUIRED_SERVICE_FIELDS) {
      if (service[field] === undefined || service[field] === null || service[field] === '') {
        problems.push(`service ${service.id || '<unknown>'}: missing ${field}`)
      }
    }
    if (service.id && !ID_PATTERN.test(service.id)) problems.push(`service ${service.id}: id must be kebab-case`)
    if (service.containerName && !CONTAINER_PATTERN.test(service.containerName)) {
      problems.push(`service ${service.id}: invalid containerName`)
    }
    if (serviceIds.has(service.id)) problems.push(`duplicate service id: ${service.id}`)
    serviceIds.add(service.id)
    if (names.has(service.containerName)) problems.push(`duplicate containerName: ${service.containerName}`)
    names.add(service.containerName)
    if (!Array.isArray(service.architectures) || !service.architectures.length) {
      problems.push(`service ${service.id}: architectures must be a non-empty array`)
    }
    for (const port of service.ports || []) {
      if (!Number.isInteger(port.host) || port.host < 1 || port.host > 65535) {
        problems.push(`service ${service.id}: invalid host port ${port.host}`)
        continue
      }
      if (!Number.isInteger(port.container) || port.container < 1 || port.container > 65535) {
        problems.push(`service ${service.id}: invalid container port ${port.container}`)
      }
      if (port.hostIp !== undefined && !net.isIP(port.hostIp)) problems.push(`service ${service.id}: invalid hostIp ${port.hostIp}`)
      const key = `${port.host}/${port.protocol || 'tcp'}`
      if (ports.has(key)) problems.push(`port ${key} is used by both ${ports.get(key)} and ${service.id}`)
      ports.set(key, service.id)
    }
    if (service.usb !== undefined && service.usb !== 'rtl-sdr') problems.push(`service ${service.id}: usb must be "rtl-sdr"`)
    for (const file of service.defaultFiles || []) {
      const inside = (service.volumes || []).some((volume) => String(file.path).startsWith(`${volume.source}/`))
      if (!inside || String(file.path).split('/').includes('..') || !file.json || typeof file.json !== 'object') {
        problems.push(`service ${service.id}: defaultFiles need a path inside one of its volumes and a json object`)
      }
    }
    for (const mount of service.tmpfs || []) {
      if (!/^\/[a-z/]+:[a-z0-9=,]+$/i.test(mount)) problems.push(`service ${service.id}: invalid tmpfs ${mount}`)
    }
    for (const volume of service.volumes || []) {
      if (!volume.source || !volume.target || !String(volume.target).startsWith('/')) {
        problems.push(`service ${service.id}: volume entries need source and absolute target`)
      }
      if (String(volume.source).includes('..') || path.isAbsolute(String(volume.source))) {
        problems.push(`service ${service.id}: volume source must be relative to storage`)
      }
    }
  }
  for (const service of catalog.services?.services || []) {
    for (const dependency of service.dependsOn || []) {
      if (!serviceIds.has(dependency)) problems.push(`service ${service.id}: unknown dependency ${dependency}`)
    }
  }

  const categoryIds = new Set((catalog.services?.categories || []).map((entry) => entry.id))
  for (const service of catalog.services?.services || []) {
    if (service.category && !categoryIds.has(service.category)) {
      problems.push(`service ${service.id}: unknown category ${service.category}`)
    }
  }

  const curatedIds = new Set()
  for (const category of catalog.curated?.categories || []) {
    for (const tier of category.tiers || []) {
      for (const resource of tier.resources || []) {
        if (curatedIds.has(resource.id)) problems.push(`duplicate curated resource id: ${resource.id}`)
        curatedIds.add(resource.id)
        if (!/^https:\/\//.test(resource.url || '')) problems.push(`curated resource ${resource.id}: url must be https`)
      }
    }
  }
  const packIds = new Set((catalog.curated?.categories || []).flatMap((category) => (category.tiers || []).map((tier) => tier.slug)))
  for (const [id, profile] of Object.entries(catalog.setup?.profiles || {})) {
    for (const app of profile.apps || []) if (!serviceIds.has(app)) problems.push(`setup profile ${id}: unknown app ${app}`)
    for (const pack of profile.resources || []) if (!packIds.has(pack)) problems.push(`setup profile ${id}: unknown library pack ${pack}`)
  }
  for (const option of catalog.curated?.wikipediaOptions || []) {
    if (option.url && !/^https:\/\//.test(option.url)) problems.push(`wikipedia option ${option.id}: url must be https`)
  }

  const regionIds = new Set()
  for (const region of catalog.maps?.regions || []) {
    if (regionIds.has(region.id)) problems.push(`duplicate map region id: ${region.id}`)
    regionIds.add(region.id)
    const box = region.bbox
    if (!Array.isArray(box) || box.length !== 4 || box.some((n) => typeof n !== 'number')) {
      problems.push(`map region ${region.id}: bbox must be [west, south, east, north]`)
    } else if (box[0] < -180 || box[2] > 180 || box[1] < -90 || box[3] > 90 || box[0] >= box[2] || box[1] >= box[3]) {
      problems.push(`map region ${region.id}: bbox values are out of range`)
    }
    if (!Number.isInteger(region.maxzoom) || region.maxzoom < 0 || region.maxzoom > 15) {
      problems.push(`map region ${region.id}: maxzoom must be an integer between 0 and 15`)
    }
  }

  const codes = new Set()
  for (const { code, name, bbox } of catalog.countries || []) {
    if (!/^[A-Z]{2}$/.test(code) || codes.has(code) || !name) problems.push(`country ${code}: code must be unique and have a name`)
    codes.add(code)
    if (!isValidBbox(bbox)) problems.push(`country ${code}: bbox values are out of range`)
  }

  const conditionIds = new Set()
  for (const group of catalog.conditions?.groups || []) {
    for (const condition of group.conditions || []) {
      if (!ID_PATTERN.test(condition.id || '') || conditionIds.has(condition.id)) problems.push(`condition ${condition.id}: id must be unique and kebab-case`)
      conditionIds.add(condition.id)
      if (!condition.name || !condition.terms?.length) problems.push(`condition ${condition.id}: name and terms are required`)
    }
  }
  for (const remedy of catalog.conditions?.remedies || []) {
    if (!remedy.name || !remedy.advice || !/^https:\/\//.test(remedy.source?.url || '')) problems.push(`remedy ${remedy.id}: name, advice and an https source are required`)
    for (const id of remedy.conditions || []) if (!conditionIds.has(id)) problems.push(`remedy ${remedy.id}: unknown condition ${id}`)
  }

  const channelIds = new Set()
  for (const group of catalog.radio?.groups || []) {
    if (!ID_PATTERN.test(group.id || '') || !group.name) problems.push(`radio group ${group.id}: id and name are required`)
    for (const channel of group.channels || []) {
      if (!ID_PATTERN.test(channel.id || '') || channelIds.has(channel.id)) problems.push(`radio channel ${channel.id}: id must be unique and kebab-case`)
      channelIds.add(channel.id)
      if (!(channel.mhz > 0) || (channel.toMhz !== undefined && !(channel.toMhz > channel.mhz))) problems.push(`radio channel ${channel.id}: invalid frequency`)
      if (!channel.name || !channel.mode || !channel.note) problems.push(`radio channel ${channel.id}: name, mode and note are required`)
      if (!catalog.radio.regions?.[channel.region]) problems.push(`radio channel ${channel.id}: unknown region ${channel.region}`)
      if (!catalog.radio.transmit?.[channel.transmit]) problems.push(`radio channel ${channel.id}: unknown transmit rule ${channel.transmit}`)
    }
  }

  const guideIds = new Set()
  for (const guide of catalog.hardware?.guides || []) {
    if (!ID_PATTERN.test(guide.id || '') || guideIds.has(guide.id)) problems.push(`hardware guide ${guide.id}: id must be unique and kebab-case`)
    guideIds.add(guide.id)
    for (const field of ['name', 'summary', 'imageAlt', 'power', 'check']) if (!guide[field]) problems.push(`hardware guide ${guide.id}: missing ${field}`)
    for (const field of ['why', 'choose', 'steps']) if (!guide[field]?.length) problems.push(`hardware guide ${guide.id}: ${field} must not be empty`)
    if (guide.steps?.some((step) => !step.text)) problems.push(`hardware guide ${guide.id}: every step needs text`)
    if (!catalog.hardware.priorities?.[guide.priority]) problems.push(`hardware guide ${guide.id}: unknown priority ${guide.priority}`)
  }

  const survivalIds = new Set()
  for (const guide of catalog.survival?.guides || []) {
    if (!ID_PATTERN.test(guide.id || '') || survivalIds.has(guide.id)) problems.push(`survival guide ${guide.id}: id must be unique and kebab-case`)
    survivalIds.add(guide.id)
    if (!guide.name || !guide.summary || !guide.steps?.length) problems.push(`survival guide ${guide.id}: name, summary and steps are required`)
    if (!catalog.survival.groups?.[guide.group]) problems.push(`survival guide ${guide.id}: unknown group ${guide.group}`)
    if (guide.group === 'aid' && (!guide.sources?.length || !guide.help)) problems.push(`survival guide ${guide.id}: first aid needs a source and when to get help`)
    if (guide.sources?.some((source) => !source.name || !/^https:\/\//.test(source.url || ''))) problems.push(`survival guide ${guide.id}: sources need a name and an https url`)
  }

  return problems
}

export function isValidBbox(box) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)
    && box[0] >= -180 && box[2] <= 180 && box[1] >= -90 && box[3] <= 90 && box[0] < box[2] && box[1] < box[3]
}

export class Catalog {
  constructor({ services, curated, maps, countries = [], conditions = { groups: [], remedies: [] }, radio = { groups: [] }, hardware = { guides: [] }, survival = { guides: [], checklist: [] }, setup, models, dir }) {
    this.countries = countries
    this.conditions = conditions
    this.radio = radio
    this.hardware = hardware
    this.survival = survival
    this.dir = dir
    this.services = services.services
    this.categories = services.categories || []
    this.curated = curated
    this.maps = maps
    this.setup = setup
    this.models = models
    this.serviceById = new Map(this.services.map((service) => [service.id, service]))
    this.categoryById = new Map(this.categories.map((category) => [category.id, category]))
    this.curatedResources = new Map()
    for (const category of curated.categories || []) {
      for (const tier of category.tiers || []) {
        for (const resource of tier.resources || []) {
          this.curatedResources.set(resource.id, { resource, tier, category })
        }
      }
    }
    this.curatedByUrl = new Map()
    for (const { resource } of this.curatedResources.values()) {
      this.curatedByUrl.set(resource.url, { resource, tier: null, category: null })
    }
    // Keyed without the edition date, so newer downloads still match their entry.
    const seriesOf = (url) => url.split('/').pop().toLowerCase().replace(/(?:_\d{4}-\d{2}[a-z]?)?\.zim$/, '')
    this.resourceBySeries = new Map()
    for (const { resource } of this.curatedResources.values()) {
      this.resourceBySeries.set(seriesOf(resource.url), resource)
    }
    for (const option of curated.wikipediaOptions || []) {
      if (option.url) {
        this.resourceBySeries.set(seriesOf(option.url), {
          id: `wikipedia-${option.id}`,
          title: option.name,
          description: option.description,
          url: option.url,
          version: option.version,
          sizeMb: option.sizeMb,
          wikipedia: true,
        })
      }
    }
  }

  getService(id) {
    return this.serviceById.get(id) || null
  }

  isArchSupported(service, arch) {
    if (!service) return false
    if (!Array.isArray(service.architectures) || service.architectures.includes('all')) return true
    return service.architectures.includes(arch)
  }

  findCuratedResource(id) {
    return this.curatedResources.get(id) || null
  }

  findWikipediaOption(id) {
    return (this.curated.wikipediaOptions || []).find((option) => option.id === id) || null
  }

  getMapRegion(id) {
    return (this.maps.regions || []).find((region) => region.id === id) || null
  }
}

export function loadCatalog(catalogDir) {
  const catalog = {
    services: readCatalogFile(catalogDir, 'services.json'),
    curated: readCatalogFile(catalogDir, 'curated.json'),
    maps: readCatalogFile(catalogDir, 'maps.json'),
    countries: readCatalogFile(catalogDir, 'countries.json').countries,
    conditions: readCatalogFile(catalogDir, 'conditions.json'),
    radio: readCatalogFile(catalogDir, 'radio.json'),
    hardware: readCatalogFile(catalogDir, 'hardware.json'),
    survival: readCatalogFile(catalogDir, 'survival.json'),
    setup: readCatalogFile(catalogDir, 'setup.json'),
    models: readCatalogFile(catalogDir, 'models.json'),
  }
  const problems = validateCatalog(catalog)
  if (problems.length) {
    throw new Error(`Catalog validation failed:\n- ${problems.join('\n- ')}`)
  }
  return new Catalog({ ...catalog, dir: catalogDir })
}
