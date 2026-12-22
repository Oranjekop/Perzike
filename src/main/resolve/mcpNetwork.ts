import { SelectionError } from './mcpExternalIdentity'
import { policySelector, probeSelected } from './mcpProbePolicy'
import { execFile } from 'node:child_process'
import { getServers } from 'node:dns'
import { readFile, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Reader, type CityResponse, type AsnResponse } from 'mmdb-lib'
import { z } from 'zod'
import { getAppConfig } from '../config'
import { getProfileConfig } from '../config/profile'
import { getRuntimeConfig } from '../core/factory'
import { getCoreMetrics, mihomoConfig } from '../core/mihomoApi'
import { getCoreStatus } from '../service/api'
import { directCoreStartTime } from '../core/manager'
import { mihomoProfileWorkDir, mihomoWorkDir } from '../utils/dirs'

import {
  bounded,
  compareDns,
  domainInput,
  normalizeDomain,
  publicAddress,
  testDnsServers,
  traceDns
} from './mcpDns'
import {
  dnsStatistics,
  exitChanges,
  fakeIpLookup,
  observedCache,
  setDnsHistoryEnabled as setHistory
} from './mcpDnsHistory'
import { activeSites, bandwidthProbe, compareRoutes, ProbeTimer, runProbe } from './mcpProbe'
import { stunProbe } from './mcpProbeStun'

const execute = promisify(execFile)

async function defaultRoutes(family: 4 | 6) {
  const options = { windowsHide: true, timeout: 3000, maxBuffer: 1024 * 1024 }
  if (process.platform === 'win32') {
    const { stdout } = await execute('route.exe', ['print', '-' + family], options)
    const pattern =
      family === 4
        ? /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\S+)\s+([\d.]+)\s+(\d+)\s*$/gm
        : /^\s*(\d+)\s+(\d+)\s+::\/0\s+(\S+)\s*$/gm
    return Array.from(stdout.matchAll(pattern), (match) => {
      const [, gateway, device, metric] = family === 4 ? match : ['', match[3], match[1], match[2]]
      return { gateway: isIP(gateway) ? gateway : null, device, metric: Number(metric) }
    }).sort((a, b) => a.metric - b.metric)
  }
  if (process.platform === 'darwin') {
    const { stdout } = await execute(
      '/sbin/route',
      ['-n', 'get', family === 4 ? '-inet' : '-inet6', 'default'],
      options
    )
    return [
      {
        gateway: stdout.match(/gateway:\s*(\S+)/)?.[1] ?? null,
        device: stdout.match(/interface:\s*(\S+)/)?.[1] ?? null
      }
    ]
  }
  const { stdout } = await execute('ip', ['-' + family, 'route', 'show', 'default'], options)
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('default'))
    .map((line) => ({
      gateway: line.match(/\bvia\s+(\S+)/)?.[1] ?? null,
      device: line.match(/\bdev\s+(\S+)/)?.[1] ?? null
    }))
}

// Share concurrent reads and release the database buffers after a burst of queries.
const readers = new Map<
  string,
  { file: string; modified: number; reader: Promise<Reader<CityResponse | AsnResponse>> }
>()
let expiry: NodeJS.Timeout | undefined
async function lookup(directory: string, name: string, ip: string) {
  const file = path.join(directory, name)
  const { mtimeMs } = await stat(file)
  let entry = readers.get(name)
  if (!entry || entry.file !== file || entry.modified !== mtimeMs) {
    const reader = readFile(file).then((buffer) => new Reader<CityResponse | AsnResponse>(buffer))
    entry = { file, modified: mtimeMs, reader }
    readers.set(name, entry)
  }
  clearTimeout(expiry)
  expiry = setTimeout(() => readers.clear(), 60000).unref()
  try {
    const reader = await entry.reader
    return {
      value: reader.get(ip),
      database: {
        name,
        modifiedAt: new Date(mtimeMs).toISOString(),
        builtAt: reader.metadata.buildEpoch?.toISOString(),
        source: 'local file mtime / MMDB build_epoch'
      }
    }
  } catch (error) {
    if (readers.get(name) === entry) readers.delete(name)
    throw error
  }
}

