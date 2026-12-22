import { AsyncLocalStorage } from 'node:async_hooks'
import {
  directory,
  identity,
  proxyName,
  selector,
  SelectionError,
  type Selection,
  type Entry
} from './mcpExternalIdentity'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { createSocket } from 'node:dgram'
import { load } from 'js-yaml'
import { createServer, isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { getAppConfig } from '../config'
import { getProfileConfig } from '../config/profile'
import { getRuntimeConfig } from '../core/factory'
import { mihomoProxies, mihomoProxyProviders } from '../core/mihomoApi'
import { mihomoCorePath, mihomoProfileWorkDir, mihomoWorkDir } from '../utils/dirs'

export const policySelector = { policy: proxyName.optional(), ...selector }

// Keep the resolved provider local to the probe, including its TCP and UDP legs.
type PinnedPath = { target: Entry; chain: string[]; runtime: MihomoConfig }
const pinned = new AsyncLocalStorage<PinnedPath>()
export async function probeSelected(
  input: Selection & { policy?: string },
  task: (policy: string) => Promise<Record<string, unknown>>
) {
  if (input.policy === 'DIRECT' && !input.provider && !input.proxyId) return task('DIRECT')
  const index = await directory()
  if (!index.complete) throw new SelectionError('提供者列表不可用，无法核实节点是否重名。')
  let target = index.resolve({ ...input, name: input.policy })
  const chain: string[] = []
  while ('all' in target.node) {
    const group = target.node
    if (chain.length >= 15 || !group.all.includes(group.now))
      throw new SelectionError('无法解析当前策略组。')
    const groupInfo = identity(target)
    chain.push(groupInfo.name === group.name ? groupInfo.name : groupInfo.proxyId)
    target = index.resolve({ name: group.now })
  }
  const info = identity(target)
  if (
    ['REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE', 'COMPATIBLE'].includes(target.node.name) ||
    (target.node.name === 'DIRECT' && target.provider !== null)
  )
    throw new SelectionError('该策略无法用于独立探测。')
  chain.push(info.name === target.node.name ? info.name : info.proxyId)
  return pinned.run({ target, chain, runtime: index.runtime }, async () => ({
    ...(await task(chain[0])),
    ...info
  }))
}

export type ProxyEndpoint = { port: number; authorization?: string }

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port)
        else reject()
      })
    })
  })
}

async function providerFor(node: string) {
  const { providers } = await mihomoProxyProviders()
  const matches = Object.entries(providers).filter(
    ([, provider]) =>
      provider.vehicleType !== 'Compatible' &&
      provider.proxies?.some((proxy) => proxy.name === node)
  )
  if (matches.length !== 1) throw new Error('ambiguous provider')
  return matches[0][0]
}

export async function providerPayload(key: string, runtime: MihomoConfig, separate?: boolean) {
  const provider = runtime['proxy-providers']?.[key] as Record<string, unknown> | undefined
  if (!provider) throw new Error()
  let payload = provider.payload
  if (provider.type !== 'inline') {
    const file = provider.path
    if (typeof file !== 'string' || !file || /^[\\/]{2}/.test(file)) throw new Error()
    const work = await realpath(mihomoWorkDir())
    let root = work
    if (separate) {
      const id = (await getProfileConfig()).current
      if (!id || !/^[\w-]+$/.test(id)) throw new Error()
      root = await realpath(mihomoProfileWorkDir(id))
      if (dirname(root) !== work) throw new Error()
    }
    function inside(path: string) {
      const child = relative(root, path)
      if (!child || child.startsWith('..') || isAbsolute(child) || child.includes(':'))
        throw new Error()
      return path
    }
    const path = inside(await realpath(inside(resolve(root, file))))
    const info = await stat(path)
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error()
    const parsed = load(await readFile(path, 'utf8')) as { proxies?: unknown }
    payload = parsed?.proxies
  }
  if (!Array.isArray(payload)) throw new Error()
  const override = (provider.override ?? {}) as Record<string, unknown>
  if (override['proxy-name'] || override['proxy-name-pattern']) throw new Error()
  const {
    'additional-prefix': prefix = '',
    'additional-suffix': suffix = '',
    ...options
  } = override
  const rows = new Map<string, Record<string, unknown> | null>()
  for (const item of payload) {
    if (typeof item?.name !== 'string') continue
    const name = String(prefix) + item.name + String(suffix)
    rows.set(name, rows.has(name) ? null : { ...item, ...options, name })
  }
  return rows
}

async function providerNode(
  node: string,
  runtime: MihomoConfig,
  separate?: boolean,
  providerName?: string
) {
  const key = providerName ?? (await providerFor(node))
  const rows = await providerPayload(key, runtime, separate)
  const row = rows.get(node)
  if (!row) throw new Error()
  return row
}

async function reserveUdpPort(): Promise<number> {
  const socket = createSocket('udp4')
  return new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', () => {
      const { port } = socket.address()
      socket.close(() => resolve(port))
    })
  })
}

