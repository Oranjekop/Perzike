import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

type Table = 'routes' | 'neighbors' | 'ports'
type Family = 4 | 6
type Entry = Record<string, string | number | null>
const execute = promisify(execFile)
const cache = new Map<string, { time: number; pending: Promise<Entry[] | null> }>()

async function command(file: string, args: string[]) {
  const { stdout } = await execute(file, args, {
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 1024 * 1024,
    env:
      process.platform === 'win32'
        ? process.env
        : { LC_ALL: 'C', PATH: '/usr/sbin:/sbin:/usr/bin:/bin' }
  })
  return stdout
}

function label(value: unknown) {
  return typeof value === 'string' && /^[\p{L}\p{N} ._():%-]{1,128}$/u.test(value) ? value : null
}

export function mac(value: string) {
  if (!/^(?:[\da-f]{1,2}[:-]){5}[\da-f]{1,2}$/i.test(value)) return null
  const address = value
    .toLowerCase()
    .split(/[:-]/)
    .map((part) => part.padStart(2, '0'))
    .join(':')
  return address === '00:00:00:00:00:00' ? null : address
}

async function windows(table: Table) {
  const scripts = {
    routes:
      'Get-NetRoute -PolicyStore ActiveStore | Select-Object @{n="destination";e={$_.DestinationPrefix}},@{n="gateway";e={$_.NextHop}},@{n="interface";e={$_.InterfaceIndex}},@{n="metric";e={$_.RouteMetric}}',
    neighbors:
      'Get-NetNeighbor | Select-Object @{n="address";e={$_.IPAddress}},@{n="mac";e={$_.LinkLayerAddress}},@{n="interface";e={$_.InterfaceIndex}},@{n="state";e={$_.State.ToString()}}',
    ports: String.raw`
      $ip = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
      foreach ($endpoint in $ip.GetActiveTcpListeners()) { [pscustomobject]@{protocol='tcp';port=$endpoint.Port} }
      foreach ($endpoint in $ip.GetActiveUdpListeners()) { [pscustomobject]@{protocol='udp';port=$endpoint.Port} }
    `
  }
  const file = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const output = await command(file, [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $items=@(" +
      scripts[table] +
      '); ConvertTo-Json -Compress -InputObject $items'
  ])
  const items: Entry[] = JSON.parse(output.replace(/^\uFEFF/, ''))
  if (table === 'neighbors') for (const item of items) item.mac = mac(String(item.mac))
  return items
}

async function linux(table: Exclude<Table, 'ports'>, family: Family): Promise<Entry[]> {
  const args = table === 'routes' ? ['route', 'show', 'table', 'all'] : ['neigh', 'show']
  const rows = JSON.parse(await command('ip', ['-j', '-' + family, ...args]))
  return rows.map((item: Record<string, unknown>) => {
    const device = label(item.dev)
    if (table === 'routes')
      return {
        destination: prefix(String(item.dst)),
        gateway: label(item.gateway),
        interface: device,
        metric: typeof item.metric === 'number' ? item.metric : null,
        table: label(String(item.table ?? 'main')),
        type: label(item.type ?? 'unicast')
      }
    return {
      address: label(item.dst),
      mac: mac(String(item.lladdr)),
      interface: device,
      state: label(Array.isArray(item.state) ? item.state.join(' ') : item.state)
    }
  })
}

function prefix(value: string) {
  return /^(?:default|[a-fA-F\d:.%]+(?:%\w+)?(?:\/\d{1,3})?)$/.test(value) && value.length <= 100
    ? value
    : null
}

async function macOS(table: Exclude<Table, 'ports'>, family: Family) {
  const rows: Entry[] = []
  if (table === 'routes') {
    const output = await command('/usr/sbin/netstat', [
      '-rn',
      '-f',
      family === 4 ? 'inet' : 'inet6'
    ])
    if (!/\bDestination\s+Gateway\s+Flags/.test(output)) throw new Error()
    for (const line of output.trim().split('\n')) {
      const [destination, gateway, flags, device] = line.trim().split(/\s+/)
      if (!device || !prefix(destination)) continue
      rows.push({
        destination,
        gateway: label(gateway) ?? (/^link#\d+$/.test(gateway) ? gateway : null),
        flags: label(flags),
        interface: label(device)
      })
    }
  } else {
    const output = await command(family === 4 ? '/usr/sbin/arp' : '/usr/sbin/ndp', ['-an'])
    for (const line of output.trim().split('\n')) {
      const parts =
        family === 4
          ? line.match(/\(([\d.]+)\) at (\S+) on (\S+)/)?.slice(1)
          : line.trim().split(/\s+/)
      if (!parts || isIP(parts[0]) !== family) continue
      rows.push({
        address: label(parts[0]),
        mac: mac(parts[1]),
        interface: label(parts[2]),
        state: family === 6 ? label(parts[4]) : null
      })
    }
    if (!rows.length && output.trim() && !/Neighbor\s+Linklayer/.test(output)) throw new Error()
  }
  return rows
}

async function sockets() {
  const darwin = process.platform === 'darwin'
  const output = darwin
    ? (
        await Promise.all(
          ['tcp', 'udp'].map((protocol) => command('/usr/sbin/netstat', ['-an', '-p', protocol]))
        )
      ).join('\n')
    : await command('ss', ['-H', '-lntu'])
  if (darwin && !/Local Address\s+Foreign Address/.test(output)) throw new Error()
  const rows: Entry[] = []
  for (const line of output.trim().split('\n')) {
    const parts = line.trim().split(/\s+/)
    const protocol = parts[0].slice(0, 3)
    if (protocol !== 'tcp' && protocol !== 'udp') continue
    if (darwin && (protocol === 'tcp' ? parts[5] !== 'LISTEN' : parts[4] !== '*.*')) continue
    const endpoint = parts[darwin ? 3 : 4]
    const separator = endpoint.lastIndexOf(darwin ? '.' : ':')
    const port = Number(endpoint.slice(separator + 1))
    if (separator < 1 || !Number.isInteger(port) || port < 1 || port > 65535) continue
    rows.push({ protocol, port })
  }
  if (!rows.length && output.trim() && !darwin) throw new Error()
  return rows
}

async function read(table: Table, family: Family) {
  if (process.platform === 'win32') return windows(table)
  if (!['linux', 'darwin'].includes(process.platform)) return null
  if (table === 'ports') return sockets()
  return process.platform === 'darwin' ? macOS(table, family) : linux(table, family)
}

export async function deviceTable(table: Table, family: Family = 4) {
  const shared = process.platform === 'win32' || table === 'ports'
  const key = shared ? table : table + family
  let sample = cache.get(key)
  if (!sample) {
    const pending = read(table, family).catch(() => null)
    sample = { time: Date.now(), pending }
    cache.set(key, sample)
    void pending.then(() => {
      setTimeout(() => cache.delete(key), 5000).unref()
    })
  }
  const rows = await sample.pending
  if (!rows || !shared || table === 'ports') return { sampledAt: sample.time, rows }
  return {
    sampledAt: sample.time,
    rows: rows.filter(
      (item) => isIP(String(item.address ?? item.destination).split('/')[0]) === family
    )
  }
}
