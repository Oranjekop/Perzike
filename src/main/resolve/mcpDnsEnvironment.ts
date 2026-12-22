import { isIP } from 'node:net'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getRuntimeConfig } from '../core/factory'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import { compareDns, domainInput, normalizeDomain, publicAddress } from './mcpDns'
import { compareNetworks } from './mcpDnsAdvanced'
import { fallbackHistory, policyCoverage, bootstrap, dnsLoop, fakeConflicts } from './mcpDnsChecks'
import { systemDnsConfig, dnsRoute } from './mcpDnsSystem'
import { runProbe } from './mcpProbe'

const passive = { readOnlyHint: true, openWorldHint: false }
const active = { ...passive, openWorldHint: true }
const domain = domainInput
  .refine((value) => !!normalizeDomain(value), '请输入有效的公网域名。')
  .transform((value) => normalizeDomain(value)!)
const server = z.string().max(45).refine(publicAddress, '仅支持公网 DNS IP')
const timeoutMs = z.number().int().min(1000).max(15000).default(8000)
type Data = Record<string, unknown>

export function registerDnsEnvironment(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess
): void {
  const { result, fail, isAuthorized } = ctx
  const { allowDiagnostics, allowNetworkTest } = access.permissions
  async function read(task: () => Data | Promise<Data>) {
    if (!isAuthorized()) return fail('授权已失效，请重新连接。')
    try {
      const data = await task()
      return isAuthorized() ? result(data) : fail('授权已失效，请重新连接。')
    } catch {
      return fail('无法读取 DNS 诊断数据。')
    }
  }
  async function configured(task: (config: MihomoConfig) => Data | Promise<Data>) {
    const config = await getRuntimeConfig().catch(() => null)
    if (!config?.dns || !isAuthorized()) return { available: false, reason: '缺少运行 DNS 配置。' }
    return task(config)
  }
  function probe(timeout: number, task: (signal: AbortSignal) => Promise<Data>) {
    return runProbe<ReturnType<typeof result> | ReturnType<typeof fail>>(
      timeout,
      isAuthorized,
      async (timer) => {
        timer.enter('dns')
        return result(await task(timer.partialSignal()))
      },
      (message) => fail(message)
    )
  }

  if (allowDiagnostics) {
    mcp.registerTool(
      'get_system_dns_config',
      {
        description: '读取各网卡的 DNS 服务器顺序、接口跃点或解析器顺序，以及系统 DNS 列表。',
        annotations: passive,
        inputSchema: {}
      },
      () => read(systemDnsConfig)
    )
    mcp.registerTool(
      'get_dns_route',
      {
        description: '查询系统到指定 DNS IP 的选路、网卡、源地址与网关。',
        annotations: passive,
        inputSchema: {
          server: z
            .string()
            .max(45)
            .refine((ip) => !!isIP(ip) && !ip.includes('%'), '请输入 DNS IP')
        }
      },
      ({ server }) => probe(10000, () => dnsRoute(server))
    )
    mcp.registerTool(
      'get_dns_fallback_history',
      {
        description: '读取内核日志缓存中明确确认的 DNS 回退事件，仅返回时间和序号。',
        annotations: passive,
        inputSchema: {
          minutes: z.number().int().min(1).max(1440).default(30),
          limit: z.number().int().min(1).max(100).default(20)
        }
      },
      ({ minutes, limit }) => read(() => fallbackHistory(minutes, limit))
    )
    mcp.registerTool(
      'diagnose_dns_loop',
      {
        description: '检查监听端点、系统解析和 TUN 重定向中的 DNS 回环线索。',
        annotations: passive,
        inputSchema: {}
      },
      () => read(() => configured(dnsLoop))
    )
    mcp.registerTool(
      'analyze_fake_ip_conflicts',
      {
        description: '检查运行配置 Fake-IP 地址池与本机网卡、路由的重叠。',
        annotations: passive,
        inputSchema: {}
      },
      () => read(() => configured(fakeConflicts))
    )
    mcp.registerTool(
      'get_dns_policy_coverage',
      {
        description: '统计指定域名样本中 nameserver-policy 的静态匹配情况。',
        annotations: passive,
        inputSchema: { domains: z.array(domain).min(1).max(32) }
      },
      ({ domains }) =>
        read(() => configured((config) => policyCoverage(config.dns!, [...new Set(domains)])))
    )
    mcp.registerTool(
      'diagnose_dns_bootstrap',
      {
        description: '检查 DNS 上游域名的引导解析依赖和代理节点解析配置。',
        annotations: passive,
        inputSchema: {}
      },
      () => read(() => configured((config) => bootstrap(config.dns!)))
    )
  }
  if (!allowNetworkTest) return
  mcp.registerTool(
    'compare_dns_networks',
    {
      description: '通过 2 至 4 个网卡的源地址向同一公网 DNS 的 53 端口查询并比较 A、AAAA 回答。',
      annotations: active,
      inputSchema: {
        interfaces: z
          .array(z.string().min(1).max(256))
          .min(2)
          .max(4)
          .refine((items) => new Set(items).size === items.length, '网卡不可重复'),
        domain,
        server,
        timeoutMs
      }
    },
    (args) =>
      probe(args.timeoutMs, (signal) =>
        compareNetworks(args.interfaces, args.domain, args.server, signal)
      )
  )
  mcp.registerTool(
    'analyze_dns_hijack',
    {
      description: '实测系统和内核 DNS，按需向指定公网 DNS 的 53 端口发送域名，分析重定向线索。',
      annotations: active,
      inputSchema: { domain, server: server.optional(), timeoutMs }
    },
    (args) =>
      probe(args.timeoutMs, async (signal) => {
        const [observed, config] = await Promise.all([
          compareDns(args.domain, signal, args.server),
          getRuntimeConfig().catch(() => null)
        ])
        const clues: string[] = []
        if (observed.system.possibleFakeIp) clues.push('系统返回 Fake-IP 候选地址。')
        if (
          observed.comparison.some(
            (row) => row.systemVsKernel === 'disjoint' || row.systemVsSpecified === 'disjoint'
          )
        )
          clues.push('同族公网地址集合互不相交。')
        const tun = config?.tun
        if (tun?.enable && tun['dns-hijack']?.length)
          clues.push('运行配置启用 TUN 并设置 DNS 重定向。')
        return {
          observed,
          clues,
          tunEnabled: tun?.enable ?? null,
          hijackRules: tun?.['dns-hijack']?.length ?? null,
          verdict: 'inconclusive',
          scope:
            '解析差异也可能来自 CDN、缓存、分域策略或 Fake-IP。未观测实际出站包，无法确认劫持。'
        }
      })
  )
}
