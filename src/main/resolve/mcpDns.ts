import { lookup, Resolver } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { z } from 'zod'
import { getRuntimeConfig } from '../core/factory'
import { mihomoConfig, mihomoQueryDns } from '../core/mihomoApi'

import { dnsObservation } from './mcpDnsHistory'

const excluded = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20]
] as const) {
  excluded.addSubnet(address, prefix, isIP(address) === 4 ? 'ipv4' : 'ipv6')
}

export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !excluded.check(address)
  return (
    isIP(address) === 6 &&
    /^[23][\da-f]{3}:/i.test(address) &&
    !address.includes('%') &&
    !excluded.check(address, 'ipv6')
  )
}

function validDomain(host: string): boolean {
  return (
    host.length <= 253 &&
    host.includes('.') &&
    !/(^|\.)(localhost|local|internal|lan|home|corp|arpa|onion|invalid|test|example|\d+)$/.test(
      host
    ) &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
}

export const dnsResponse = z.object({
  Status: z.number().int(),
  TC: z.boolean().optional(),
  Answer: z
    .array(
      z.object({
        name: z.string().max(255),
        type: z.number().int(),
        TTL: z.number().int(),
        data: z.string()
      })
    )
    .default([])
})

export const domainInput = z
  .string()
  .max(254)
  .regex(/^[\p{L}\p{N}.-]+$/u)

export function normalizeDomain(name: string) {
  if (!domainInput.safeParse(name).success) return
  const domain = domainToASCII(name).replace(/\.$/, '')
  return validDomain(domain) ? domain : undefined
}

type Answer = {
  addresses: string[]
  nonPublic: number
  possibleFakeIp: boolean
  onlyFakeIpCandidates?: boolean
  elapsedMs: number
  error?: string
  status?: number
  truncated?: boolean
}

// OS lookup cannot be cancelled. Keep completed observations when another source stalls.
export function bounded<T>(signal: AbortSignal, pending: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('timeout'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function measure(
  signal: AbortSignal,
  query: () => Promise<{ ips: string[]; status?: number }>
): Promise<Answer> {
  const start = performance.now()
  try {
    const { ips, status } = await bounded(signal, query())
    const unique = [
      ...new Set(
        ips.map((ip) =>
          isIP(ip) === 6 && !ip.includes('%')
            ? new URL('http://[' + ip + ']').hostname.slice(1, -1)
            : ip
        )
      )
    ]
    const addresses = unique.filter(publicAddress)
    return {
      addresses: addresses.slice(0, 32),
      nonPublic: unique.length - addresses.length,
      possibleFakeIp: unique.some((ip) => /^198\.1[89]\./.test(ip)),
      onlyFakeIpCandidates: unique.length > 0 && unique.every((ip) => /^198\.1[89]\./.test(ip)),
      truncated: addresses.length > 32,
      status,
      elapsedMs: Math.round(performance.now() - start)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return {
      addresses: [],
      nonPublic: 0,
      possibleFakeIp: false,
      elapsedMs: Math.round(performance.now() - start),
      error: signal.aborted
        ? '超时'
        : code &&
            ['ENODATA', 'ENOTFOUND', 'ETIMEOUT', 'EAI_AGAIN', 'ESERVFAIL', 'EREFUSED'].includes(
              code
            )
          ? code
          : '查询失败'
    }
  }
}

export function compareAnswers(left: Answer, right: Answer) {
  if (
    [left, right].some(
      (a) => a.error || a.status || a.truncated || a.nonPublic || !a.addresses.length
    )
  ) {
    return 'inconclusive'
  }
  const matches = left.addresses.filter((ip) => right.addresses.includes(ip)).length
  if (!matches) return 'disjoint'
  return matches === left.addresses.length && matches === right.addresses.length
    ? 'same'
    : 'overlap'
}

async function specifiedQuery(
  resolver: Resolver,
  domain: string,
  type: 'A' | 'AAAA',
  server: string,
  signal: AbortSignal,
  device?: string
) {
  const record = dnsObservation(domain, 'specified', type, server, device)
  let ttl: number | undefined
  const answer = await measure(signal, async () => {
    const rows =
      type === 'A'
        ? await resolver.resolve4(domain, { ttl: true })
        : await resolver.resolve6(domain, { ttl: true })
    if (rows.length) ttl = Math.min(...rows.map((row) => row.ttl))
    return { ips: rows.map((row) => row.address) }
  })
  await record(answer.addresses, answer.error, ttl)
  return answer
}

export async function compareDns(domain: string, signal: AbortSignal, server?: string) {
  if (server !== undefined && !publicAddress(server)) throw new Error()
  const resolver = server ? new Resolver({ tries: 1, timeout: 3000 }) : undefined
  if (server) resolver?.setServers([server])
  const cancel = () => resolver?.cancel()
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    // A trailing dot prevents OS search suffix expansion.
    const lookup = systemLookup(domain, signal)
    const system = measure(signal, async () => ({ ips: await lookup }))
    const families = await Promise.all(
      (['A', 'AAAA'] as const).map(async (type) => {
        const family = type === 'A' ? 4 : 6
        const core = measure(signal, async () => {
          const response = await observedQuery(domain, type, signal)
          if (response.TC) throw new Error()
          const ips = response.Status
            ? []
            : response.Answer.filter((record) => record.type === (family === 4 ? 1 : 28)).map(
                (record) => record.data
              )
          if (ips.some((ip) => isIP(ip) !== family)) throw new Error()
          return { ips, status: response.Status }
        })
        const custom =
          resolver && server ? specifiedQuery(resolver, domain, type, server, signal) : undefined
        const familyLookup = measure(signal, async () => ({
          ips: (await lookup).filter((ip) => isIP(ip) === family)
        }))
        const [local, kernel, specified] = await Promise.all([familyLookup, core, custom])
        return {
          type,
          kernel,
          specified,
          systemVsKernel: compareAnswers(local, kernel),
          ...(specified && {
            systemVsSpecified: compareAnswers(local, specified),
            kernelVsSpecified: compareAnswers(kernel, specified)
          })
        }
      })
    )
    const os = await system
    const kernel = { A: families[0].kernel, AAAA: families[1].kernel }
    const ip = kernel.A.addresses[0] ?? kernel.AAAA.addresses[0] ?? os.addresses[0]
    return {
      domain,
      system: os,
      kernel,
      ...(ip && { ip }),
      ...(server && {
        specified: { server, A: families[0].specified, AAAA: families[1].specified }
      }),
      comparison: families.map(
        ({ type, systemVsKernel, systemVsSpecified, kernelVsSpecified }) => ({
          type,
          systemVsKernel,
          systemVsSpecified,
          kernelVsSpecified
        })
      ),
      scope:
        '系统使用本机名称解析，内核使用 /dns/query，指定服务器使用独立 DNS 查询（53 端口，可能被重定向）。各项并发计时，含缓存与接口开销。仅显示公网地址，ip 优先取内核结果供规则匹配。地址差异可能来自 CDN、缓存或 Fake-IP。'
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function testDnsServers(
  domain: string,
  servers: string[],
  signal: AbortSignal,
  binding?: { device: string; address: string }
) {
  const results = await Promise.all(
    [...new Set(servers)].map(async (server) => {
      signal.throwIfAborted()
      if (!publicAddress(server)) throw new Error()
      const resolver = new Resolver({ tries: 1, timeout: 3000 })
      resolver.setServers([server])
      if (binding) {
        if (isIP(binding.address) !== isIP(server)) throw new Error()
        if (isIP(server) === 4) resolver.setLocalAddress(binding.address)
        else resolver.setLocalAddress('0.0.0.0', binding.address)
      }
      const cancel = () => resolver.cancel()
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const [A, AAAA] = await Promise.all(
          (['A', 'AAAA'] as const).map((type) =>
            specifiedQuery(resolver, domain, type, server, signal, binding?.device)
          )
        )
        return { server, A, AAAA }
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    })
  )
  return {
    domain,
    results,
    scope: '仅展示公网地址。查询发往指定 IP 的 53 端口，可能被系统或 TUN 重定向。'
  }
}

export async function diagnoseLeak(domain: string, signal: AbortSignal) {
  const [dns, core, runtime] = await Promise.all([
    compareDns(domain, signal),
    bounded(signal, mihomoConfig()).catch(() => null),
    bounded(signal, getRuntimeConfig()).catch(() => null)
  ])
  const clues: string[] = []
  if (dns.system.possibleFakeIp) clues.push('系统返回 198.18.0.0/15 地址，可能使用 Fake-IP。')
  if (dns.comparison.some((row) => ['disjoint', 'overlap'].includes(row.systemVsKernel))) {
    clues.push('系统与内核的公网地址集合有差异。')
  }
  if (core?.tun?.enable && !core.tun['dns-hijack']?.length)
    clues.push('TUN 已开启，未发现 DNS 劫持配置。')
  if (runtime?.dns?.enable === false) clues.push('运行配置关闭了内核 DNS。')
  const policy = describeDnsPolicy(domain, runtime?.dns)
  if (policy?.policy.candidates.length)
    clues.push('域名匹配 nameserver-policy 候选，可能使用专用解析路径。')
  if (policy?.fallback.serverCount && policy.fallback.domainMatch)
    clues.push('域名匹配 fallback-filter.domain，可能使用备用解析路径。')
  if (policy?.fakeIp.filterMatch)
    clues.push('域名匹配 Fake-IP 过滤条件，需结合过滤模式判断系统结果。')
  return {
    dns,
    inferredPolicy: policy,
    configuration: {
      tunEnabled: core?.tun?.enable ?? null,
      dnsHijackConfigured: core ? Boolean(core.tun?.['dns-hijack']?.length) : null,
      dnsEnabled: runtime?.dns?.enable ?? null,
      dnsMode: runtime?.dns?.['enhanced-mode'] ?? null,
      respectRules: runtime?.dns?.['respect-rules'] ?? null
    },
    clues,
    verdict: 'inconclusive',
    resolverObserved: false,
    limitations:
      '仅观测本机解析结果与配置，无法确认或排除泄露，也无法覆盖浏览器独立 DoH。需关联唯一测试域名的权威 DNS 日志或实际出站 DNS 流量，并核对预期解析路径。'
  }
}

export async function observedQuery(domain: string, type: string, signal: AbortSignal) {
  const record = dnsObservation(domain, 'kernel', type)
  try {
    const response = dnsResponse.parse(await bounded(signal, mihomoQueryDns(domain, type, signal)))
    const ttls = response.Answer.filter((r) => [1, 5, 28].includes(r.type)).map((r) => r.TTL)
    await record(
      response.Answer.filter((r) => r.type === 1 || r.type === 28).map((r) => r.data),
      response.Status ? 'RCODE ' + response.Status : response.TC ? '截断' : undefined,
      ttls.length ? Math.max(0, Math.min(...ttls)) : undefined
    )
    return response
  } catch (error) {
    await record([], signal.aborted ? '超时' : '查询失败')
    throw error
  }
}

export async function systemLookup(domain: string, signal: AbortSignal) {
  const record = dnsObservation(domain, 'system', 'A+AAAA')
  try {
    const ips = (await bounded(signal, lookup(domain.replace(/\.$/, '') + '.', { all: true }))).map(
      ({ address }) => address
    )
    await record(ips)
    return ips
  } catch (error) {
    await record([], signal.aborted ? '超时' : '查询失败')
    throw error
  }
}

export function matchesDomain(pattern: string, domain: string) {
  const key = pattern.toLowerCase()
  if (key.startsWith('+.')) return domain === key.slice(2) || domain.endsWith(key.slice(1))
  if (key.startsWith('.')) return domain.endsWith(key)
  const labels = domain.split('.')
  const parts = key.split('.')
  return (
    labels.length === parts.length &&
    parts.every((part, index) => part === '*' || part === labels[index])
  )
}

function transports(servers: string[] = []) {
  return [
    ...new Set(
      servers.map((server) => {
        const scheme = typeof server === 'string' ? server.split('://', 2) : []
        if (scheme.length === 1) return 'udp'
        return ['https', 'tls', 'quic', 'tcp', 'udp', 'system', 'dhcp', 'h3'].includes(scheme[0])
          ? scheme[0]
          : 'other'
      })
    )
  ]
}

function describeDnsPolicy(domain: string, dns?: MihomoDNSConfig) {
  const policies = Object.entries(dns?.['nameserver-policy'] ?? {})
  const candidates = policies.filter(([key]) => matchesDomain(key, domain))
  const filter = dns?.['fallback-filter']
  const domains = Array.isArray(filter?.domain) ? filter.domain : []
  const patterns = Array.isArray(dns?.['fake-ip-filter']) ? dns['fake-ip-filter'] : []
  const mode: string = dns?.['fake-ip-filter-mode'] ?? 'blacklist'
  const filterMatch = patterns.some(
    (pattern) => typeof pattern === 'string' && matchesDomain(pattern, domain)
  )
  const unresolved = patterns.filter(
    (pattern) => typeof pattern !== 'string' || /[:,]/.test(pattern)
  ).length
  const enabled = dns?.['enhanced-mode'] === 'fake-ip' && dns.enable !== false
  let predictedFakeIp: boolean | null = null
  if (!enabled) predictedFakeIp = false
  else if (filterMatch || !unresolved) {
    if (mode === 'whitelist') predictedFakeIp = filterMatch
    if (mode === 'blacklist') predictedFakeIp = !filterMatch
  }
  return dns
    ? {
        enabled: dns.enable,
        mode: dns['enhanced-mode'],
        respectRules: dns['respect-rules'],
        nameservers: dns.nameserver?.length ?? 0,
        transports: transports(dns.nameserver),
        fakeIp: {
          enabled,
          mode,
          filterMatch,
          unresolved,
          predictedFakeIp
        },
        policy: {
          count: policies.length,
          candidates: candidates.slice(0, 16).map(([pattern, servers]) => ({
            pattern,
            transports: transports(Array.isArray(servers) ? servers : [servers]),
            serverCount: Array.isArray(servers) ? servers.length : 1
          })),
          unresolved: policies.filter(([key]) => key.includes(':') || key.includes(',')).length
        },
        fallback: {
          serverCount: dns.fallback?.length ?? 0,
          transports: transports(dns.fallback),
          domainMatch: domains.some(
            (pattern) => typeof pattern === 'string' && matchesDomain(pattern, domain)
          ),
          geoip: typeof filter?.geoip === 'boolean' ? filter.geoip : null,
          ipcidrCount: Array.isArray(filter?.ipcidr) ? filter.ipcidr.length : 0,
          geositeCount: Array.isArray(filter?.geosite) ? filter.geosite.length : 0
        }
      }
    : null
}

export async function explainDnsPolicy(domain: string, signal: AbortSignal) {
  const runtime = await bounded(signal, getRuntimeConfig()).catch(() => null)
  return {
    domain,
    configuration: describeDnsPolicy(domain, runtime?.dns),
    actualUpstream: null,
    fallbackUsed: null,
    scope: '策略只匹配可判断的域名模式，规则集、GeoSite、缓存和上游选择无法由 /dns/query 证实。'
  }
}

export async function traceDns(domain: string, signal: AbortSignal) {
  const [observed, policy] = await Promise.all([
    compareDns(domain, signal),
    explainDnsPolicy(domain, signal)
  ])
  const config = policy.configuration
  return {
    ...policy,
    observed,
    sources: { system: 'OS lookup', kernel: 'mihomo /dns/query', configuration: 'runtime config' },
    stages: [
      {
        stage: 'system',
        evidence: 'measured',
        elapsedMs: observed.system.elapsedMs,
        error: observed.system.error
      },
      {
        stage: 'kernel',
        evidence: 'measured',
        queries: (['A', 'AAAA'] as const).map((type) => {
          const { elapsedMs, status, error } = observed.kernel[type]
          return { type, elapsedMs, status, error }
        })
      },
      {
        stage: 'nameserver-policy',
        evidence: 'inferred',
        matches: config?.policy.candidates.length ?? null
      },
      {
        stage: 'fallback',
        evidence: 'inferred',
        domainMatch: config?.fallback.domainMatch ?? null,
        used: null
      },
      {
        stage: 'fake-ip',
        evidence: 'inferred',
        predicted: config?.fakeIp.predictedFakeIp ?? null,
        possibleSystemFakeIp: observed.system.possibleFakeIp
      }
    ],
    scope: '系统与内核并发实测，阶段按分析顺序列出。' + policy.scope
  }
}
