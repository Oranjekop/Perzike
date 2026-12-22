import { randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { dataDir } from '../utils/dirs'
import { deviceTable, mac } from './mcpDeviceTables'

export function ip(value?: string | null) {
  if (typeof value !== 'string' || value.includes('%')) return ''
  const family = isIP(value)
  if (family === 6) return new URL('http://[' + value + ']/').hostname.slice(1, -1)
  return family === 4 ? value : ''
}

export const aliasSchema = z
  .string()
  .trim()
  .max(64)
  .regex(/^[^\p{C}\p{Zl}\p{Zp}]*$/u)
const stored = z
  .array(z.tuple([z.string().refine((value) => ip(value) === value && !!value), aliasSchema]))
  .max(1000)

function aliasFile(owner: string) {
  const id = z.union([z.literal('local'), z.string().uuid()]).parse(owner)
  return join(dataDir(), 'mcp-device-aliases-' + id + '.json')
}

export async function aliases(owner: string) {
  const data = await readFile(aliasFile(owner), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]'
    throw error
  })
  return new Map(stored.parse(JSON.parse(data)))
}

export async function saveAlias(
  owner: string,
  address: string,
  alias: string,
  authorized: () => boolean
) {
  const entries = await aliases(owner)
  if (alias) entries.set(address, alias)
  else entries.delete(address)
  const file = aliasFile(owner)
  const temporary = file + '.' + randomUUID()
  await writeFile(temporary, JSON.stringify(stored.parse([...entries])), {
    mode: 0o600,
    flag: 'wx'
  })
  try {
    if (!authorized()) throw new Error('授权已变更')
    await rename(temporary, file)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

async function hostsName(address: string) {
  const file =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
      : '/etc/hosts'
  const content = await readFile(file, 'utf8').catch(() => '')
  for (const line of content.split('\n')) {
    const [key, name] = line.split('#', 1)[0].trim().split(/\s+/, 2)
    if (ip(key) === address && name && /^[\p{L}\p{N}._-]{1,253}$/u.test(name)) return name
  }
  return null
}

export async function identities(families: Set<number>) {
  const tables = await Promise.all(
    [...families].map((family) => deviceTable('neighbors', family === 6 ? 6 : 4))
  )
  const neighbors = new Map<string, Set<string>>()
  for (const table of tables) {
    for (const row of table.rows ?? []) {
      const address = ip(String(row.address))
      const value = mac(String(row.mac))
      if (!address || !value || parseInt(value.slice(0, 2), 16) & 1) continue
      const values = neighbors.get(address) ?? new Set<string>()
      values.add(value)
      neighbors.set(address, values)
    }
  }
  const local = new Map<string, string | null>()
  for (const entries of Object.values(networkInterfaces())) {
    for (const item of entries ?? []) local.set(ip(item.address), mac(item.mac))
  }
  return {
    available: tables.every((table) => table.rows !== null),
    lookup(address: string) {
      const values = neighbors.get(address)
      if (local.has(address)) return local.get(address) ?? null
      return values?.size === 1 ? [...values][0] : null
    },
    async name(address: string) {
      return local.has(address) ? hostname() : hostsName(address)
    }
  }
}

type Addresses = Map<string, string | null>
type Change = {
  type: 'new' | 'offline' | 'address_changed'
  device: string
  previousDevice?: string
}
const baselines = new Map<
  string,
  { time: number; addresses: Addresses; changes: Change[]; previousAt: number | null }
>()

export function clearDeviceBaselines(): void {
  baselines.clear()
}

function uniqueMacs(addresses: Addresses) {
  const result = new Map<string, string | null>()
  for (const [address, value] of addresses) {
    if (value) result.set(value, result.has(value) ? null : address)
  }
  return result
}

export function deviceChanges(
  owner: string,
  addresses: Addresses | null,
  offset: number,
  limit: number
) {
  let baseline = baselines.get(owner)
  if (baseline && Date.now() - baseline.time > 1800000) {
    baselines.delete(owner)
    baseline = undefined
  }
  if (addresses) {
    const changes: Change[] = []
    if (baseline) {
      const before = uniqueMacs(baseline.addresses)
      const after = uniqueMacs(addresses)
      const moved = new Set<string>()
      for (const [device, value] of addresses) {
        const previousDevice = value && before.get(value)
        if (
          previousDevice &&
          previousDevice !== device &&
          value &&
          after.get(value) === device &&
          !addresses.has(previousDevice) &&
          !baseline.addresses.has(device)
        ) {
          changes.push({ type: 'address_changed', device, previousDevice })
          moved.add(previousDevice)
        } else if (!baseline.addresses.has(device)) changes.push({ type: 'new', device })
      }
      for (const device of baseline.addresses.keys()) {
        if (!addresses.has(device) && !moved.has(device)) changes.push({ type: 'offline', device })
      }
    }
    baseline = { time: Date.now(), addresses, changes, previousAt: baseline?.time ?? null }
    baselines.delete(owner)
    if (baselines.size >= 33) baselines.delete(baselines.keys().next().value!)
    baselines.set(owner, baseline)
  }
  return {
    sampledAt: baseline?.time ?? null,
    previousAt: baseline?.previousAt ?? null,
    total: baseline?.changes.length ?? null,
    changes: baseline?.changes.slice(offset, offset + limit) ?? null
  }
}
