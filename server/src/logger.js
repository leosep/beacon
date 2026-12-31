const RING_LIMIT = 600

const COLORS = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  reset: '\x1b[0m',
}

export class Logger {
  constructor({ debug = false, silent = false } = {}) {
    this.debugEnabled = debug
    this.silent = silent
    this.entries = []
  }

  #write(level, message, meta) {
    const entry = { ts: new Date().toISOString(), level, message: String(message) }
    if (meta && typeof meta === 'object') {
      if (meta.error instanceof Error) entry.error = meta.error.message
      else if (typeof meta.error === 'string') entry.error = meta.error
      const extra = {}
      for (const [key, value] of Object.entries(meta)) {
        if (key === 'error') continue
        if (value !== undefined) extra[key] = value
      }
      if (Object.keys(extra).length) entry.meta = extra
    }
    this.entries.push(entry)
    if (this.entries.length > RING_LIMIT) this.entries.splice(0, this.entries.length - RING_LIMIT)
    if (this.silent) return
    if (level === 'debug' && !this.debugEnabled) return
    const color = process.stdout.isTTY ? COLORS[level] || '' : ''
    const reset = process.stdout.isTTY ? COLORS.reset : ''
    const suffix = entry.error ? ` (${entry.error})` : ''
    const extra = entry.meta ? ` ${JSON.stringify(entry.meta)}` : ''
    const line = `${entry.ts} ${color}[${level}]${reset} ${entry.message}${suffix}${extra}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
  }

  debug(message, meta) {
    this.#write('debug', message, meta)
  }

  info(message, meta) {
    this.#write('info', message, meta)
  }

  warn(message, meta) {
    this.#write('warn', message, meta)
  }

  error(message, meta) {
    this.#write('error', message, meta)
  }

  recent(limit = 200) {
    const count = Math.min(Math.max(Number(limit) || 200, 1), RING_LIMIT)
    return this.entries.slice(-count).reverse()
  }
}

export function createLogger(options) {
  return new Logger(options)
}
