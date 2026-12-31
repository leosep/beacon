import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { httpError } from './util.js'

const execFileAsync = promisify(execFile)
const MAX_OUTPUT = 8 * 1024 * 1024

export function normalizeArch(raw) {
  const map = {
    x86_64: 'amd64',
    amd64: 'amd64',
    aarch64: 'arm64',
    arm64: 'arm64',
    armv7l: 'arm',
  }
  const key = String(raw || '').trim().toLowerCase()
  return map[key] || key || 'unknown'
}

function parseLabels(value) {
  if (!value) return {}
  if (typeof value === 'object') return value
  const labels = {}
  for (const part of String(value).split(',')) {
    const index = part.indexOf('=')
    if (index > 0) labels[part.slice(0, index)] = part.slice(index + 1)
  }
  return labels
}

/**
 * Thin Docker Engine adapter around the docker CLI. No SDK and no privileged
 * helper container are required: the Beacon container simply carries the CLI and
 * talks to the mounted Docker socket, which keeps the image tiny on ARM64.
 */
export class DockerClient {
  constructor({ mode = 'auto', network = 'beacon', logger = null, runFile = execFileAsync, binary = 'docker' } = {}) {
    this.mode = mode === 'auto' ? 'cli' : mode
    this.network = network
    this.logger = logger
    this.runFile = runFile
    this.binary = binary
    this.simulated = this.mode === 'simulation'
    this.simContainers = new Map()
    this.availableCache = null
    this.availableCheckedAt = 0
    this.networkReady = false
  }

