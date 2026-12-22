import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { queryHistory } from './mcpTrafficStore'
import type { SiteMetrics, SiteQuery } from './mcpSiteAnalysis'

const dimensions = [
  'process',
  'device',
  'host',
  'ip',
  'node',
  'policyGroup',
  'interface',
  'subscription',
  'provider',
  'route',
  'network'
] as const
type Dimension = (typeof dimensions)[number]
export type Sample = Record<Dimension, string> & {
  site?: SiteMetrics
  hour: number
  upload: number
  download: number
  connections: number
  firstSeen: number
  lastUsed: number
}
const value = z.string().trim().min(1).max(253).optional()
const filters = {
  process: value,
  device: value,
  host: value,
  ip: value,
  node: value,
  policyGroup: value,
  interface: value,
  subscription: value,
  provider: value,
  route: z.enum(['direct', 'proxy', 'unknown']).optional(),
  network: z.enum(['tcp', 'udp']).optional()
}
const filterSchema = z.object(filters)
const period = z.enum(['today', 'yesterday', 'thisMonth', 'lastMonth', 'all'])
const page = {
  limit: z.number().int().min(1).max(500).default(50),
  offset: z.number().int().min(0).max(100000).default(0)
}
const records = { ...filters, ...page, period: period.default('today') }
const hourly = { ...filters, ...page, hours: z.number().int().min(1).max(2160).default(24) }
const report = z.object({ ...records, format: z.enum(['json', 'csv']).default('json') })
export type HistoryQuery = {
  kind: 'records' | 'compare' | 'anomalies' | 'sites'
  site?: SiteQuery
  keys: (Dimension | 'hour')[]
  filters: z.infer<typeof filterSchema>
  period: z.infer<typeof period>
  limit: number
  offset: number
  hours?: number
  multiplier?: number
  minBytes?: number
}
export type TrafficJob = {
  id: string
  clients: string[]
  clientId?: string
  days: number
  rows: Sample[]
  lost: number
  clear: boolean
  query?: HistoryQuery
}

type Options = z.infer<typeof filterSchema> &
  Partial<Omit<HistoryQuery, 'keys' | 'filters' | 'kind'>>
function request(
  input: Options,
  keys: HistoryQuery['keys'] = [],
  kind: HistoryQuery['kind'] = 'records'
): HistoryQuery {
  return {
    kind,
    keys,
    filters: filterSchema.parse(input),
    period: input.period ?? 'all',
    limit: input.limit ?? 50,
    offset: input.offset ?? 0,
    hours: input.hours,
    minBytes: input.minBytes,
    multiplier: input.multiplier
  }
}
function csv(rows: Record<string, string | number>[]) {
  const columns = [
    'hour',
    ...dimensions,
    'upload',
    'download',
    'connections',
    'firstSeen',
    'lastUsed',
    'total'
  ]
  function cell(value: string | number) {
    if (typeof value === 'number') return String(value)
    const safe = /^\s*[=+@-]/.test(value) ? "'" + value : value
    return '"' + safe.replaceAll('"', '""') + '"'
  }
  return [
    columns.join(','),
    ...rows.map((row) => columns.map((key) => cell(row[key])).join(','))
  ].join('\r\n')
}
export async function exportTrafficReport(
  input: z.input<typeof report>,
  isAuthorized: () => boolean,
  clientId: string
) {
  const parsed = report.parse(input)
  const data = (await queryHistory(request(parsed), isAuthorized, clientId)) as Record<
    string,
    unknown
  > & {
    rows: Record<string, string | number>[]
    total: number
    nextOffset: number | null
  }
  const { rows, ...meta } = data
  return {
    ...meta,
    format: parsed.format,
    content: parsed.format === 'csv' ? csv(rows) : JSON.stringify(rows)
  }
}

