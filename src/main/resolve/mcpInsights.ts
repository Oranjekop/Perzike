import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mihomoConfig, mihomoGroups } from '../core/mihomoApi'
import { connectionEvidence } from './mcpConnections'
import { diagnoseDns } from './mcpProbe'
import { predictRule } from './mcpRules'
import { getTrafficStatsDetail } from './trafficStats'

type NodeInfo = ControllerProxiesDetail | ControllerGroupDetail

const address = z
  .string()
  .max(45)
  .refine((value) => !!isIP(value) && !value.includes('%'))
const answers = z.object({ addresses: z.array(address).max(32) })
const dnsAnswers = z.object({
  kernel: z.object({ A: answers, AAAA: answers }),
  system: answers
})

function simulationTargets(
  ip: string | undefined,
  ips: string[],
  dns: Record<string, unknown> | null
) {
  const resolved = dnsAnswers.safeParse(dns).data
  const candidates = new Set(ip ? [ip, ...ips] : ips)
  if (typeof dns?.ip === 'string' && address.safeParse(dns.ip).success) candidates.add(dns.ip)
  if (resolved) {
    const { A, AAAA } = resolved.kernel
    const all = [...A.addresses, ...AAAA.addresses, ...resolved.system.addresses]
    // Reserve an answer of each family before filling the remaining slots.
    for (const family of [4, 6]) {
      const first = all.find((item) => isIP(item) === family)
      if (first) candidates.add(first)
    }
    for (const item of all) candidates.add(item)
  }
  return { targets: [...candidates].slice(0, 8), truncated: candidates.size > 8 }
}

export function nodeHealth(node: NodeInfo) {
  const history = (node.history ?? []).slice(-10).map(({ time, delay }) => ({
    time,
    delayMs: Number.isFinite(delay) && delay > 0 ? delay : null
  }))
  const delays = history.flatMap((sample) => (sample.delayMs === null ? [] : [sample.delayMs]))
  const mean = delays.length ? delays.reduce((sum, n) => sum + n, 0) / delays.length : null
  const deviation =
    mean === null
      ? null
      : Math.sqrt(delays.reduce((sum, n) => sum + (n - mean) ** 2, 0) / delays.length)
  return {
    id: node.name,
    type: node.type,
    alive: node.type === 'Compatible' && !history.length ? null : (node.alive ?? null),
    udp: node.udp ?? null,
    tfo: node.tfo ?? null,
    delayMs: history.at(-1)?.delayMs ?? null,
    samples: history.length,
    successRate: history.length ? delays.length / history.length : null,
    averageMs: mean === null ? null : Math.round(mean),
    stdDevMs: deviation === null ? null : Math.round(deviation),
    history
  }
}

export function trafficShares(groups: TrafficStatsGroup[], total: number) {
  return groups.map((group) => ({ ...group, share: total > 0 ? group.total / total : null }))
}

async function selectedHealth(path: unknown) {
  if (!Array.isArray(path) || !path.length) return null
  const groups = await mihomoGroups()
  const selected =
    groups.find((group) => group.name === path.at(-2)) ??
    groups.find((group) => group.name === path[0])
  if (!selected) return null
  const index = path.indexOf(selected.name)
  const member = path[index + 1] ?? selected.now
  const node = selected.all.find((item) => item.name === member)
  return {
    group: selected.name,
    type: selected.type,
    selected: selected.now,
    member,
    health: node ? nodeHealth(node) : null
  }
}

