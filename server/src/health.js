import { createWriteStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import { assertFreeSpace, ensureDir, fetchWithTimeout, httpError, nowIso, readJsonFile, writeJsonAtomic } from './util.js'

const JOB_TYPE = 'health.drugs'
const SOURCE_HOST = 'download.open.fda.gov'
const MAX_RECORD_BYTES = 4 * 1024 * 1024
const RECORD_START = Buffer.from('\n    {')
const RECORD_END = Buffer.from('\n    }')
const FIELD_LIMIT = 6000
const FIELDS = {
  uses: ['indications_and_usage', 'purpose'],
  dosage: ['dosage_and_administration'],
  boxedWarning: ['boxed_warning'],
  warnings: ['warnings', 'warnings_and_cautions'],
  doNotUse: ['contraindications', 'do_not_use'],
  askDoctor: ['ask_doctor', 'ask_doctor_or_pharmacist', 'stop_use'],
  interactions: ['drug_interactions'],
  sideEffects: ['adverse_reactions'],
  pregnancy: ['pregnancy', 'pregnancy_or_breast_feeding'],
  children: ['pediatric_use', 'keep_out_of_reach_of_children'],
  overdose: ['overdosage'],
  storage: ['storage_and_handling'],
}

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

function clip(text, limit = FIELD_LIMIT) {
  if (text.length <= limit) return text
  const cut = text.lastIndexOf('. ', limit)
  return `${text.slice(0, cut > limit / 2 ? cut + 1 : limit)} […]`
}

/** Keep only the parts of a label people look up. Returns null for labels we do not index. */
export function summarizeLabel(label) {
  const facts = label?.openfda || {}
  const generic = clean(facts.generic_name?.[0]).toLowerCase()
  const type = String(facts.product_type?.[0] || '')
  if (!generic || generic.length > 160 || !/^HUMAN/i.test(type)) return null
  const sections = {}
  for (const [name, sources] of Object.entries(FIELDS)) {
    const text = clean(sources.flatMap((source) => label[source] || []).join(' '))
    if (text) sections[name] = clip(text)
  }
  if (!sections.uses) return null
  // Homeopathic products are sold without evidence that they work.
  if (/homeopath/i.test(JSON.stringify([label.indications_and_usage, label.purpose, label.warnings, label.spl_unclassified_section, label.package_label_principal_display_panel]))) return null
  return {
    name: generic,
    brands: [...new Set((facts.brand_name || []).map(clean).filter(Boolean))],
    ingredients: [...new Set((facts.substance_name || []).map((name) => clean(name).toLowerCase()))].slice(0, 30),
    classes: [...new Set((facts.pharm_class_epc || []).map((name) => clean(name).replace(/\s*\[EPC\]$/i, '')))].slice(0, 8),
    route: clean((facts.route || []).join(', ')).toLowerCase(),
    prescription: /PRESCRIPTION/i.test(type),
    updated: clean(label.effective_time).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
    sections,
  }
}

/** Read the only file of a ZIP stream without storing the archive. */
export async function* unzipSingle(source) {
  const iterator = source[Symbol.asyncIterator]()
  let head = Buffer.alloc(0)
  const need = async (size) => {
    while (head.length < size) {
      const { value, done } = await iterator.next()
      if (done) throw new Error('The download ended too early.')
      head = Buffer.concat([head, value])
    }
  }
  await need(30)
  if (head.readUInt32LE(0) !== 0x04034b50 || head.readUInt16LE(8) !== 8) throw new Error('The dataset file has an unexpected format.')
  const start = 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
  await need(start)
  const inflate = zlib.createInflateRaw()
  const rest = Readable.from((async function* chunks() {
    if (head.length > start) yield head.subarray(start)
    for (;;) {
      const { value, done } = await iterator.next()
      if (done) return
      yield value
    }
  })())
  rest.on('error', (error) => inflate.destroy(error))
  rest.pipe(inflate)
  try {
    // The inflater stops by itself at the end of the entry and ignores the directory after it.
    yield* inflate
  } finally {
    rest.destroy()
    inflate.destroy()
  }
}

/** The dataset is pretty-printed, and JSON strings cannot hold raw line breaks, so indentation delimits records. */
export async function* labelRecords(chunks) {
  let buffer = Buffer.alloc(0)
  let inside = false
  for await (const chunk of chunks) {
    let from = inside ? Math.max(0, buffer.length - RECORD_END.length) : 0
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      if (!inside) {
        const start = buffer.indexOf(RECORD_START)
        if (start < 0) {
          buffer = buffer.subarray(Math.max(0, buffer.length - RECORD_START.length))
          break
        }
        buffer = buffer.subarray(start + 1)
        inside = true
        from = 0
      }
      const end = buffer.indexOf(RECORD_END, from)
      if (end < 0) {
        if (buffer.length > MAX_RECORD_BYTES) throw new Error('The dataset contains a record that is too large.')
        break
      }
      const raw = buffer.subarray(0, end + RECORD_END.length)
      buffer = buffer.subarray(end + RECORD_END.length)
      inside = false
      let record = null
      try {
        record = JSON.parse(raw.toString('utf8'))
      } catch {
        // Skip a record that cannot be read.
      }
      if (record) yield record
    }
  }
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const SALTS = /\b(hydrochloride|hcl|sodium|potassium|calcium|magnesium|sulfate|maleate|tartrate|citrate|phosphate|acetate|succinate|fumarate|mesylate|besylate|hydrobromide|bromide|chloride|nitrate|monohydrate|dihydrate|trihydrate|anhydrous|tromethamine|dimeglumine|medoxomil)\b/g

/** Names a label might use for a drug: its ingredients without the salt. */
export function drugNames(entry) {
  const names = [...(entry.ingredients || []), ...String(entry.name || '').split(/,|\band\b/)]
    .map((name) => name.replace(SALTS, ' ').replace(/\s+/g, ' ').trim())
    .filter((name) => name.length >= 4)
  return [...new Set(names)]
}

export function sentencesAbout(text, names, limit = 3) {
  const pattern = new RegExp(`(?<![\\p{L}])(?:${names.map(escapeRegExp).join('|')})(?![\\p{L}])`, 'iu')
  return String(text || '').split(/(?<=[.!?•])\s+/).filter((sentence) => pattern.test(sentence)).slice(0, limit).map((sentence) => clip(sentence, 500))
}

/** Offline medicine reference built from the public openFDA drug label dataset. */
export class HealthService {
  constructor({ config, store, catalog, jobs, logger = null, fetchImpl = fetch }) {
    this.config = config
    this.store = store
    this.catalog = catalog
    this.jobs = jobs
    this.logger = logger
    this.fetch = fetchImpl
    this.index = null
    this.dropTimer = null
  }

  dir() {
    return path.join(this.config.storageDir, 'health')
  }

  init() {
    this.jobs.register(JOB_TYPE, (job, ctx) => this.#build(ctx), { resumable: true })
  }

  status() {
    const info = this.store.data.health || null
    const job = this.jobs.findActive(JOB_TYPE)
    return { installed: Boolean(info), ...(info || {}), job: job ? this.jobs.publicJob(job) : null }
  }

  install() {
    if (this.jobs.findActive(JOB_TYPE)) throw httpError(409, 'download_in_progress', 'The medicine reference is already being prepared.')
    return this.jobs.publicJob(this.jobs.create({ type: JOB_TYPE, title: 'Preparing the medicine reference', meta: {}, totalBytes: 0 }))
  }

  async remove() {
    if (this.jobs.findActive(JOB_TYPE)) throw httpError(409, 'download_in_progress', 'Cancel the download first.')
    this.index = null
    this.store.data.health = null
    this.store.scheduleSave()
    await fs.rm(this.dir(), { recursive: true, force: true })
    return { removed: true }
  }

  async #build(ctx) {
    ctx.progress({ message: 'Reading the dataset list…' })
    const listing = await fetchWithTimeout(this.config.drugLabelIndexUrl, { signal: ctx.signal }, 30_000, this.fetch)
    if (!listing.ok) throw new Error(`The dataset list returned HTTP ${listing.status}.`)
    const dataset = (await listing.json())?.results?.drug?.label
    const parts = (dataset?.partitions || []).filter((part) => {
      try {
        const url = new URL(part.file)
        return url.protocol === 'https:' && url.hostname === SOURCE_HOST
      } catch {
        return false
      }
    })
    if (!parts.length || parts.length > 100) throw new Error('The dataset list has an unexpected format.')
    await ensureDir(this.dir())
    await assertFreeSpace(this.dir(), 400 * 1024 * 1024, 'The medicine reference')
    const totalBytes = Math.round(parts.reduce((sum, part) => sum + (Number(part.size_mb) || 0), 0) * 1024 * 1024)
    const matchers = this.catalog.conditions.groups.flatMap((group) => group.conditions).map((condition) => ({
      id: condition.id,
      pattern: new RegExp(`(?<![\\p{L}])(?:${condition.terms.map(escapeRegExp).join('|')})(?![\\p{L}])`, 'iu'),
    }))
    const entries = new Map()
    const dataPart = path.join(this.dir(), 'drugs.ndjson.part')
    const output = createWriteStream(dataPart)
    let outputError = null
    output.on('error', (error) => { outputError = error })
    let offset = 0
    let bytes = 0
    try {
      for (const [number, part] of parts.entries()) {
        const response = await fetchWithTimeout(part.file, { signal: ctx.signal, redirect: 'error' }, 30_000, this.fetch)
        if (!response.ok || !response.body) throw new Error(`The dataset server returned HTTP ${response.status}.`)
        const message = `Reading part ${number + 1} of ${parts.length}…`
        const counted = (async function* count() {
          for await (const chunk of Readable.fromWeb(response.body)) {
            bytes += chunk.length
            ctx.progress({ bytes, totalBytes, progress: Math.min(99, Math.floor((bytes / (totalBytes || 1)) * 100)), message })
            yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length)
          }
        })()
        for await (const label of labelRecords(unzipSingle(counted))) {
          if (ctx.signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
          if (outputError) throw outputError
          const drug = summarizeLabel(label)
          if (!drug) continue
          const known = entries.get(drug.name)
          if (known) {
            for (const brand of drug.brands) if (known.brands.length < 25 && !known.brands.includes(brand)) known.brands.push(brand)
            continue
          }
          const { sections, ...entry } = drug
          const line = Buffer.from(`${JSON.stringify(sections)}\n`)
          entry.offset = offset
          entry.length = line.length
          entry.conditions = matchers.filter(({ pattern }) => pattern.test(sections.uses)).map(({ id }) => id)
          offset += line.length
          entries.set(drug.name, entry)
          if (!output.write(line)) await once(output, 'drain')
        }
      }
      output.end()
      await once(output, 'close')
      if (outputError) throw outputError
    } catch (error) {
      output.destroy()
      await fs.rm(dataPart, { force: true }).catch(() => {})
      throw error
    }
    if (!entries.size) {
      await fs.rm(dataPart, { force: true })
      throw new Error('The dataset did not contain any medicine label that could be read.')
    }
    // The index names its data file, so an interrupted swap can never mix two versions.
    const dataFile = `drugs-${Date.now()}.ndjson`
    await fs.rename(dataPart, path.join(this.dir(), dataFile))
    const previous = (await readJsonFile(this.#indexPath(), null))?.dataFile
    const drugs = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name))
    await writeJsonAtomic(this.#indexPath(), { dataFile, drugs })
    if (previous) await fs.rm(path.join(this.dir(), path.basename(previous)), { force: true })
    this.index = null
    this.store.data.health = { drugs: drugs.length, edition: dataset.export_date || null, sizeBytes: offset, installedAt: nowIso() }
    this.store.scheduleSave()
    this.logger?.info('Medicine reference ready.', { drugs: drugs.length })
    return { message: `${drugs.length} medicines are ready` }
  }

  #indexPath() {
    return path.join(this.dir(), 'index.json')
  }

  async #load() {
    if (!this.store.data.health) throw httpError(409, 'health_not_installed', 'Download the medicine reference first.')
    this.index ||= await readJsonFile(this.#indexPath(), null)
    if (!this.index?.drugs) throw httpError(409, 'health_not_installed', 'The medicine reference is missing. Download it again.')
    // Give the memory back when nobody is reading: a Raspberry Pi 3 needs it.
    clearTimeout(this.dropTimer)
    this.dropTimer = setTimeout(() => { this.index = null }, 5 * 60_000)
    this.dropTimer.unref?.()
    return this.index
  }

  #card({ name, brands, classes, route, prescription }) {
    return { name, brands: brands.slice(0, 5), classes, route, prescription }
  }

  async search({ q = '', condition = '', offset = 0, limit = 40 } = {}) {
    const { drugs } = await this.#load()
    const text = clean(q).toLowerCase().slice(0, 100)
    const scored = []
    for (const drug of drugs) {
      if (condition && !drug.conditions.includes(condition)) continue
      let score = 1
      if (text) {
        if (drug.name === text) score = 6
        else if (drug.name.startsWith(text)) score = 5
        else if (drug.brands.some((brand) => brand.toLowerCase().startsWith(text))) score = 4
        else if (drug.name.includes(text)) score = 3
        else if (drug.classes.some((name) => name.toLowerCase().includes(text))) score = 2
        else continue
      }
      scored.push({ drug, score })
    }
    scored.sort((a, b) => b.score - a.score || a.drug.name.length - b.drug.name.length || a.drug.name.localeCompare(b.drug.name))
    const start = Math.max(0, Number.parseInt(offset, 10) || 0)
    const size = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 40))
    return { total: scored.length, offset: start, drugs: scored.slice(start, start + size).map(({ drug }) => this.#card(drug)) }
  }

  async #entry(name) {
    const { drugs, dataFile } = await this.#load()
    const wanted = clean(name).toLowerCase()
    const entry = drugs.find((drug) => drug.name === wanted)
    if (!entry) throw httpError(404, 'drug_not_found', 'That medicine is not in the reference.')
    const handle = await fs.open(path.join(this.dir(), path.basename(dataFile)), 'r')
    try {
      const buffer = Buffer.alloc(entry.length)
      await handle.read(buffer, 0, entry.length, entry.offset)
      return { entry, sections: JSON.parse(buffer.toString('utf8')) }
    } finally {
      await handle.close()
    }
  }

  async drug(name) {
    const { entry, sections } = await this.#entry(name)
    const { offset, length, ...facts } = entry
    return { ...facts, sections }
  }

  /** What each label says about the others. Silence on a label never means a combination is safe. */
  async interactions(names) {
    const wanted = [...new Set((Array.isArray(names) ? names : []).map((name) => clean(name).toLowerCase()))]
    if (wanted.length < 2 || wanted.length > 8) throw httpError(400, 'invalid_drugs', 'Choose between 2 and 8 medicines.')
    const loaded = []
    for (const name of wanted) loaded.push(await this.#entry(name))
    const pairs = []
    for (let i = 0; i < loaded.length; i += 1) {
      for (let j = i + 1; j < loaded.length; j += 1) {
        const mentions = []
        for (const [from, about] of [[loaded[i], loaded[j]], [loaded[j], loaded[i]]]) {
          const { sections } = from
          const text = [sections.interactions, sections.doNotUse, sections.boxedWarning, sections.warnings, sections.askDoctor].filter(Boolean).join(' ')
          const terms = [...drugNames(about.entry), ...about.entry.classes.map((name) => name.toLowerCase())]
          for (const sentence of terms.length ? sentencesAbout(text, terms) : []) mentions.push({ label: from.entry.name, text: sentence })
        }
        const shared = drugNames(loaded[i].entry).filter((name) => drugNames(loaded[j].entry).includes(name))
        pairs.push({ drugs: [loaded[i].entry.name, loaded[j].entry.name], sharedIngredients: shared, mentions })
      }
    }
    return { pairs }
  }

  async conditions() {
    const counts = {}
    if (this.store.data.health) {
      for (const drug of (await this.#load()).drugs) for (const id of drug.conditions) counts[id] = (counts[id] || 0) + 1
    }
    const { groups, remedies } = this.catalog.conditions
    return {
      groups: groups.map((group) => ({ id: group.id, name: group.name, conditions: group.conditions.map(({ id, name }) => ({ id, name, medicines: counts[id] || 0 })) })),
      remedies,
    }
  }
}