export function registerTrafficHistory(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean,
  clientId: string
) {
  const annotations = { readOnlyHint: true, openWorldHint: false }
  const scope =
    ' 仅授权期间采样，跨授权边界的增量不计入新授权。按本地小时合并，时间为毫秒，流量为字节，缺测不补零。device 为来源 IP，ip 为目标 IP，node 为出站节点，policyGroup 为最外层策略组，subscription 为活动配置 ID，provider 为节点提供者（DIRECT 直连，unknown 未知或重名）。文本包含匹配。'
  const fail = () => ({
    isError: true,
    content: [{ type: 'text' as const, text: '流量历史不可用、查询繁忙或授权已变更。' }]
  })
  async function run(query: HistoryQuery) {
    try {
      const data = await queryHistory(query, isAuthorized, clientId)
      return isAuthorized() ? result(data) : fail()
    } catch {
      return fail()
    }
  }
  mcp.registerTool(
    'get_traffic_records',
    { description: '按小时倒序分页读取多维流量记录。' + scope, inputSchema: records, annotations },
    async (input) => run(request(input))
  )
  mcp.registerTool(
    'get_traffic_matrix',
    {
      description: '按两个不同维度交叉汇总，按流量倒序分页。' + scope,
      inputSchema: { ...records, groupBy: z.enum(dimensions), thenBy: z.enum(dimensions) },
      annotations
    },
    async (input) => {
      if (input.groupBy === input.thenBy)
        return { isError: true, content: [{ type: 'text' as const, text: '请选择两个不同维度。' }] }
      return run(request(input, [input.groupBy, input.thenBy]))
    }
  )
  mcp.registerTool(
    'get_policy_hourly_traffic',
    {
      description: '按出站节点或策略组读取最近 hours 个小时的流量（包含当前小时）。' + scope,
      inputSchema: { ...hourly, groupBy: z.enum(['node', 'policyGroup']).default('node') },
      annotations
    },
    async (input) => run(request(input, ['hour', input.groupBy]))
  )
  for (const [name, key, label] of [
    ['get_process_traffic_history', 'process', '进程'],
    ['get_device_traffic_history', 'device', '设备'],
    ['get_host_traffic_history', 'host', '主机']
  ] as const) {
    mcp.registerTool(
      name,
      {
        description: '按' + label + '读取最近 hours 个小时的流量（包含当前小时）。' + scope,
        inputSchema: hourly,
        annotations
      },
      async (input) => run(request(input, ['hour', key]))
    )
  }
  mcp.registerTool(
    'get_subscription_traffic_breakdown',
    {
      description: '按配置、提供者与路由汇总用量，非服务商账单。' + scope,
      inputSchema: records,
      annotations
    },
    async (input) => run(request(input, ['subscription', 'provider', 'route']))
  )
  mcp.registerTool(
    'compare_traffic_periods',
    {
      description:
        '比较今天与昨天、本月至今与整个上月，ratio 为相对变化，缺样本时返回 null。' + scope,
      inputSchema: filters,
      annotations
    },
    async (input) => run(request(input, [], 'compare'))
  )
  mcp.registerTool(
    'analyze_traffic_anomalies',
    {
      description:
        '筛选小时总量达到 minBytes 且至少为此前最多24个有数据小时平均值 multiplier 倍的时段，至少需3个基线样本。' +
        scope,
      inputSchema: {
        ...hourly,
        hours: hourly.hours.default(168),
        multiplier: z.number().min(1).max(1000).default(3),
        minBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(1048576)
      },
      annotations
    },
    async (input) => run(request(input, [], 'anomalies'))
  )
  mcp.registerTool(
    'export_traffic_report',
    {
      description: '分页返回 CSV（每页含表头）或 JSON 数组文本，按 nextOffset 续取。' + scope,
      inputSchema: report.shape,
      annotations
    },
    async (input) => {
      try {
        const data = await exportTrafficReport(input, isAuthorized, clientId)
        return isAuthorized() ? result(data) : fail()
      } catch {
        return fail()
      }
    }
  )
}