export function registerInsights(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean,
  details: boolean,
  networkTest: boolean
): void {
  const readOnly = { readOnlyHint: true, openWorldHint: false }
  const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
  const name = z.string().min(1).max(512)
  const offset = z.number().int().min(0).max(100000).default(0)
  const limit = z.number().int().min(1).max(50).default(20)
  mcp.registerTool(
    'get_proxy_health',
    {
      description:
        '按组查看内核最近最多 10 次测速的成功率、平均值、标准差及样本。无样本时统计为空，不触发测速。',
      inputSchema: { group: name, node: name.optional(), offset, limit },
      annotations: readOnly
    },
    async ({ group, node, offset, limit }) => {
      try {
        const target = (await mihomoGroups()).find((item) => item.name === group)
        if (!target || !isAuthorized()) return fail('代理组不可用或授权已变更。')
        const nodes = node ? target.all.filter((item) => item.name === node) : target.all
        return result({
          group,
          selected: target.now,
          total: nodes.length,
          nodes: nodes.slice(offset, offset + limit).map(nodeHealth)
        })
      } catch {
        return fail('无法读取节点测速记录。')
      }
    }
  )
  if (!details) return
  mcp.registerTool(
    'get_traffic_detail',
    {
      description:
        '按流量排行中的 key 查询日趋势和主机、策略、网卡明细。各维度分别分页，share 为所选流量占比。',
      inputSchema: {
        period: z.enum(['today', 'month', 'lastMonth']).default('today'),
        groupBy: z.enum(['host', 'strategy', 'interface']),
        key: name,
        offset,
        limit
      },
      annotations: readOnly
    },
    async ({ period, groupBy, key, limit, offset }) => {
      if (!isAuthorized()) return fail('授权已变更。')
      const { breakdowns, groups, ...summary } = getTrafficStatsDetail(period, groupBy, key)
      const breakdown = Object.entries(breakdowns).map(([dimension, rows]) => [
        dimension,
        {
          total: rows.length,
          groups: trafficShares(rows.slice(offset, offset + limit), summary.total)
        }
      ])
      return result({
        ...summary,
        found: groups.length > 0,
        breakdowns: Object.fromEntries(breakdown)
      })
    }
  )
  mcp.registerTool(
    'diagnose_domain',
    {
      description:
        '结合实际连接、近期错误、分流推演和节点健康诊断域名。可传 ip 或 ips，resolve=true 时主动查询 DNS。最多模拟 8 个地址，IPv4/IPv6 策略差异仅比较明确命中结果。',
      inputSchema: {
        domain: z
          .string()
          .trim()
          .max(254)
          .regex(/^[\p{L}\p{N}.-]+$/u),
        ip: address.optional(),
        ips: z.array(address).min(1).max(8).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        protocol: z.enum(['tcp', 'udp']).optional(),
        process: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .regex(/^[\p{L}\p{N} ._()+-]+$/u)
          .optional(),
        resolve: z.boolean().default(false)
      },
      annotations: { ...readOnly, openWorldHint: networkTest }
    },
    async ({ domain, ip, ips = [], port, protocol, process, resolve }) => {
      const host = domainToASCII(domain).toLowerCase().replace(/\.$/, '')
      if (!host || isIP(host) || host.split('.').some((part) => !part || part.length > 63))
        return fail('请指定有效域名。')
      if (resolve && !networkTest) return fail('主动解析需要开启 DNS 和网站测试权限。')
      if (!isAuthorized()) return fail('授权已变更。')
      const [core, observed, dns] = await Promise.all([
        mihomoConfig().catch(() => null),
        connectionEvidence(host).catch(() => null),
        resolve ? diagnoseDns(host, isAuthorized).catch(() => null) : null
      ])
      if (!isAuthorized()) return fail('授权已变更。')
      const { targets, truncated } = simulationTargets(ip, ips, dns)
      const deadline = performance.now() + 5000
      const simulations: {
        ip: string | null
        family: number | null
        prediction: Record<string, unknown> | null
      }[] = []
      const routes = { 4: new Set<string>(), 6: new Set<string>() }
      for (const targetIp of targets.length ? targets : [undefined]) {
        if (!isAuthorized()) return fail('授权已变更。')
        if (simulations.length && performance.now() > deadline) break
        const prediction =
          core?.mode === 'rule'
            ? await predictRule({ domain: host, ip: targetIp, port, protocol, process }).catch(
                () => null
              )
            : null
        const family = targetIp ? isIP(targetIp) : null
        if (
          (family === 4 || family === 6) &&
          prediction?.status === 'matched' &&
          Array.isArray(prediction.chain) &&
          prediction.chain.length
        ) {
          routes[family].add(JSON.stringify(prediction.chain))
        }
        simulations.push({ ip: targetIp ?? null, family, prediction })
      }
      const { ip: targetIp, prediction } = simulations[0]
      const familyPolicyDiffers =
        routes[4].size && routes[6].size
          ? routes[4].size !== routes[6].size ||
            [...routes[4]].some((chain) => !routes[6].has(chain))
          : null
      if (!isAuthorized()) return fail('授权已变更。')
      const active = observed?.active?.find((item) => item.chains.length)
      const chain = active?.chains ?? (core?.mode === 'global' ? ['GLOBAL'] : prediction?.chain)
      const policy = await selectedHealth(chain).catch(() => null)
      if (!isAuthorized()) return fail('授权已变更。')
      return result({
        domain: host,
        mode: core?.mode ?? null,
        observed,
        dnsRequested: resolve,
        dns,
        simulatedIp: targetIp ?? null,
        simulations,
        simulationsTruncated: truncated || simulations.length < targets.length,
        familyPolicyDiffers,
        prediction,
        policy,
        evidenceSource: active
          ? 'active_connection'
          : core?.mode === 'global'
            ? 'global'
            : (prediction?.status ?? null),
        connectionId: active?.id ?? null
      })
    }
  )
}
