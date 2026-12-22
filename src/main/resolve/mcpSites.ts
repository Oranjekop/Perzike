import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getCachedMihomoLogs } from '../utils/log'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import type { SiteQuery } from './mcpSiteAnalysis'
import { queryHistory } from './mcpTrafficStore'

const host = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .transform((value) => value.toLowerCase().replace(/\.$/, ''))
  .pipe(
    z
      .string()
      .min(1)
      .regex(/^[^\s/@?#]+$/)
  )
const node = z.string().trim().min(1).max(253)
const common = {
  hours: z.number().int().min(1).max(2160).default(24),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).max(100000).default(0),
  minSamples: z.number().int().min(1).max(10000).default(3)
}
const specific = { ...common, host }
const scope =
  ' 按授权期间实际出站流量统计。速度为有下载的采样区间字节/秒，首下载和首 1 MB（百万字节）为从连接开始到观测到阈值的平均时间上界，缺测为 null。minSamples 为首下载样本门槛。切换按同配置同组非重叠记录估算，小时合并可能漏计。dialErrors 仅计站点首次观测后缓存中的拨号错误，无法归因到具体节点。'

function dialErrors() {
  const errors: SiteQuery['dialErrors'] = []
  for (const log of getCachedMihomoLogs()) {
    if (log.type !== 'warning' && log.type !== 'error') continue
    if (!/\bdial\b/i.test(log.payload)) continue
    const domain = log.payload.match(/-->\s+([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)\.?(?=:\d+|\s|$)/i)?.[1]
    if (domain) errors.push({ domain: domain.toLowerCase(), time: log.timestamp })
  }
  return errors
}

export function registerSites(mcp: McpServer, ctx: ManagementContext, access: McpAccess) {
  if (!access.permissions.allowDiagnostics || !access.permissions.allowHistory) return
  const annotations = { readOnlyHint: true, openWorldHint: false }
  function register(tool: string, description: string, inputSchema: typeof common & z.ZodRawShape) {
    mcp.registerTool(
      tool,
      { description: description + scope, inputSchema, annotations },
      async (input) => {
        if (!ctx.isAuthorized()) return ctx.fail('授权已变更。')
        const { hours, ...options } = input
        try {
          const data = await queryHistory(
            {
              kind: 'sites',
              period: 'all',
              keys: [],
              filters: {},
              hours,
              limit: options.limit,
              offset: options.offset,
              site: { ...options, tool, dialErrors: dialErrors() }
            },
            ctx.isAuthorized,
            access.id
          )
          return ctx.isAuthorized() ? ctx.result(data) : ctx.fail('授权已变更。')
        } catch {
          return ctx.fail('站点流量历史不可用、查询繁忙或授权已变更。')
        }
      }
    )
  }
  register(
    'get_site_policy_stats',
    '按站点的配置、策略组、提供者和实际出站节点统计流量及连接。',
    specific
  )
  register(
    'get_site_network_quality',
    '查看站点各节点传输速度、首下载、首 1 MB、失败和前后半段趋势。',
    specific
  )
  register(
    'recommend_site_proxy',
    '依据站点历史传输速度和样本可信度推荐代理，仅提供建议。',
    specific
  )
  register('compare_site_proxies', '对比站点指定代理节点的历史传输质量，列出缺少样本的节点。', {
    ...specific,
    nodes: z
      .array(node)
      .min(2)
      .max(20)
      .refine((names) => new Set(names).size === names.length)
  })
  register('get_site_policy_history', '按小时倒序查询站点的策略组与实际节点。', specific)
  register('explain_site_selection', '解释站点最近观测的出站路径和历史推荐依据。', specific)
  register('detect_slow_sites', '按下载速度升序列出低于指定字节/秒的站点。', {
    ...common,
    belowBytesPerSecond: z.number().int().positive().max(1e12).default(131072)
  })
  register('detect_unstable_routes', '按观测切换次数降序列出频繁换节点的站点。', {
    ...common,
    minSwitches: z.number().int().min(1).max(100000).default(2)
  })
  register('analyze_service_domains', '按流量分析指定域名及其点分子域。', { ...specific })
  register(
    'simulate_site_optimization',
    '用指定节点或推荐节点的历史下载速度与站点总体速度比较，估算变化，不修改配置。',
    { ...specific, targetNode: node.optional() }
  )
}