// Resolve selectors once. Never change a selection or reload the user's running core.
export async function policyPath(policy: string, allowGroups: boolean) {
  const path = pinned.getStore()
  if (path) return { node: path.chain.at(-1)!, chain: path.chain }
  const { proxies } = await mihomoProxies()
  const chain: string[] = []
  let name = policy
  while (chain.length < 16 && !chain.includes(name)) {
    const entry = proxies[name]
    if (!entry || entry.name !== name) {
      if (['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'].includes(name)) break
      await providerFor(name)
      return { node: name, chain: [...chain, name] }
    }
    chain.push(name)
    if (!('all' in entry)) {
      if (['REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'].includes(name)) break
      return { node: name, chain }
    }
    if (!allowGroups || !entry.all.includes(entry.now)) break
    name = entry.now
  }
  return null
}

// A separate, authenticated loopback proxy pins this request without exposing
// the node credentials in argv, files, logs or MCP errors.
export async function withPolicy<T>(
  node: string,
  address: string,
  destinationPort: number,
  signal: AbortSignal,
  request: (endpoint?: ProxyEndpoint) => Promise<T>,
  udp = false
): Promise<T> {
  signal.throwIfAborted()
  if (node === 'DIRECT') return request()
  const [runtime, app] = await Promise.all([getRuntimeConfig(), getAppConfig()])
  const proxies: Record<string, unknown>[] = runtime.proxies ?? []
  const isolatedProxies: Record<string, unknown>[] = []
  const visited = new Set<string>()
  const pinnedPath = pinned.getStore()
  if (pinnedPath && pinnedPath.runtime !== runtime)
    throw new SelectionError('配置已切换，请重新探测。')
  const target = pinnedPath?.target
  let current = target?.node.name ?? node
  while (current && current !== 'DIRECT') {
    if (visited.has(current) || visited.size >= 16) throw new Error('invalid dialer chain')
    visited.add(current)
    const first = visited.size === 1 ? target : undefined
    let proxy: Record<string, unknown>
    if (first?.provider) {
      proxy = await providerNode(current, runtime, app.diffWorkDir, first.provider)
    } else {
      const direct = proxies.filter((item) => item.name === current)
      if (direct.length > 1 || (first && !direct.length)) throw new Error('unresolved proxy')
      proxy = direct[0] ?? (await providerNode(current, runtime, app.diffWorkDir))
    }
    signal.throwIfAborted()
    const dialer = proxy['dialer-proxy']
    if (dialer != null && typeof dialer !== 'string') throw new Error('invalid dialer')
    const next = dialer || ''
    isolatedProxies.push({
      ...proxy,
      name: 'probe-' + isolatedProxies.length,
      'dialer-proxy':
        next && next !== 'DIRECT' ? 'probe-' + (isolatedProxies.length + 1) : next || undefined
    })
    current = next
  }
  if (runtime !== (await getRuntimeConfig())) throw new SelectionError('配置已切换，请重新探测。')
  const port = await reservePort()
  const udpPort = udp ? await reserveUdpPort() : undefined
  const credential = 'probe:' + randomBytes(24).toString('hex')
  const cidr = isIP(address) === 4 ? 'IP-CIDR,' + address + '/32' : 'IP-CIDR6,' + address + '/128'
  const config = JSON.stringify({
    port,
    'allow-lan': false,
    authentication: [credential],
    ipv6: true,
    proxies: isolatedProxies,
    ...(udpPort && {
      tunnels: [
        {
          network: ['udp'],
          address: '127.0.0.1:' + udpPort,
          target: address + ':' + destinationPort,
          proxy: 'probe-0'
        }
      ]
    }),
    rules: ['AND,((' + cidr + '),(DST-PORT,' + destinationPort + ')),probe-0', 'MATCH,REJECT']
  })
  const directory = await mkdtemp(join(tmpdir(), 'perzike-probe-'))
  try {
    signal.throwIfAborted()
    const executable = mihomoCorePath(app.core === 'mihomo-alpha' ? app.core : 'mihomo')
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^CLASH_/i.test(key))
    )
    const child = spawn(executable, ['-d', directory, '-f', '-'], {
      windowsHide: true,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      signal
    })
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    try {
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject)
        child.once('close', () => reject(new Error('probe stopped')))
        child.stdin.on('error', reject)
        let tail = ''
        child.stdout.on('data', (data) => {
          tail = (tail + data.toString()).slice(-4096)
          if (tail.includes('listening at: 127.0.0.1:' + port)) resolve()
          else if (tail.includes('server error: listen')) reject(new Error('probe listener failed'))
        })
        child.stdin.end(config)
      })
      // Mihomo binds the listener before the default provider finishes initialization.
      await delay(100, undefined, { signal })
      return await request({
        port: udpPort ?? port,
        authorization: 'Basic ' + Buffer.from(credential).toString('base64')
      })
    } finally {
      child.kill('SIGKILL')
      await closed
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}
