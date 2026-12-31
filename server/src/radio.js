import { promises as fs } from 'node:fs'
import path from 'node:path'
import { httpError, nowIso, uid } from './util.js'

const AIRCRAFT = 'aircraft-map'
const RECEIVER_IDS = new Set(['0bda:2832', '0bda:2838'])
const TV_DRIVER = 'dvb_usb_rtl28xxu'
const MODES = new Set(['AM', 'FM', 'WFM', 'USB', 'LSB', 'CW', 'Data', 'Other'])
const MAX_LOG = 2000

/** USB radio receiver: what is plugged in, which app uses it, and the listening log. */
export class RadioService {
  constructor({ store, catalog, services, docker, usbDir = '/sys/bus/usb/devices', files = fs }) {
    this.store = store
    this.catalog = catalog
    this.services = services
    this.docker = docker
    this.usbDir = usbDir
    this.files = files
  }

  data() {
    return this.store.data.radio
  }

  /** Read the kernel's device list. Containers can see it without any extra permission. */
  async receivers() {
    if (this.docker.simulated) return [{ id: '0bda:2838', name: 'Simulated receiver', serial: '00000001', blocked: false }]
    const entries = await this.files.readdir(this.usbDir).catch(() => [])
    const read = (entry, file) => this.files.readFile(path.posix.join(this.usbDir, entry, file), 'utf8').then((text) => text.trim(), () => '')
    const found = []
    for (const entry of entries.filter((name) => !name.includes(':'))) {
      const id = `${await read(entry, 'idVendor')}:${await read(entry, 'idProduct')}`
      const interfaces = entries.filter((name) => name.startsWith(`${entry}:`))
      const drivers = await Promise.all(interfaces.map((name) => this.files.readlink(path.posix.join(this.usbDir, name, 'driver')).then((target) => target.split(/[\\/]/).pop(), () => '')))
      const blocked = drivers.includes(TV_DRIVER)
      if (!blocked && !RECEIVER_IDS.has(id)) continue
      found.push({ id, name: (await read(entry, 'product')) || 'RTL-SDR receiver', serial: await read(entry, 'serial'), blocked })
    }
    return found
  }

  async status() {
    const [receivers, { services }] = await Promise.all([this.receivers(), this.services.listServices({ includeTiles: false })])
    const ids = new Set(this.catalog.services.filter((service) => service.usb).map((service) => service.id))
    const { generatedEnv } = this.services.runtime('openwebrx')
    return {
      receivers,
      apps: services.filter((service) => ids.has(service.id)),
      location: this.data().location,
      admin: generatedEnv ? { user: 'admin', password: generatedEnv.OPENWEBRX_ADMIN_PASSWORD } : null,
    }
  }

  /** The aircraft map needs the antenna's position to work out distances. */
  async setLocation(input) {
    const number = (value) => (value === '' || value === null || value === undefined ? NaN : Number(value))
    const location = { lat: number(input?.lat), lon: number(input?.lon), altitude: number(input?.altitude ?? 0) }
    if (!(Math.abs(location.lat) <= 90) || !(Math.abs(location.lon) <= 180)) {
      throw httpError(400, 'invalid_location', 'Latitude must be between -90 and 90, and longitude between -180 and 180.')
    }
    if (!(location.altitude >= -500 && location.altitude <= 9000)) throw httpError(400, 'invalid_location', 'Altitude must be between -500 and 9000 meters.')
    await this.services.setEnvOverride(AIRCRAFT, {
      ...this.services.runtime(AIRCRAFT).envOverride,
      READSB_LAT: String(location.lat),
      READSB_LON: String(location.lon),
      READSB_ALT: `${location.altitude}m`,
    })
    this.data().location = location
    this.store.scheduleSave()
    return this.status()
  }

  log() {
    return { entries: this.data().log }
  }

  addLog(input) {
    const { log } = this.data()
    if (log.length >= MAX_LOG) throw httpError(409, 'log_full', `The log holds ${MAX_LOG} entries. Export it and delete old ones first.`)
    const mhz = Number(input?.mhz)
    if (!(mhz > 0 && mhz <= 10_000)) throw httpError(400, 'invalid_frequency', 'Enter the frequency in MHz, for example 156.8.')
    const text = String(input?.text ?? '').trim()
    if (!text || text.length > 500) throw httpError(400, 'invalid_text', 'Write what you heard in 1 to 500 characters.')
    if (!MODES.has(input?.mode)) throw httpError(400, 'invalid_mode', `Mode must be one of: ${[...MODES].join(', ')}.`)
    const entry = { id: uid(), at: nowIso(), mhz, mode: input.mode, text }
    log.unshift(entry)
    this.store.scheduleSave()
    return entry
  }

  removeLog(id) {
    const { log } = this.data()
    const index = log.findIndex((entry) => entry.id === id)
    if (index < 0) throw httpError(404, 'log_entry_not_found', 'That log entry does not exist.')
    log.splice(index, 1)
    this.store.scheduleSave()
    return { removed: true }
  }
}
