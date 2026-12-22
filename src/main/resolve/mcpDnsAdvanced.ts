import { createConnection, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import {
  bounded,
  compareAnswers,
  compareDns,
  domainInput,
  explainDnsPolicy,
  normalizeDomain,
  observedQuery,
  publicAddress,
  testDnsServers
} from './mcpDns'
import { cacheDetail, lookupTimes, serverHealth } from './mcpDnsHistory'
import { geoip } from './mcpNetwork'
import { runProbe } from './mcpProbe'

const domain = domainInput
  .refine((value) => Boolean(normalizeDomain(value)), '请输入有效的公网域名。')
  .transform((value) => normalizeDomain(value)!)
const server = z
  .string()
  .max(45)
  .refine(publicAddress, '仅支持公网 DNS IP')
  .transform((ip) => (isIP(ip) === 6 ? new URL('http://[' + ip + ']').hostname.slice(1, -1) : ip))
const timeoutMs = z.number().int().min(1000).max(15000).default(8000)
const passive = { readOnlyHint: true, openWorldHint: false }
const active = { ...passive, openWorldHint: true }
const types: Record<number, string> = {
  1: 'A',
  2: 'NS',
  5: 'CNAME',
  6: 'SOA',
  12: 'PTR',
  15: 'MX',
  16: 'TXT',
  28: 'AAAA',
  33: 'SRV',
  64: 'SVCB',
  65: 'HTTPS',
  257: 'CAA'
}

async function recordDetail(domain: string, type: string, signal: AbortSignal) {
  const start = performance.now()
  const { Status, TC, Answer } = await observedQuery(domain, type, signal)
  const records = Answer.slice(0, 32).map(({ name, type, TTL, data }) => ({
    name,
    type: types[type] ?? 'TYPE' + type,
    typeCode: type,
    ttlSeconds: TTL,
    data: data.slice(0, 512)
  }))
  return {
    domain,
    type,
    source: 'mihomo /dns/query',
    elapsedMs: Math.round(performance.now() - start),
    status: Status,
    records,
    cnames: records
      .filter((row) => row.typeCode === 5)
      .map((row) => ({ from: row.name, to: row.data, ttlSeconds: row.ttlSeconds })),
    truncated: !!TC || Answer.length > 32 || Answer.some((row) => row.data.length > 512)
  }
}

async function compareServers(domain: string, servers: string[], signal: AbortSignal) {
  const data = await testDnsServers(domain, servers, signal)
  const comparison = data.results.flatMap((left, index) =>
    data.results.slice(index + 1).map((right) => ({
      left: left.server,
      right: right.server,
      A: compareAnswers(left.A, right.A),
      AAAA: compareAnswers(left.AAAA, right.AAAA)
    }))
  )
  return { ...data, comparison }
}

async function consistency(domain: string, signal: AbortSignal, server?: string) {
  const dns = await compareDns(domain, signal, server)
  const addresses = [
    ...new Set([
      ...dns.system.addresses,
      ...dns.kernel.A.addresses,
      ...dns.kernel.AAAA.addresses,
      ...(dns.specified?.A?.addresses ?? []),
      ...(dns.specified?.AAAA?.addresses ?? [])
    ])
  ]
  const regions = await bounded(
    signal,
    Promise.all(
      addresses.slice(0, 16).map(async (ip) => {
        const location = await geoip(ip).catch(() => null)
        return { ip, countryCode: location?.countryCode ?? null, asn: location?.asn ?? null }
      })
    )
  ).catch(() => [])
  const analysis = dns.comparison.map((row) => {
    const family = row.type === 'A' ? 4 : 6
    const located = regions.filter((r) => isIP(r.ip) === family && r.countryCode)
    const countries = [...new Set(located.map((r) => r.countryCode))]
    const complete =
      located.length > 0 && located.length === addresses.filter((ip) => isIP(ip) === family).length
    const comparisons = [row.systemVsKernel, row.systemVsSpecified, row.kernelVsSpecified]
    return {
      type: row.type,
      countries,
      regionDifference: countries.length > 1 ? true : complete ? false : null,
      disjoint: comparisons.includes('disjoint'),
      partialOverlap: comparisons.includes('overlap'),
      inconclusive: comparisons.includes('inconclusive')
    }
  })
  return {
    dns,
    regions,
    analysis,
    regionsTruncated: addresses.length > regions.length,
    scope:
      '地域由本地数据库推断，最多查询 16 个公网地址。同族地址无交集或跨地区可能由 CDN、缓存、分流导致，无法证明污染。'
  }
}

async function ipv6Dns(domain: string, signal: AbortSignal, isAuthorized: () => boolean) {
  const dns = await compareDns(domain, signal)
  const system = dns.system.addresses.filter((ip) => isIP(ip) === 6)
  const kernel = dns.kernel.AAAA
  const ip = kernel.addresses[0] ?? system[0]
  const result = {
    domain,
    system: { addresses: system, error: dns.system.error },
    kernel,
    comparison: dns.comparison.find((row) => row.type === 'AAAA'),
    scope:
      '仅向内核或系统返回的首个公网 IPv6 地址实测 TCP 443，可能经过 TUN。连接失败也可能是目标端口受限。'
  }
  const blocked =
    kernel.nonPublic ||
    dns.kernel.A.nonPublic ||
    (dns.system.nonPublic && !dns.system.onlyFakeIpCandidates)
  if (!ip || blocked || signal.aborted || !isAuthorized()) {
    return {
      ...result,
      reachability: {
        tested: false,
        reason: signal.aborted ? 'timeout' : !ip ? 'no-public-aaaa' : 'unsafe-or-unauthorized'
      }
    }
  }
  const start = performance.now()
  const status = await new Promise<string>((resolve) => {
    const socket = createConnection({ host: ip, port: 443, family: 6, signal })
    socket.once('connect', () => {
      resolve('connected')
      socket.destroy()
    })
    socket.once('error', (error) => {
      resolve(signal.aborted ? 'timeout' : ((error as NodeJS.ErrnoException).code ?? 'failed'))
      socket.destroy()
    })
  })
  return {
    ...result,
    reachability: {
      tested: true,
      ip,
      port: 443,
      status,
      elapsedMs: Math.round(performance.now() - start)
    }
  }
}

function interfaceSource(
  links: ReturnType<typeof networkInterfaces>,
  device: string,
  server: string
) {
  return (
    Object.hasOwn(links, device) &&
    links[device]?.find(
      (link) =>
        !link.internal &&
        isIP(link.address) === isIP(server) &&
        !link.address.includes('%') &&
        !/^fe[89ab]/i.test(link.address)
    )
  )
}

export async function compareNetworks(
  devices: string[],
  domain: string,
  server: string,
  signal: AbortSignal
) {
  const links = networkInterfaces()
  const results = await Promise.all(
    devices.map(async (device) => {
      const source = interfaceSource(links, device, server)
      if (!source) return { interface: device, available: false, answer: null }
      const data = await testDnsServers(domain, [server], signal, {
        device,
        address: source.address
      })
      return { interface: device, available: true, answer: data.results[0] }
    })
  )
  const comparisons = results.flatMap((left, i) =>
    results.slice(i + 1).map((right) => ({
      interfaces: [left.interface, right.interface],
      A:
        left.answer && right.answer
          ? compareAnswers(left.answer.A, right.answer.A)
          : 'inconclusive',
      AAAA:
        left.answer && right.answer
          ? compareAnswers(left.answer.AAAA, right.answer.AAAA)
          : 'inconclusive'
    }))
  )
  return {
    domain,
    server,
    results,
    comparisons,
    scope: '按网卡绑定同族源地址查询，缺少可用源地址时跳过。实际出口仍受系统路由和 TUN 影响。'
  }
}

export function registerDnsAdvanced(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess
): void {
  const { isAuthorized, result, fail } = ctx
  const { allowDiagnostics, allowNetworkTest } = access.permissions
  const denied = () => fail('授权已失效，请重新连接。')
  if (allowDiagnostics) {
    const range = {
      domain: domain.optional(),
      minutes: z.number().int().min(1).max(30).default(15)
    }
    mcp.registerTool(
      'get_dns_lookup_times',
      {
        description: '按来源统计本客户端 DNS 观测的平均、中位和 P95 耗时。',
        annotations: passive,
        inputSchema: range
      },
      ({ minutes, domain }) => (isAuthorized() ? result(lookupTimes(minutes, domain)) : denied())
    )
    mcp.registerTool(
      'get_dns_server_health',
      {
        description: '按指定 DNS 服务器的历史成功率、超时率和延迟排名。',
        annotations: passive,
        inputSchema: range
      },
      ({ minutes, domain }) => (isAuthorized() ? result(serverHealth(minutes, domain)) : denied())
    )
    mcp.registerTool(
      'get_dns_cache_detail',
      {
        description: '查看本客户端解析观测来源、时间、TTL 和有效期估计。',
        annotations: passive,
        inputSchema: {
          domain: domain.optional(),
          limit: z.number().int().min(1).max(50).default(20),
          offset: z.number().int().min(0).max(500).default(0)
        }
      },
      ({ domain, limit, offset }) =>
        isAuthorized() ? result(cacheDetail(domain, limit, offset)) : denied()
    )
  }
  if (!allowNetworkTest) return
  function probe(
    timeout: number,
    query: (signal: AbortSignal) => Promise<Record<string, unknown>>
  ) {
    return runProbe<ReturnType<typeof result> | ReturnType<typeof fail>>(
      timeout,
      isAuthorized,
      async (timer) => {
        timer.enter('dns')
        return result(await query(timer.partialSignal()))
      },
      (message) => fail(message)
    )
  }
  mcp.registerTool(
    'explain_dns_policy',
    {
      description: '从运行配置推断指定域名的 nameserver-policy、fallback 和 Fake-IP 条件。',
      annotations: passive,
      inputSchema: { domain }
    },
    async ({ domain }) => {
      if (!isAuthorized()) return denied()
      const policy = await explainDnsPolicy(domain, AbortSignal.timeout(3000))
      return isAuthorized() ? result(policy) : denied()
    }
  )
  mcp.registerTool(
    'get_dns_record_detail',
    {
      description: '查询内核 DNS 回答中的类型、TTL 和 CNAME 指向，最多 32 条。',
      annotations: active,
      inputSchema: {
        domain,
        type: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'HTTPS']).default('A'),
        timeoutMs
      }
    },
    ({ domain, type, timeoutMs }) =>
      probe(timeoutMs, (signal) => recordDetail(domain, type, signal))
  )
  mcp.registerTool(
    'compare_dns_servers',
    {
      description: '并行对比 2 至 4 个公网 DNS 服务器的 A、AAAA 结果和延迟，逐对检查交集。',
      annotations: active,
      inputSchema: {
        domain,
        servers: z
          .array(server)
          .min(2)
          .max(4)
          .refine((items) => new Set(items).size === items.length),
        timeoutMs
      }
    },
    ({ domain, servers, timeoutMs }) =>
      probe(timeoutMs, (signal) => compareServers(domain, servers, signal))
  )
  mcp.registerTool(
    'analyze_dns_consistency',
    {
      description: '对比系统、内核及可选公网 DNS 的回答，分析同族地址差异和地域异常线索。',
      annotations: active,
      inputSchema: { domain, server: server.optional(), timeoutMs }
    },
    ({ domain, server, timeoutMs }) =>
      probe(timeoutMs, (signal) => consistency(domain, signal, server))
  )
  mcp.registerTool(
    'diagnose_ipv6_dns',
    {
      description: '检查系统和内核 AAAA 结果，测试首个公网 IPv6 地址的 TCP 443 可达性。',
      annotations: active,
      inputSchema: { domain, timeoutMs }
    },
    ({ domain, timeoutMs }) => probe(timeoutMs, (signal) => ipv6Dns(domain, signal, isAuthorized))
  )
  mcp.registerTool(
    'query_dns_by_interface',
    {
      description:
        '绑定指定网卡的同族源地址，向公网 DNS 的 53 端口查询 A 和 AAAA。实际路径受系统路由和 TUN 影响。',
      annotations: active,
      inputSchema: { interface: z.string().min(1).max(256), domain, server, timeoutMs }
    },
    ({ interface: device, domain, server, timeoutMs }) =>
      probe(timeoutMs, async (signal) => {
        const links = networkInterfaces()
        const source = interfaceSource(links, device, server)
        if (!source) throw new Error()
        const data = await testDnsServers(domain, [server], signal, {
          device,
          address: source.address
        })
        return {
          ...data,
          interface: device,
          ...(allowDiagnostics && { localAddress: source.address })
        }
      })
  )
}
