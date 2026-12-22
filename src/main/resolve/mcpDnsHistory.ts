import { AsyncLocalStorage } from 'node:async_hooks'
import { BlockList, isIP } from 'node:net'
import { getRuntimeConfig } from '../core/factory'

type Source = 'system' | 'kernel' | 'specified'
type Observation = {
  time: number
  domain: string
  source: Source
  type: string
  elapsedMs: number
  error?: string
  addresses: string[]
  server?: string
  interface?: string
  ttlSeconds?: number
  mappings: string[]
}
type ClientHistory = {
  id: string
  rows: Observation[]
  exits: Map<string, string>
  changes: { time: number; fields: string[]; before: string; after: string }[]
}
const context = new AsyncLocalStorage<ClientHistory | undefined>()
const clients = new Map<string, ClientHistory>()
let authorized: Set<string> | undefined
const retention = 30 * 60000
let cleanup: NodeJS.Timeout | undefined

export function withDnsClient<T>(id: string, run: () => T): T {
  if (!cleanup || (authorized && !authorized.has(id))) return context.run(undefined, run)
  let client = clients.get(id)
  if (!client) {
    client = { id, rows: [], exits: new Map(), changes: [] }
    clients.set(id, client)
  }
  return context.run(client, run)
}

export function recordExit(mode: string, family: 4 | 6, ip: string) {
  const client = context.getStore()
  if (!client || clients.get(client.id) !== client || isIP(ip) !== family) return
  const key = mode + 'IPv' + family
  const before = client.exits.get(key)
  if (before && before !== ip) {
    client.changes.push({ time: Date.now(), fields: [key], before, after: ip })
    if (client.changes.length > 100) client.changes.shift()
  }
  client.exits.set(key, ip)
}

export function exitChanges() {
  const client = context.getStore()
  return client && clients.get(client.id) === client ? client.changes : []
}

export function pruneDnsClients(activeIds: Set<string>): void {
  authorized = new Set(activeIds)
  for (const [id, client] of clients) {
    if (activeIds.has(id)) continue
    client.rows.length = 0
    clients.delete(id)
  }
}

function prune(rows: Observation[]) {
  const cutoff = Date.now() - retention
  while (rows.length && rows[0].time < cutoff) rows.shift()
}

function currentRows() {
  const client = context.getStore()
  if (!client || clients.get(client.id) !== client) return []
  prune(client.rows)
  return client.rows
}

export function setDnsHistoryEnabled(enabled: boolean) {
  if (enabled === !!cleanup) return
  if (enabled) {
    cleanup = setInterval(() => {
      for (const client of clients.values()) prune(client.rows)
    }, 60000).unref()
  } else {
    clearInterval(cleanup)
    cleanup = undefined
    for (const client of clients.values()) client.rows.length = 0
    clients.clear()
  }
}

function inRange(ip: string, range: string) {
  const [network, prefix] = range.split('/')
  const version = isIP(network)
  if (!version || version !== isIP(ip) || !/^\d+$/.test(prefix)) return false
  const family = version === 4 ? 'ipv4' : 'ipv6'
  const block = new BlockList()
  block.addSubnet(network, Number(prefix), family)
  return block.check(ip, family)
}

export function dnsObservation(
  domain: string,
  source: Source,
  type: string,
  server?: string,
  device?: string
) {
  const client = context.getStore()
  const start = performance.now()
  return async (ips: string[], error?: string, ttlSeconds?: number) => {
    // Reauthorizing the same ID creates a new history. Late results belong to the old one.
    if (!client || clients.get(client.id) !== client) return
    const buffer = client.rows
    const row: Observation = {
      domain,
      source,
      type,
      time: Date.now(),
      elapsedMs: Math.round(performance.now() - start),
      error,
      server,
      interface: device,
      ttlSeconds,
      addresses: error ? [] : [...new Set(ips.filter((ip) => isIP(ip)))].slice(0, 32),
      mappings: []
    }
    buffer.push(row)
    if (buffer.length > 500) buffer.shift()
    if (error || source !== 'system' || !ips.length) return
    try {
      const { dns } = await getRuntimeConfig()
      if (dns?.enable && dns['enhanced-mode'] === 'fake-ip' && clients.get(client.id) === client) {
        row.mappings = ips
          .slice(0, 32)
          .filter((ip) =>
            inRange(
              ip,
              isIP(ip) === 4
                ? (dns['fake-ip-range'] ?? '198.18.0.1/16')
                : (dns['fake-ip-range6'] ?? '')
            )
          )
      }
    } catch {
      /* Unavailable configuration cannot substantiate a mapping. */
    }
  }
}

export function observedCache(
  fake: boolean,
  domain: string | undefined,
  limit: number,
  offset: number
) {
  const seen = new Set<string>()
  const entries: Omit<Observation, 'mappings'>[] = []
  for (const row of currentRows().slice().reverse()) {
    if (row.error || (domain && row.domain !== domain)) continue
    const key = JSON.stringify([row.domain, row.source, row.type, row.server, row.interface])
    if (seen.has(key)) continue
    seen.add(key)
    const { mappings, addresses, ...info } = row
    const ips = fake ? mappings : addresses
    if (ips.length) entries.push({ ...info, addresses: ips })
  }
  return {
    entries: entries.slice(offset, offset + limit).map((entry) =>
      fake
        ? {
            ...entry,
            lastObservedAt: entry.time,
            basis: 'system-address-in-configured-fake-ip-range',
            inferred: true
          }
        : entry
    ),
    total: entries.length,
    nextOffset: offset + limit < entries.length ? offset + limit : null,
    scope:
      '仅含授权期间最近 30 分钟、500 次 MCP 解析中每个来源和记录类型的最新成功观测，可能过期。Fake-IP 仅按当时系统解析和内核地址池推断。'
  }
}

