import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { getCachedMihomoLogs } from '../utils/log'
import { deviceTable } from './mcpDeviceTables'
import { matchesDomain } from './mcpDns'
import { systemDnsConfig } from './mcpDnsSystem'

export function fallbackHistory(minutes: number, limit: number) {
  const now = Date.now()
  const logs = getCachedMihomoLogs().filter(
    (row) => row.timestamp >= now - minutes * 60000 && row.timestamp <= now
  )
  // Ignore candidate queries, filter hits and failed fallback attempts.
  const confirmed = logs.filter(({ payload }) => {
    if (payload.length > 1024) return false
    return /^\[DNS\]\s+(?:fallback (?:answer |response )?(?:used|selected)|(?:used|selected) fallback(?: answer| response)?|fallbackUsed=true)(?: for [\w.-]+)?\.?$/i.test(
      payload.trim()
    )
  })
  return {
    minutes,
    scanned: logs.length,
    oldestAvailable: logs[0]?.timestamp ?? null,
    confirmed: confirmed.length,
    status: confirmed.length ? 'observed' : 'unknown',
    events: confirmed
      .slice(-limit)
      .reverse()
      .map(({ timestamp, seq }) => ({ timestamp, seq, fallbackUsed: true })),
    scope:
      '仅统计内核日志缓存中明确确认选用 fallback 的记录。日志级别、版本和缓存窗口可能导致缺失，零条表示缺少确认记录。'
  }
}

export function policyCoverage(dns: MihomoDNSConfig, domains: string[]) {
  const keys = Object.keys(dns['nameserver-policy'] ?? {})
  const direct = keys.filter((key) => !/[,:]/.test(key))
  const unresolved = keys.length - direct.length
  const samples = domains.map((domain) => {
    const candidates = direct.filter((key) => matchesDomain(key, domain)).length
    return {
      domain,
      candidates,
      status: candidates ? 'matched' : unresolved ? 'unknown' : 'unmatched'
    }
  })
  const matched = samples.filter((row) => row.candidates).length
  return {
    enabled: dns.enable ?? null,
    policies: keys.length,
    unresolved,
    samples,
    matched,
    unknown: samples.filter((row) => row.status === 'unknown').length,
    matchedFraction: matched / domains.length,
    scope:
      '按输入域名去重统计 nameserver-policy 静态匹配。规则集和 GeoSite 等复合条件未展开，无法确认上游选择。'
  }
}