export async function geoip(ip: string) {
  const { diffWorkDir } = await getAppConfig()
  const directory = diffWorkDir
    ? mihomoProfileWorkDir((await getProfileConfig()).current)
    : mihomoWorkDir()
  const [countryDb, asnDb] = await Promise.all([
    lookup(directory, 'geoip.metadb', ip)
      .catch(() => lookup(directory, 'country.mmdb', ip))
      .catch(() => undefined),
    lookup(directory, 'ASN.mmdb', ip).catch(() => undefined)
  ])
  const country = countryDb?.value,
    asn = asnDb?.value
  // MetaCubeX databases return tags, while standard MaxMind records contain objects.
  const tags = Array.isArray(country)
    ? country.filter((tag) => typeof tag === 'string').slice(0, 32)
    : []
  const place = country as CityResponse | null | undefined
  const network = asn as AsnResponse | null | undefined
  return {
    ip,
    databases: { country: countryDb?.database ?? null, asn: asnDb?.database ?? null },
    countryDatabaseAvailable: country !== undefined,
    asnDatabaseAvailable: asn !== undefined,
    countryCode:
      place?.country?.iso_code ??
      tags.find((tag) => /^[a-z]{2}$/i.test(tag))?.toUpperCase() ??
      null,
    city: place?.city?.names?.['zh-CN'] ?? place?.city?.names?.en ?? null,
    tags,
    asn: network?.autonomous_system_number ?? null,
    organization: network?.autonomous_system_organization ?? null
  }
}

async function interfaceMtu(family: 4 | 6) {
  const options = { windowsHide: true, timeout: 2500, maxBuffer: 512 * 1024 }
  const interfaces = new Map<string, { mtu: number; index?: string }>()
  if (process.platform === 'win32') {
    const { stdout } = await execute(
      'netsh.exe',
      ['interface', 'ipv' + family, 'show', 'interfaces'],
      { ...options, encoding: 'buffer' }
    )
    const output = stdout.toString().includes('\uFFFD')
      ? new TextDecoder('gbk').decode(stdout)
      : stdout.toString()
    for (const [, index, mtu, name] of output.matchAll(
      /^\s*(\d+)\s+\d+\s+(\d+)\s+\S+\s+(.+?)\s*$/gm
    )) {
      interfaces.set(name, { index, mtu: Number(mtu) })
    }
  } else {
    const { stdout } =
      process.platform === 'darwin'
        ? await execute('/sbin/ifconfig', ['-a'], options)
        : await execute('ip', ['-o', 'link', 'show'], options)
    for (const [, name, mtu] of stdout.matchAll(
      /^(?:\d+: )?([^\s:@]+)(?:@\S+)?:.*?\bmtu (\d+)/gm
    )) {
      interfaces.set(name, { mtu: Number(mtu) })
    }
  }
  return interfaces
}

async function readLinks() {
  const [ipv4Routes, ipv6Routes, mtu4, mtu6] = await Promise.all([
    defaultRoutes(4).catch(() => null),
    defaultRoutes(6).catch(() => null),
    interfaceMtu(4).catch(() => null),
    interfaceMtu(6).catch(() => null)
  ])
  const interfaces = Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter(({ internal }) => !internal)
      .map(({ family, address }) => {
        const info = (family === 'IPv4' ? mtu4 : mtu6)?.get(name)
        return { name, family, address, mtu: info?.mtu ?? null, index: info?.index }
      })
  )
  function egress(family: string, routes: typeof ipv4Routes) {
    const route = routes?.[0]
    if (!route) return null
    const link = interfaces.find(
      (i) => i.family === family && [i.name, i.address, i.index].includes(route.device ?? '')
    )
    return {
      route,
      interface: link?.name ?? null,
      mtu: link?.mtu ?? null,
      addresses: interfaces
        .filter((i) => i.family === family && i.name === link?.name)
        .map((i) => i.address)
        .slice(0, 16)
    }
  }
  return {
    interfaces,
    ipv4Routes,
    ipv6Routes,
    egress: { ipv4: egress('IPv4', ipv4Routes), ipv6: egress('IPv6', ipv6Routes) }
  }
}