  async #docker(args, { timeout = 600_000 } = {}) {
    try {
      const { stdout, stderr } = await this.runFile(this.binary, args, {
        timeout,
        maxBuffer: MAX_OUTPUT,
        windowsHide: true,
      })
      return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
    } catch (error) {
      const detail = String(error?.stderr || error?.stdout || error?.message || '')
        .trim()
        .split(/\r?\n/)
        .slice(-3)
        .join(' ')
        .slice(0, 500)
      const wrapped = new Error(detail || `docker ${args[0]} failed`)
      wrapped.code = error?.code
      wrapped.stderr = String(error?.stderr || '')
      throw wrapped
    }
  }

  async available() {
    if (this.simulated) return true
    const now = Date.now()
    if (this.availableCache !== null && now - this.availableCheckedAt < 10_000) return this.availableCache
    try {
      // A small board that is short of memory can need many seconds for this answer.
      await this.#docker(['version', '--format', '{{.Server.Version}}'], { timeout: 20_000 })
      this.availableCache = true
    } catch (error) {
      this.logger?.debug('Docker daemon is not available.', { error: error.message })
      this.availableCache = false
    }
    this.availableCheckedAt = now
    return this.availableCache
  }

  async serverVersion() {
    if (this.simulated) return 'simulation'
    try {
      const { stdout } = await this.#docker(['version', '--format', '{{.Server.Version}}'], { timeout: 5_000 })
      return stdout.trim() || 'unknown'
    } catch {
      return null
    }
  }

  async info() {
    if (this.simulated) {
      return {
        architecture: 'arm64',
        operatingSystem: 'Beacon simulation',
        osVersion: 'simulation',
        cpus: 4,
        memoryBytes: 4 * 1024 * 1024 * 1024,
        serverVersion: 'simulation',
        name: 'beacon-sim',
        gpu: null,
      }
    }
    try {
      const { stdout } = await this.#docker(['info', '--format', '{{json .}}'], { timeout: 8_000 })
      const raw = JSON.parse(stdout)
      return {
        architecture: normalizeArch(raw.Architecture),
        operatingSystem: raw.OperatingSystem || 'Linux',
        osVersion: raw.OSVersion || '',
        cpus: Number(raw.NCPU) || 0,
        memoryBytes: Number(raw.MemTotal) || 0,
        serverVersion: raw.ServerVersion || '',
        name: raw.Name || '',
        gpu: raw.Runtimes?.nvidia ? 'nvidia' : null,
      }
    } catch (error) {
      this.logger?.debug('Unable to read docker info.', { error: error.message })
      return null
    }
  }

  async ensureNetwork() {
    if (this.simulated) return true
    if (this.networkReady) return true
    try {
      await this.#docker(['network', 'inspect', this.network], { timeout: 8_000 })
    } catch {
      try {
        await this.#docker(['network', 'create', this.network], { timeout: 10_000 })
      } catch (error) {
        if (!/already exists/i.test(error.message)) throw error
      }
    }
    this.networkReady = true
    return true
  }

  async pull(image) {
    if (this.simulated) {
      await new Promise((resolve) => setTimeout(resolve, 120))
      return
    }
    await this.#docker(['pull', image], { timeout: 30 * 60_000 })
  }

  #simRecord(name) {
    return (
      this.simContainers.get(name) || {
        id: `sim-${name}`,
        name,
        image: 'unknown',
        state: 'exited',
        status: 'Exited (0)',
        labels: { 'beacon.managed': 'true' },
        ports: [],
        logs: '',
      }
    )
  }

  async listContainers() {
    if (this.simulated) {
      return [...this.simContainers.values()].map((entry) => ({ ...entry, labels: { ...entry.labels } }))
    }
    let stdout
    try {
      ;({ stdout } = await this.#docker([
        'ps',
        '-a',
        '--filter',
        'label=beacon.managed=true',
        '--format',
        '{{json .}}',
      ]))
    } catch (error) {
      if (!(await this.available())) throw httpError(503, 'docker_unavailable', 'The Docker daemon is not available on this host.')
      throw error
    }
    const containers = []
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const raw = JSON.parse(line)
        containers.push({
          id: raw.ID || '',
          name: String(raw.Names || '').split(',')[0],
          image: raw.Image || '',
          state: String(raw.State || '').toLowerCase(),
          status: raw.Status || '',
          labels: parseLabels(raw.Labels),
          ports: String(raw.Ports || ''),
          createdAt: raw.CreatedAt || '',
        })
      } catch {
        // Ignore malformed lines from an unexpected CLI version.
      }
    }
    return containers
  }

  async runContainer(spec) {
    if (this.simulated) {
      const labels = { 'beacon.managed': 'true', ...(spec.labels || {}) }
      const ports = (spec.ports || []).map((port) => ({
        host: port.host,
        container: port.container,
        protocol: port.protocol || 'tcp',
      }))
      const id = `sim-${Math.random().toString(16).slice(2, 14)}`
      this.simContainers.set(spec.name, {
        id,
        name: spec.name,
        image: spec.image,
        state: 'running',
        status: 'Up (simulation)',
        labels,
        ports,
        env: spec.env || {},
        command: spec.command || [],
        binds: spec.binds || [],
        usb: Boolean(spec.usb),
        logs: `${new Date().toISOString()} [simulation] Started ${spec.name} from ${spec.image}\n`,
        stats: { CPUPerc: '1.25%', MemUsage: '42MiB / 4GiB', MemPerc: '1.03%', NetIO: '0B / 0B', BlockIO: '0B / 0B', PIDs: '1' },
      })
      await new Promise((resolve) => setTimeout(resolve, 80))
      return id
    }

    const args = [
      'run',
      '-d',
      '--name',
      spec.name,
      '--restart',
      spec.restartPolicy || 'unless-stopped',
      '--network',
      this.network,
      '--log-driver',
      'json-file',
      '--log-opt',
      'max-size=10m',
      '--log-opt',
      'max-file=2',
      '--label',
      'beacon.managed=true',
    ]
    // Stops setuid binaries inside an app from gaining more privileges than it started with.
    if (spec.noNewPrivileges !== false) args.push('--security-opt', 'no-new-privileges')
    for (const [key, value] of Object.entries(spec.labels || {})) args.push('--label', `${key}=${value}`)
    if (spec.user) args.push('--user', String(spec.user))
    for (const [key, value] of Object.entries(spec.env || {})) args.push('-e', `${key}=${value}`)
    for (const port of spec.ports || []) {
      args.push('-p', `${port.hostIp ? `${port.hostIp}:` : ''}${port.host}:${port.container}/${port.protocol || 'tcp'}`)
    }
    for (const bind of spec.binds || []) {
      args.push('-v', `${bind.hostPath}:${bind.target}${bind.readOnly ? ':ro' : ''}`)
    }
    for (const mount of spec.tmpfs || []) args.push('--tmpfs', mount)
    if (spec.usb) {
      // Major 189 is USB only. Unlike --device, this keeps working when the receiver is plugged in again.
      // --mount refuses a missing folder, where -v would silently create one on the host.
      args.push('--device-cgroup-rule', 'c 189:* rmw', '--mount', 'type=bind,source=/dev/bus/usb,target=/dev/bus/usb')
    }
    const tail = [spec.image, ...(spec.command || []).map(String)]
    if (spec.gpu === 'nvidia' && (await this.info())?.gpu === 'nvidia') {
      try {
        const { stdout } = await this.#docker([...args, '--gpus', 'all', ...tail], { timeout: 5 * 60_000 })
        return stdout.trim()
      } catch (error) {
        // A broken GPU driver should not cost the user the whole app.
        this.logger?.warn(`${spec.name} could not use the graphics card; starting it on the processor.`, { error: error.message })
        await this.#docker(['rm', '-f', spec.name], { timeout: 60_000 }).catch(() => {})
      }
    }
    const { stdout } = await this.#docker([...args, ...tail], { timeout: 5 * 60_000 })
    return stdout.trim()
  }

  async start(name) {
    if (this.simulated) {
      const record = this.simContainers.get(name)
      if (!record) throw httpError(404, 'container_not_found', `Container ${name} does not exist.`)
      record.state = 'running'
      record.status = 'Up (simulation)'
      return
    }
    await this.#docker(['start', name], { timeout: 60_000 })
  }

  async stop(name) {
    if (this.simulated) {
      const record = this.simContainers.get(name)
      if (!record) throw httpError(404, 'container_not_found', `Container ${name} does not exist.`)
      record.state = 'exited'
      record.status = 'Exited (0) (simulation)'
      return
    }
    await this.#docker(['stop', name], { timeout: 60_000 })
  }

  async restart(name) {
    if (this.simulated) {
      await this.start(name)
      return
    }
    await this.#docker(['restart', name], { timeout: 60_000 })
  }

  async remove(name) {
    if (this.simulated) {
      this.simContainers.delete(name)
      return
    }
    try {
      await this.#docker(['rm', '-f', name], { timeout: 60_000 })
    } catch (error) {
      if (!/no such container/i.test(error.message)) throw error
    }
  }

  /** Free the disk space of an image. Docker refuses while any container still uses it. */
  async removeImage(image) {
    if (this.simulated) return
    await this.#docker(['image', 'rm', image], { timeout: 120_000 }).catch(() => {})
  }

  async logs(name, tail = 200) {
    if (this.simulated) {
      const record = this.simContainers.get(name)
      if (!record) throw httpError(404, 'container_not_found', `Container ${name} does not exist.`)
      return record.logs || ''
    }
    try {
      const { stdout, stderr } = await this.#docker(['logs', '--tail', String(tail), '--timestamps', name], {
        timeout: 20_000,
      })
      return `${stdout}${stderr}`.slice(-200_000)
    } catch (error) {
      if (/no such container/i.test(error.message)) {
        throw httpError(404, 'container_not_found', `Container ${name} does not exist.`)
      }
      throw error
    }
  }

  async stats(name) {
    if (this.simulated) {
      const record = this.simContainers.get(name)
      if (!record) throw httpError(404, 'container_not_found', `Container ${name} does not exist.`)
      return record.stats
    }
    const { stdout } = await this.#docker(['stats', '--no-stream', '--format', '{{json .}}', name], {
      timeout: 20_000,
    })
    const raw = JSON.parse(stdout.trim())
    return {
      CPUPerc: raw.CPUPerc || '0.00%',
      MemUsage: raw.MemUsage || '0B / 0B',
      MemPerc: raw.MemPerc || '0.00%',
      NetIO: raw.NetIO || '0B / 0B',
      BlockIO: raw.BlockIO || '0B / 0B',
      PIDs: String(raw.PIDs ?? '0'),
    }
  }

  async publishedPorts() {
    const containers = await this.listContainers()
    const ports = new Map()
    for (const container of containers) {
      if (container.state !== 'running') continue
      if (typeof container.ports === 'string') {
        const regex = /:(\d+)->/g
        let match
        while ((match = regex.exec(container.ports))) {
          ports.set(Number(match[1]), container.name)
        }
      } else if (Array.isArray(container.ports)) {
        for (const port of container.ports) ports.set(Number(port.host), container.name)
      }
    }
    return ports
  }
}