function endpoint(value: string) {
  if (typeof value !== 'string') return null
  if (/^system(?::\/\/.*)?$/i.test(value)) return { host: 'system', port: 53, kind: 'system' }
  if (/^(?:dhcp|rcode):\/\//i.test(value)) return null
  const raw = value.split('#')[0]
  if (isIP(raw)) return { host: raw, port: 53, kind: 'ip' }
  try {
    const url = new URL(raw.includes('://') ? raw : 'udp://' + raw)
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const ports: Record<string, number> = {
      'udp:': 53,
      'tcp:': 53,
      'https:': 443,
      'h3:': 443,
      'tls:': 853,
      'quic:': 853
    }
    if (!host || !ports[url.protocol]) return null
    return { host, port: Number(url.port || ports[url.protocol]), kind: isIP(host) ? 'ip' : 'name' }
  } catch {
    return null
  }
}

function upstreams(dns: MihomoDNSConfig) {
  const groups = {
    bootstrap: dns['default-nameserver'],
    main: dns.nameserver,
    fallback: dns.fallback,
    proxy: dns['proxy-server-nameserver'],
    direct: dns['direct-nameserver'],
    policy: Object.values(dns['nameserver-policy'] ?? {}).flat(),
    proxyPolicy: Object.values(dns['proxy-server-nameserver-policy'] ?? {}).flat()
  }
  return Object.entries(groups).flatMap(([group, values]) =>
    Array.isArray(values) ? values.map((value) => ({ group, target: endpoint(value) })) : []
  )
}

export function bootstrap(dns: MihomoDNSConfig) {
  const rows = upstreams(dns)
  const seeds = rows.filter((row) => row.group === 'bootstrap')
  const requiresLookup = rows.filter(
    (row) => row.group !== 'bootstrap' && row.target?.kind === 'name'
  )
  const literalSeeds = seeds.filter((row) => row.target?.kind === 'ip').length
  const clues: string[] = []
  if (seeds.some((row) => row.target?.kind === 'name'))
    clues.push('default-nameserver 含需先解析的域名。')
  if (requiresLookup.length && !literalSeeds)
    clues.push('上游含域名，未发现显式 IP 引导服务器，需核对内核默认值和系统解析。')
  if (dns['respect-rules'] && !dns['proxy-server-nameserver']?.length)
    clues.push('启用 respect-rules，未显式指定代理节点域名解析服务器。')
  return {
    enabled: dns.enable ?? null,
    seeds: seeds.length,
    literalSeeds,
    requiresLookup: requiresLookup.length,
    dependentGroups: [...new Set(requiresLookup.map((row) => row.group))],
    unresolved: rows.filter((row) => !row.target).length,
    clues,
    scope: '运行配置依赖分析，未测试引导服务器可达性。'
  }
}

export async function dnsLoop(config: MihomoConfig) {
  const dns = config.dns!
  const listen = dns.listen?.replace(/^:(\d+)$/, '0.0.0.0:$1')
  const listener = listen ? endpoint(listen) : null
  const local = new Set(
    Object.values(networkInterfaces()).flatMap((rows) => rows?.map((row) => row.address) ?? [])
  )
  const snapshot = await systemDnsConfig()
  const system = [
    ...snapshot.system,
    ...(snapshot.interfaces ?? []).flatMap((row) => row.servers.map((s) => s.address))
  ]
  function pointsBack(host: string | null, port: number) {
    if (!listener || !host || listener.port !== port) return false
    if (host === listener.host) return true
    if (host === 'localhost') return ['0.0.0.0', '127.0.0.1', '::', '::1'].includes(listener.host)
    const wildcard = listener.host === '0.0.0.0' || listener.host === '::'
    return (
      wildcard &&
      isIP(host) === isIP(listener.host) &&
      (local.has(host) || host.startsWith('127.') || host === '::1')
    )
  }
  const rows = upstreams(dns)
  const direct = rows.filter(
    ({ target }) => target && target.kind !== 'system' && pointsBack(target.host, target.port)
  )
  const viaSystem =
    rows.some((row) => row.target?.kind === 'system') && system.some((ip) => pointsBack(ip, 53))
  const hijack = !!config.tun?.enable && !!config.tun['dns-hijack']?.length
  const clues: string[] = []
  if (direct.length) clues.push('上游地址与内核 DNS 监听端点重合。')
  if (viaSystem) clues.push('系统 DNS 指向内核监听端点，且上游引用系统解析。')
  if (hijack && rows.some((row) => row.target?.port === 53))
    clues.push('TUN 配置了 DNS 重定向，需核对 53 端口上游的绕行规则。')
  return {
    enabled: dns.enable ?? null,
    listenerKnown: !!listener,
    systemInterfacesAvailable: snapshot.available,
    directGroups: [...new Set(direct.map((row) => row.group))],
    viaSystem,
    hijack,
    clues,
    confirmed: null,
    scope: '仅检查配置依赖和地址重合，无法确认实际递归。'
  }
}

function subnet(cidr: string) {
  const [address, prefix, extra] = cidr.split('/')
  if (extra !== undefined) return null
  const version = isIP(address)
  const bits = Number(prefix)
  if (!version || !/^\d+$/.test(prefix) || bits > (version === 4 ? 32 : 128)) return null
  const type = version === 4 ? 'ipv4' : 'ipv6'
  const list = new BlockList()
  list.addSubnet(address, bits, type)
  return {
    address,
    bits,
    version,
    contains: (ip: string) => isIP(ip) === version && list.check(ip, type)
  }
}

export async function fakeConflicts(config: MihomoConfig) {
  const dns = config.dns!
  const links = Object.entries(networkInterfaces())
  const ranges = await Promise.all(
    ([4, 6] as const).map(async (family) => {
      const configured = family === 4 ? dns['fake-ip-range'] : dns['fake-ip-range6']
      const range = subnet(configured ?? (family === 4 ? '198.18.0.1/16' : ''))
      if (!range || range.version !== family) return { family, available: false }
      const { rows, sampledAt } = await deviceTable('routes', family)
      const overlaps = (cidr: string) => {
        const other = subnet(cidr)
        return other && (range.contains(other.address) || other.contains(range.address))
      }
      const interfaces = links
        .filter(([, items]) => items?.some((row) => row.cidr && overlaps(row.cidr)))
        .map(([name]) => ({ interface: name, tun: name === config.tun?.device }))
      const routes: { interface: string | number | null; prefix: number; tun: boolean | null }[] =
        []
      let unsupported = 0
      for (const row of rows ?? []) {
        const value = String(row.destination)
        if (value === 'default' || value.endsWith('/0')) continue
        const cidr = value.includes('/') ? value : value + '/' + (family === 4 ? 32 : 128)
        const match = overlaps(cidr)
        if (match === null) unsupported++
        if (match)
          routes.push({
            interface: row.interface,
            prefix: Number(cidr.split('/')[1]),
            tun:
              typeof row.interface === 'string' && config.tun?.device
                ? row.interface === config.tun.device
                : null
          })
      }
      return {
        family,
        available: true,
        defaultRange: !configured,
        prefix: range.bits,
        interfaces: interfaces.slice(0, 32),
        sampledAt,
        routesAvailable: rows !== null,
        unsupported,
        routeCount: routes.length,
        routes: routes.slice(0, 32)
      }
    })
  )
  return {
    enabled: dns.enable === true && dns['enhanced-mode'] === 'fake-ip',
    ranges,
    scope:
      '检查 Fake-IP 与网卡子网、非默认路由的双向覆盖。TUN 路由重合可能符合预期，缺失的地址池或路由表无法判断。'
  }
}