let links: { expires: number; query: ReturnType<typeof readLinks> } | undefined
type Change = { time: number; fields: string[] }
let observations:
  | { previous?: Record<string, string>; since: number; changes: Change[] }
  | undefined

export function setDnsHistoryEnabled(enabled: boolean) {
  setHistory(enabled)
  if (enabled === !!observations) return
  observations = enabled ? { since: Date.now(), changes: [] } : undefined
  links = undefined
}

function observeLinks(snapshot: Awaited<ReturnType<typeof readLinks>>) {
  if (!observations) return
  const current = {
    interfaces: JSON.stringify(snapshot.interfaces.map((i) => JSON.stringify(i)).sort()),
    ipv4Routes: JSON.stringify(snapshot.ipv4Routes),
    ipv6Routes: JSON.stringify(snapshot.ipv6Routes),
    systemDns: JSON.stringify(getServers())
  }
  const { previous, changes } = observations
  if (previous) {
    const fields = Object.entries(current)
      .filter(([key, value]) => previous[key] !== value)
      .map(([key]) => key)
    if (fields.length) changes.push({ time: Date.now(), fields })
    if (changes.length > 100) changes.shift()
  }
  observations.previous = current
}

export function getLinks() {
  if (!links || links.expires <= Date.now()) {
    const query = readLinks().then((snapshot) => {
      if (links?.query === query) observeLinks(snapshot)
      return snapshot
    })
    links = { expires: Date.now() + 5000, query }
  }
  return links.query
}

async function pingGateway(gateway: string | null, signal: AbortSignal) {
  if (!gateway || !isIP(gateway)) return { status: 'unavailable' }
  const args = process.platform === 'win32' ? ['-n', '1', '-w', '1500'] : ['-n', '-c', '1']
  try {
    const start = performance.now()
    const command = process.platform === 'darwin' && isIP(gateway) === 6 ? 'ping6' : 'ping'
    await execute(command, [...args, gateway], {
      signal,
      windowsHide: true,
      timeout: 2200,
      maxBuffer: 16384
    })
    return { status: 'reachable', elapsedMs: Math.round(performance.now() - start) }
  } catch {
    return { status: 'noResponse' }
  }
}