export function cacheDetail(domain: string | undefined, limit: number, offset: number) {
  const cache = observedCache(false, domain, limit, offset)
  const now = Date.now()
  return {
    ...cache,
    entries: cache.entries.map((row) => {
      const expiresAt = row.ttlSeconds === undefined ? null : row.time + row.ttlSeconds * 1000
      return {
        ...row,
        observedAt: row.time,
        ageMs: now - row.time,
        ttlSeconds: row.ttlSeconds ?? null,
        expiresAt,
        remainingSeconds:
          expiresAt === null ? null : Math.max(0, Math.ceil((expiresAt - now) / 1000)),
        freshness: expiresAt === null ? 'unknown' : expiresAt <= now ? 'expired' : 'within-ttl',
        confidence: expiresAt !== null && expiresAt > now ? 'ttl-estimate' : 'historical-only'
      }
    }),
    cacheHit: null,
    scope:
      cache.scope + ' 寿命按回答最短 TTL 估算。系统查询缺少 TTL，无法确认内核缓存命中或当前内容。'
  }
}

function samples(minutes: number, domain?: string) {
  const cutoff = Date.now() - minutes * 60000
  return currentRows().filter((row) => row.time >= cutoff && (!domain || domain === row.domain))
}

function latency(rows: Observation[]) {
  const times = rows.map((row) => row.elapsedMs).sort((a, b) => a - b)
  const count = times.length
  return {
    count,
    averageMs: count ? Math.round((times.reduce((a, b) => a + b, 0) / count) * 100) / 100 : null,
    medianMs: count
      ? (times[Math.floor((count - 1) / 2)] + times[Math.floor(count / 2)]) / 2
      : null,
    p95Ms: times[Math.ceil(count * 0.95) - 1] ?? null
  }
}

export function lookupTimes(minutes: number, domain?: string) {
  const rows = samples(minutes, domain)
  return {
    minutes,
    domain,
    ...latency(rows),
    sources: sourceStats(rows),
    scope: '本客户端最近 500 次 MCP 实测，包含失败、缓存和接口耗时。系统 A+AAAA 合计一次。'
  }
}

export function serverHealth(minutes: number, domain?: string) {
  const groups = new Map<string, Observation[]>()
  for (const row of samples(minutes, domain)) {
    if (row.source !== 'specified' || !row.server) continue
    const rows = groups.get(row.server) ?? []
    rows.push(row)
    groups.set(row.server, rows)
  }
  const servers = Array.from(groups, ([server, rows]) => {
    const successes = rows.filter((row) => !row.error)
    const timeouts = rows.filter((row) => row.error === '超时' || row.error === 'ETIMEOUT').length
    return {
      server,
      count: rows.length,
      successes: successes.length,
      successRate: successes.length / rows.length,
      timeouts,
      timeoutRate: timeouts / rows.length,
      latency: latency(successes)
    }
  }).sort(
    (a, b) =>
      b.successRate - a.successRate ||
      a.timeoutRate - b.timeoutRate ||
      (a.latency.averageMs ?? Infinity) - (b.latency.averageMs ?? Infinity)
  )
  return {
    minutes,
    domain,
    servers: servers.map((item, index) => ({ ...item, rank: index + 1 })),
    scope:
      '本客户端最近 500 次 MCP 观测中的指定服务器查询，按成功率降序、超时率和成功延迟升序。A/AAAA 分开计次，ENODATA 计为解析失败，可能受域名和重定向影响。'
  }
}

function sourceStats(rows: Observation[]) {
  return (['system', 'kernel', 'specified'] as const).map((source) => {
    const items = rows.filter((row) => row.source === source)
    return { source, ...latency(items), failures: items.filter((row) => row.error).length }
  })
}

export function dnsStatistics(minutes: number) {
  const rows = samples(minutes)
  const failures = rows.filter((r) => r.error)
  return {
    minutes,
    count: rows.length,
    failures: failures.length,
    sources: sourceStats(rows),
    recentFailures: failures
      .slice(-20)
      .reverse()
      .map(({ domain, time, source, type, elapsedMs, error }) => ({
        domain,
        time,
        source,
        type,
        elapsedMs,
        error
      })),
    scope: '仅限明细授权期间 MCP 实测的解析，最多保留 30 分钟、500 次，含缓存及接口耗时。'
  }
}

export function fakeIpLookup(ip?: string, domain?: string) {
  const observations = currentRows()
    .slice()
    .reverse()
    .flatMap((row) =>
      row.mappings
        .filter((value) => (!ip || ip === value) && (!domain || domain === row.domain))
        .map((value) => ({
          ip: value,
          domain: row.domain,
          time: row.time,
          source: row.source,
          type: row.type
        }))
    )
    .slice(0, 32)
  return {
    observations,
    lastObservedAt: observations[0]?.time ?? null,
    basis: 'system-address-in-configured-fake-ip-range',
    inferred: true,
    scope:
      '仅返回系统实际解析到、且落在当时内核 Fake-IP 配置范围内的地址。历史结果可能已过期，无法确认当前内核缓存。'
  }
}
