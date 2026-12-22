import { directory, identity, namedSelector, proxyId, SelectionError } from './mcpExternalIdentity'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mihomoGetConnections, mihomoProxyProviders } from '../core/mihomoApi'
import { getCachedMihomoLogs } from '../utils/log'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import { simulationHistory } from './mcpConnections'
import { safeTrafficLabel as label } from './mcpTraffic'
import { proxyInventory } from './mcpProxySnapshot'
import { candidates, chain, dependencies, explain, failures, protocol } from './mcpProxyAnalysis'
import { switchHistory } from './mcpProxyHistory'
export { setProxyHistoryEnabled, recordProxySelection } from './mcpProxyHistory'

const name = z.string().min(1).max(512)
const limit = z.number().int().min(1).max(100).default(50)
const page = { limit, offset: z.number().int().min(0).max(1000000).default(0) }
const annotations = { readOnlyHint: true, openWorldHint: false }

async function connectionStats(proxy: string) {
  const { connections } = await mihomoGetConnections()
  const active = (connections ?? []).filter((row) => row.chains?.includes(proxy))
  const since = Date.now() - 30 * 60000
  const dialFailures = getCachedMihomoLogs().filter((log) => {
    if (log.timestamp < since || !['warning', 'error'].includes(log.type)) return false
    return log.payload.match(/\bdial\s+(.{1,512}?)\s+(?:\(|\S+:\d+\s+-->)/i)?.[1] === proxy
  }).length
  return {
    name: label(proxy),
    active: active.length,
    upload: active.reduce((sum, row) => sum + row.upload, 0),
    download: active.reduce((sum, row) => sum + row.download, 0),
    dialFailures,
    since
  }
}

function usage(proxy: string, halfLifeMinutes: number) {
  const now = Date.now()
  const history = simulationHistory(2000)
  const rows = history?.filter((row) => row.chains.includes(proxy)) ?? []
  const score = rows.reduce(
    (sum, row) => sum + 2 ** (-Math.max(0, now - row.lastSeen) / (halfLifeMinutes * 60000)),
    0
  )
  return {
    name: label(proxy),
    score: history ? Number(score.toFixed(4)) : null,
    connections: rows.length,
    halfLifeMinutes,
    asOf: now
  }
}

async function external(offset: number, limit: number, provider?: string) {
  const { providers } = await mihomoProxyProviders()
  const items: (ReturnType<typeof protocol> & { id: string; proxyId: string; provider: string })[] =
    []
  let total = 0
  for (const [key, entry] of Object.entries(providers)) {
    if (entry.vehicleType === 'Compatible' || (provider && key !== provider)) continue
    for (const node of entry.proxies ?? []) {
      if (total++ < offset || items.length >= limit) continue
      const id = proxyId(key, node.name)
      items.push({ id, proxyId: id, provider: label(key), ...protocol(node) })
    }
  }
  return { total, items }
}

export function registerProxyDetails(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess
): void {
  if (!access.permissions.allowDiagnostics) return
  async function read(run: () => Promise<Record<string, unknown> | null>) {
    if (!ctx.isAuthorized()) return ctx.fail('诊断授权已失效。')
    try {
      const data = await run()
      if (!ctx.isAuthorized()) return ctx.fail('诊断授权已失效。')
      return data ? ctx.result(data) : ctx.fail('找不到该代理或策略组，或提供者中存在重名节点。')
    } catch (error) {
      if (error instanceof SelectionError) return ctx.fail(error.message)
      return ctx.fail('暂时无法读取内核代理信息。')
    }
  }

  mcp.registerTool(
    'get_proxy_protocol_status',
    {
      description: '按名称或 proxyId 查看内核上报的协议开关，缺失字段为 null。',
      annotations,
      inputSchema: namedSelector
    },
    (input) =>
      read(async () => {
        const entry = (await directory()).resolve(input)
        return { ...protocol(entry.node), ...identity(entry) }
      })
  )
  const tools = {
    get_proxy_connection_stats:
      '查看当前活动连接及其累计收发字节，统计最近 30 分钟缓存日志中明确以该名称拨号的失败次数。',
    get_proxy_failure_history: '查看内核测速历史中的失败及随后首次恢复，按时间倒序返回。',
    analyze_proxy_chain: '沿当前选择、中继、负载均衡分支和拨号代理排查环路、失效与缺失成员。'
  }
  for (const [tool, description] of Object.entries(tools)) {
    mcp.registerTool(tool, { description, inputSchema: { name }, annotations }, async ({ name }) =>
      read(async () => {
        const inventory = await proxyInventory()
        const node = inventory.proxies[name]
        if (!node) return null
        switch (tool) {
          case 'get_proxy_connection_stats':
            return connectionStats(name)
          case 'get_proxy_failure_history':
            return { name: label(name), ...failures(node) }
          default:
            return chain(name, inventory)
        }
      })
    )
  }
  mcp.registerTool(
    'get_proxy_usage_score',
    {
      description: '按最近 30 分钟最多 2000 条连接的最后观测时间指数衰减，每条连接初始计 1 分。',
      inputSchema: { name, halfLifeMinutes: z.number().min(1).max(30).default(10) },
      annotations
    },
    async ({ name, halfLifeMinutes }) =>
      read(async () =>
        (await proxyInventory()).proxies[name] ? usage(name, halfLifeMinutes) : null
      )
  )
  mcp.registerTool(
    'get_proxy_dependencies',
    {
      description: '分页查看直接依赖的候选或拨号代理，以及反向引用。',
      inputSchema: { name, ...page },
      annotations
    },
    async ({ name, offset, limit }) =>
      read(async () => {
        const inventory = await proxyInventory()
        return inventory.proxies[name] ? dependencies(name, inventory, offset, limit) : null
      })
  )
  mcp.registerTool(
    'explain_group_selection',
    {
      description: '根据策略组类型、固定状态、候选健康及延迟推断当前选择原因。',
      inputSchema: { group: name },
      annotations
    },
    async ({ group }) =>
      read(async () => {
        const inventory = await proxyInventory()
        const node = inventory.proxies[group]
        return node && 'all' in node ? explain(node, inventory) : null
      })
  )
  mcp.registerTool(
    'compare_group_candidates',
    {
      description: '按组内顺序对比候选的存活、延迟、成功率和避让状态。',
      inputSchema: { group: name, ...page },
      annotations
    },
    async ({ group, offset, limit }) =>
      read(async () => {
        const inventory = await proxyInventory()
        const node = inventory.proxies[group]
        if (!node || !('all' in node)) return null
        const { rows } = candidates(node, inventory, offset, limit)
        return {
          group: label(group),
          total: node.all.length,
          items: rows
        }
      })
  )
  mcp.registerTool(
    'list_external_proxies',
    {
      description: '分页列出外部提供者节点，稳定 ID 由提供者名与节点名生成。',
      inputSchema: { provider: name.optional(), ...page },
      annotations
    },
    async ({ provider, offset, limit }) => read(() => external(offset, limit, provider))
  )
  mcp.registerTool(
    'get_proxy_switch_history',
    {
      description:
        '查看本次观测期内最近 500 次策略变更。MCP 操作直接记录，其余由 30 秒采样推断，可能遗漏短暂切换。',
      inputSchema: { group: name.optional(), limit },
      annotations
    },
    async ({ group, limit }) => read(() => switchHistory(limit, group))
  )
}