export async function networkSummary(details: boolean) {
  const [core, app, runtime, { interfaces, ipv4Routes, ipv6Routes, egress }] = await Promise.all([
    mihomoConfig().catch(() => null),
    getAppConfig().catch(() => null),
    getRuntimeConfig().catch(() => null),
    getLinks()
  ])
  const dns = runtime?.dns
  const status =
    app?.corePermissionMode === 'service' ? await getCoreStatus().catch(() => null) : null
  const startedAt =
    typeof status?.start_time === 'string' ? Date.parse(status.start_time) : directCoreStartTime()
  const { traffic, memoryBytes } = getCoreMetrics()
  return {
    coreReachable: !!core,
    serviceMode: app?.corePermissionMode === 'service',
    serviceCoreRunning: status && typeof status.pid === 'number' ? status.pid > 0 : null,
    serviceReachable: app?.corePermissionMode === 'service' ? !!status : null,
    tunMtu: core?.tun?.mtu ?? runtime?.tun?.mtu ?? null,
    ipv6Link: {
      defaultRoute: ipv6Routes ? !!ipv6Routes.length : null,
      globalAddress: interfaces.some((i) => i.family === 'IPv6' && publicAddress(i.address)),
      mtu: egress.ipv6?.mtu ?? null
    },
    ipv4Link: {
      defaultRoute: ipv4Routes ? !!ipv4Routes.length : null,
      mtu: egress.ipv4?.mtu ?? null
    },
    appUptimeSeconds: Math.floor(process.uptime()),
    coreUptimeSeconds:
      core && startedAt > 0 && startedAt <= Date.now()
        ? Math.floor((Date.now() - startedAt) / 1000)
        : null,
    coreMemoryBytes: core ? memoryBytes : null,
    uploadBytesPerSecond: core && traffic ? traffic.up : null,
    downloadBytesPerSecond: core && traffic ? traffic.down : null,
    mode: core?.mode ?? null,
    systemProxyConfigured: app?.sysProxy?.enable ?? null,
    tunEnabled: core?.tun?.enable ?? null,
    autoRoute: core?.tun?.['auto-route'] ?? null,
    dnsHijack: core ? Boolean(core.tun?.enable && core.tun['dns-hijack']?.length) : null,
    dnsEnabled: dns?.enable ?? null,
    dnsMode: dns?.['enhanced-mode'] ?? null,
    dnsRespectRules: dns?.['respect-rules'] ?? null,
    ipv6Enabled: core?.ipv6 ?? null,
    hasIPv6Address: interfaces.some(({ family }) => family === 'IPv6'),
    interfaceCount: new Set(interfaces.map(({ name }) => name)).size,
    detailsEnabled: details,
    ...(details
      ? {
          egress,
          interfaces: interfaces.slice(0, 64),
          systemDns: getServers(),
          ipv4Routes,
          ipv6Routes,
          gateways: [...(ipv4Routes ?? []), ...(ipv6Routes ?? [])]
            .map((route) => route.gateway)
            .filter(Boolean)
        }
      : {})
  }
}

export function registerNetwork(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean,
  details: boolean,
  networkTest = false,
  bandwidth = false
): void {
  const annotations = { readOnlyHint: true, openWorldHint: false }
  async function respond(query: Promise<Record<string, unknown>>) {
    try {
      const data = await query
      if (isAuthorized()) return result(data)
    } catch {
      // OS errors may contain local file paths.
    }
    return {
      isError: true,
      content: [{ type: 'text' as const, text: '网络信息不可用或权限已变更。' }]
    }
  }
  const timeoutMs = z.number().int().min(1000).max(15000).default(8000)
  const active = { ...annotations, openWorldHint: true }
  const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
  function probe(timeout: number, task: (timer: ProbeTimer) => Promise<Record<string, unknown>>) {
    return runProbe(
      timeout,
      isAuthorized,
      async (timer) => {
        try {
          return result(await task(timer))
        } catch (error) {
          if (error instanceof SelectionError) return fail(error.message)
          throw error
        }
      },
      (error) => fail(error)
    )
  }
  mcp.registerTool(
    'run_network_diagnostics',
    {
      description:
        '默认被动检查内核、系统代理、TUN、服务、DNS 和双栈路由。active 需要网络测试授权，向系统默认网关发送 ping，查询 example.com，访问 ipify 双栈及经代理访问百度和 Microsoft。',
      annotations: networkTest ? active : annotations,
      inputSchema: { active: z.boolean().default(false), timeoutMs }
    },
    ({ active, timeoutMs }) => {
      if (!isAuthorized() || (active && !networkTest)) return fail('主动诊断需要网络测试授权。')
      async function diagnostics(timer?: ProbeTimer) {
        const summary = await networkSummary(details)
        const findings: string[] = []
        if (!summary.coreReachable) findings.push('内核控制器不可达。')
        if (summary.serviceMode && !summary.serviceReachable) findings.push('服务状态不可用。')
        if (summary.serviceCoreRunning === false) findings.push('服务未报告运行中的内核进程。')
        if (summary.tunEnabled && !summary.autoRoute) findings.push('TUN 未开启自动路由。')
        if (summary.tunEnabled && !summary.dnsHijack) findings.push('TUN 未配置 DNS 劫持。')
        if (!summary.tunEnabled && !summary.systemProxyConfigured)
          findings.push('系统代理和 TUN 均未启用或状态未知。')
        if (summary.ipv6Link.defaultRoute === false) findings.push('未发现 IPv6 默认路由。')
        if (summary.ipv4Link.defaultRoute === false) findings.push('未发现 IPv4 默认路由。')
        if (summary.ipv6Enabled && !summary.ipv6Link.globalAddress)
          findings.push('已启用 IPv6，未发现公网 IPv6 地址。')
        if (summary.dnsHijack && summary.dnsEnabled === false)
          findings.push('TUN 配置了 DNS 劫持，内核 DNS 已关闭。')
        if (details && observations?.changes.some((c) => c.time >= Date.now() - 300000))
          findings.push('最近 5 分钟观测到网卡、默认路由或系统 DNS 变化。')
        if (!timer) return { active: false, summary, findings }
        timer.signal.throwIfAborted()
        if (!isAuthorized()) throw new Error()
        const { ipv4Routes, ipv6Routes } = await getLinks()
        const signal = timer.partialSignal()
        const [gateway4, gateway6, dns, sites] = await Promise.all([
          pingGateway(ipv4Routes?.[0]?.gateway ?? null, signal),
          pingGateway(ipv6Routes?.[0]?.gateway ?? null, signal),
          compareDns('example.com', signal),
          activeSites(new ProbeTimer(timeoutMs, signal), isAuthorized).catch(() => null)
        ])
        if (dns.system.error) findings.push('系统解析失败。')
        if (gateway4.status === 'noResponse' && gateway6.status !== 'reachable')
          findings.push('IPv4 网关未响应，可能限制 ICMP。')
        if (dns.comparison.some((row) => row.systemVsKernel === 'disjoint'))
          findings.push('系统和内核返回的同族公网地址没有交集，可能受 CDN 或解析策略影响。')
        if ([dns.kernel.A, dns.kernel.AAAA].every((r) => r.error || r.status))
          findings.push('内核解析失败。')
        if (!sites) findings.push('站点测试未完成。')
        for (const site of sites ?? [])
          if ('error' in site) findings.push(site.host + ' 探测失败。')
        return {
          active: true,
          summary,
          findings,
          gateway4,
          gateway6,
          dns,
          sites,
          scope:
            '网关未响应可能是 ICMP 受限。双栈使用本机连接，可能受 TUN 影响。站点通过内核按 IP 分流。'
        }
      }
      return active
        ? probe(timeoutMs, diagnostics)
        : respond(bounded(AbortSignal.timeout(timeoutMs), diagnostics()))
    }
  )
  if (networkTest) {
    const policy = z.string().min(1).max(512)
    const url = z.string().max(2048).default('https://www.microsoft.com/')
    const family = z.enum(['ipv4', 'ipv6']).default('ipv4')
    mcp.registerTool(
      'test_policy_ip',
      {
        description: '通过指定策略当前节点向 ipify 查询 HTTPS 出口 IP。',
        annotations: active,
        inputSchema: { ...policySelector, family, timeoutMs }
      },
      ({ family, timeoutMs, ...target }) =>
        probe(timeoutMs, (timer) =>
          probeSelected(target, (policy) =>
            compareRoutes(
              [policy],
              family === 'ipv4' ? 'https://api.ipify.org' : 'https://api6.ipify.org',
              timer,
              isAuthorized,
              family === 'ipv4' ? 4 : 6
            )
          )
        )
    )
    mcp.registerTool(
      'test_policy_udp',
      {
        description:
          '通过指定策略向 Cloudflare STUN 发送 1 至 5 次 IPv4 UDP 绑定请求，返回映射地址、抖动和未响应比例。',
        annotations: active,
        inputSchema: {
          ...policySelector,
          timeoutMs,
          count: z.number().int().min(1).max(5).default(1)
        }
      },
      ({ timeoutMs, count, ...target }) =>
        probe(timeoutMs, (timer) =>
          probeSelected(target, (policy) => stunProbe(policy, false, timer, isAuthorized, count))
        )
    )
    mcp.registerTool(
      'test_nat_type',
      {
        description:
          '通过 Cloudflare 和 Google STUN 比较 IPv4 映射稳定性，支持备用地址时探测过滤行为。',
        annotations: active,
        inputSchema: { timeoutMs }
      },
      ({ timeoutMs }) => probe(timeoutMs, (timer) => stunProbe('DIRECT', true, timer, isAuthorized))
    )
    mcp.registerTool(
      'test_policy_connectivity',
      {
        description:
          '本机解析公网目标，经指定策略进行 HTTP(S) HEAD 和 Cloudflare STUN UDP 测试。返回地址、状态和分段耗时。',
        annotations: active,
        inputSchema: { ...policySelector, url, timeoutMs }
      },
      ({ url, timeoutMs, ...target }) =>
        probe(timeoutMs, (timer) =>
          probeSelected(target, async (policy) => {
            const web = await compareRoutes([policy], url, timer, isAuthorized)
            const remaining = timeoutMs - timer.report().elapsedMs - 100
            const udp =
              remaining > 100 && isAuthorized()
                ? await stunProbe(
                    policy,
                    false,
                    new ProbeTimer(Math.min(3000, remaining), timer.signal),
                    isAuthorized
                  ).catch(() => null)
                : null
            return { ...web, udp }
          })
        )
    )
    mcp.registerTool(
      'compare_policy_routes',
      {
        description:
          '对同一公网 HTTP(S) 目标依次比较 2 至 4 个策略的当前节点、状态和耗时，共享总超时。',
        annotations: active,
        inputSchema: {
          policies: z
            .array(policy)
            .min(2)
            .max(4)
            .refine((items) => new Set(items).size === items.length),
          url,
          timeoutMs
        }
      },
      ({ policies, url, timeoutMs }) =>
        probe(timeoutMs, (timer) => compareRoutes(policies, url, timer, isAuthorized))
    )
    mcp.registerTool(
      'test_dns_servers',
      {
        description: '并行向最多 4 个公网 DNS 服务器的 53 端口查询同一公网域名的 A 和 AAAA。',
        annotations: active,
        inputSchema: {
          domain: domainInput.default('example.com'),
          servers: z.array(z.string().max(45).refine(publicAddress)).min(1).max(4),
          timeoutMs
        }
      },
      ({ domain, servers, timeoutMs }) => {
        const name = normalizeDomain(domain)
        return name
          ? probe(timeoutMs, (timer) => testDnsServers(name, servers, timer.partialSignal()))
          : fail('请输入有效的公网域名。')
      }
    )
    mcp.registerTool(
      'test_interface_connectivity',
      {
        description:
          '绑定指定网卡的本地源地址，向公网 HTTP(S) 默认端口发起 HEAD。解析仍经系统，实际路径受路由和 TUN 影响。',
        annotations: active,
        inputSchema: { interface: z.string().min(1).max(256), family, url, timeoutMs }
      },
      ({ interface: name, family, url, timeoutMs }) =>
        probe(timeoutMs, async (timer) => {
          const interfaces = networkInterfaces()
          const source =
            Object.hasOwn(interfaces, name) &&
            interfaces[name]?.find(
              (link) =>
                !link.internal &&
                link.family.toLowerCase() === family &&
                !link.address.includes('%') &&
                !/^fe[89ab]/i.test(link.address)
            )
          if (!source) throw new Error()
          const data = await compareRoutes(
            ['DIRECT'],
            url,
            timer,
            isAuthorized,
            undefined,
            source.address
          )
          return {
            ...data,
            interface: name,
            family,
            ...(details && { localAddress: source.address })
          }
        })
    )
    mcp.registerTool(
      'trace_dns',
      {
        description:
          '对比系统与内核 A/AAAA 实测结果，结合运行配置分析 DNS 策略候选和 fallback 条件。',
        inputSchema: { domain: domainInput, timeoutMs },
        annotations: active
      },
      ({ domain, timeoutMs }) => {
        const name = normalizeDomain(domain)
        return name
          ? probe(timeoutMs, (timer) => traceDns(name, timer.partialSignal()))
          : fail('请输入有效的公网域名。')
      }
    )
  }
  if (details) {
    mcp.registerTool(
      'get_network_changes',
      {
        description:
          '比较网卡、默认路由及系统 DNS 快照，包含本客户端 get_public_ip 观测到的出口变化，最多 100 次变动。',
        annotations,
        inputSchema: { limit: z.number().int().min(1).max(100).default(30) }
      },
      ({ limit }) =>
        respond(
          getLinks().then(() => ({
            since: observations?.since,
            changes: [...(observations?.changes ?? []), ...exitChanges()]
              .sort((a, b) => b.time - a.time)
              .slice(0, limit),
            scope: '按需采样，快照缓存 5 秒，首次查询建立基线，采样间的短暂变化可能遗漏。'
          }))
        )
    )
    for (const name of ['get_dns_cache', 'get_fake_ip_table'] as const) {
      const fake = name === 'get_fake_ip_table'
      mcp.registerTool(
        name,
        {
          description: fake
            ? '分页查看 MCP 近期观测的 Fake-IP 候选映射。'
            : '分页查看 MCP 近期观测的解析缓存，按来源和类型保留最新成功结果。',
          annotations,
          inputSchema: {
            domain: domainInput.optional(),
            limit: z.number().int().min(1).max(50).default(20),
            offset: z.number().int().min(0).max(500).default(0)
          }
        },
        ({ domain, limit, offset }) => {
          const filter = domain && normalizeDomain(domain)
          if (domain && !filter) return fail('请输入有效域名。')
          return respond(Promise.resolve(observedCache(fake, filter, limit, offset)))
        }
      )
    }
    mcp.registerTool(
      'get_dns_statistics',
      {
        description: '近期 MCP 解析耗时、失败和样本量。',
        annotations,
        inputSchema: { minutes: z.number().int().min(1).max(30).default(15) }
      },
      ({ minutes }) => respond(Promise.resolve(dnsStatistics(minutes)))
    )
    mcp.registerTool(
      'lookup_fake_ip',
      {
        description: '按域名或 IP 查看近期系统解析实际观测到的 Fake-IP 候选映射。',
        annotations,
        inputSchema: {
          ip: z
            .string()
            .max(45)
            .refine((value) => !!isIP(value))
            .optional(),
          domain: domainInput.optional()
        }
      },
      ({ ip, domain }) => {
        const name = domain && normalizeDomain(domain)
        if ((domain && !name) || (!ip && !name)) return fail('请输入有效域名或 IP。')
        return respond(Promise.resolve(fakeIpLookup(ip, name)))
      }
    )
  }
  if (bandwidth)
    mcp.registerTool(
      'test_policy_bandwidth',
      {
        description:
          '按指定节点或策略组当前节点快照从 speed.cloudflare.com 限量下载，最多 4 MiB，保留 Host 和 SNI。与网络探测共用限频。',
        annotations: active,
        inputSchema: {
          ...policySelector,
          bytes: z.number().int().min(65536).max(4194304).default(1048576),
          timeoutMs
        }
      },
      ({ bytes, timeoutMs, ...target }) =>
        probe(timeoutMs, (timer) =>
          probeSelected(target, (policy) => bandwidthProbe(policy, bytes, timer, isAuthorized))
        )
    )
  mcp.registerTool(
    'get_network_summary',
    {
      description:
        '查看运行时长、内核内存、实时速率、TUN、系统代理配置、DNS 模式及 IPv6 状态。授权明细后包含网卡、系统 DNS、网关、MTU 和默认路由出口（缓存 5 秒）。',
      annotations
    },
    () => respond(networkSummary(details))
  )
  mcp.registerTool(
    'lookup_geoip',
    {
      description: '从当前工作目录的本地数据库查询 IP 国家、标签和 ASN。',
      annotations,
      inputSchema: {
        ip: z
          .string()
          .max(45)
          .refine((value) => isIP(value) !== 0 && !value.includes('%'))
      }
    },
    ({ ip }) => respond(geoip(ip))
  )
}
