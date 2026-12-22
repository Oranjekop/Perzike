import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { getCachedMihomoLogs } from '../utils/log'
import type { McpAccess } from './mcpAccess'
import { severities, speedEvents } from './mcpEvents'
import { changeDiagnostics, diagnosticPatch, diagnosticSettings } from './mcpLogSettings'
import { readLogbook } from './mcpLogStore'
import type { ManagementContext } from './mcpManagement'
export { setLogbookEnabled, recordOperation } from './mcpLogStore'

const annotations = { readOnlyHint: true, openWorldHint: false }
const limit = z.number().int().min(1).max(50).default(20)
const timestamp = z
  .union([
    z.number().int().min(0).max(8640000000000000),
    z
      .string()
      .datetime({ offset: true })
      .transform((value) => Date.parse(value))
      .pipe(z.number().finite())
  ])
  .optional()
const range = { since: timestamp, until: timestamp }
export { range, errorType, message }
const keyword = z.string().trim().min(1).max(128).toLowerCase().optional()
const watch = {
  cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  timeoutMs: z.number().int().min(0).max(15000).default(5000),
  limit
}
const logWatch = z.object({
  ...watch,
  level: z.enum(['debug', 'info', 'warning', 'error']).optional(),
  keyword
})
const revoked = 'MCP 授权已变更或请求已取消。'
const busy = '并发等待过多，请稍后重试。'
const invalidRange = '开始时间不能晚于结束时间。'
const unavailable = '日志簿不可用，请检查历史权限和存储。'
let waiting = 0

function message(payload: string): string {
  return payload
    .slice(0, 2048)
    .replace(/[\p{C}]/gu, ' ')
    .replace(
      /(?:authorization|cookie|pass(?:word|wd)?|token|secret|api[-_ ]?key|bearer|uuid|credential|private[-_ ]?key|user(?:name)?["']?\s*[:=]|[a-z]:\\|\/(?:Users|home)\/).*/i,
      '[已隐藏]'
    )
    .replace(/\S+/g, (word) => (/[@?=\\/]|[\w-]{32,}/.test(word) ? '[已隐藏]' : word))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP]')
    .replace(/(?:[\da-f]{0,4}:){2,}[\da-f:]*/gi, '[IP]')
    .slice(0, 512)
}

async function watchLogs(
  ctx: ManagementContext,
  query: z.infer<typeof logWatch>,
  signal: AbortSignal
) {
  if (waiting >= 16) return ctx.fail(busy)
  waiting++
  try {
    const deadline = performance.now() + query.timeoutMs
    let cursor = query.cursor
    // The shared cache includes both stdout during startup and the live WebSocket.
    for (;;) {
      if (signal.aborted || !ctx.isAuthorized()) return ctx.fail(revoked)
      const cache = getCachedMihomoLogs()
      const last = cache.at(-1)?.seq ?? 0
      cursor ??= last
      const expired = cursor > last || cursor < (cache[0]?.seq ?? 1) - 1
      const logs: { cursor: number; timestamp: number; type: LogLevel; payload: string }[] = []
      let hasMore = false
      if (expired || last > cursor) {
        for (const log of cache) {
          if (!expired && log.seq <= cursor) continue
          if (query.level && query.level !== log.type) continue
          const payload = message(log.payload)
          if (query.keyword && !payload.toLowerCase().includes(query.keyword)) continue
          if (logs.length === query.limit) {
            hasMore = true
            break
          }
          logs.push({ cursor: log.seq, timestamp: log.timestamp, type: log.type, payload })
        }
      }
      const remaining = deadline - performance.now()
      if (logs.length || expired || remaining <= 0)
        return ctx.result({
          logs,
          cursor: hasMore ? logs.at(-1)?.cursor : last,
          hasMore,
          expired,
          timedOut: !expired && !logs.length && query.timeoutMs > 0
        })
      cursor = last
      await delay(Math.min(remaining, 250), undefined, { signal }).catch(() => {})
    }
  } finally {
    waiting--
  }
}

function errorType(payload: string): string {
  if (/dns|no such host|resolve|lookup/i.test(payload)) return 'dns'
  if (/tls|certificate|x509|handshake/i.test(payload)) return 'tls'
  if (/timeout|timed out|deadline exceeded/i.test(payload)) return 'timeout'
  if (/connection refused/i.test(payload)) return 'refused'
  if (/reset by peer|broken pipe|unexpected EOF/i.test(payload)) return 'reset'
  if (/unreachable|no route to host/i.test(payload)) return 'unreachable'
  if (/authentication|unauthorized|forbidden/i.test(payload)) return 'authentication'
  return 'other'
}

function errorSummary(since = 0, until = Infinity, count = 20) {
  const types = new Map<string, number>()
  const proxies = new Map<string, number>()
  const domains = new Map<string, number>()
  function increment(map: Map<string, number>, name: string): void {
    map.set(name, (map.get(name) ?? 0) + 1)
  }
  function top(map: Map<string, number>) {
    return [...map]
      .sort((a, b) => b[1] - a[1])
      .slice(0, count)
      .map(([name, count]) => ({ name, count }))
  }
  const groups = new Map<
    string,
    { level: LogLevel; message: string; count: number; lastSeen: number }
  >()
  let errors = 0
  let warnings = 0
  for (const log of getCachedMihomoLogs()) {
    if (log.timestamp < since || log.timestamp > until) continue
    if (log.type === 'warning') warnings++
    else if (log.type === 'error') errors++
    else continue
    const payload = message(log.payload)
    increment(types, errorType(payload))
    // A dial label can be a policy group. Do not infer the selected node.
    const proxy = payload
      .match(/\b(?:dial|using)\s+([^()[\]<>]{1,96}?)\s+(?:\(|\[IP\]:\d+\s+-->)/i)?.[1]
      ?.trim()
    const domain = payload.match(/-->\s+([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)\.?(?=:\d+|\s|$)/i)?.[1]
    if (proxy) increment(proxies, proxy)
    if (domain) increment(domains, domain.toLowerCase())
    const key = log.type + ' ' + payload
    const group = groups.get(key) ?? { level: log.type, message: payload, count: 0, lastSeen: 0 }
    group.count++
    group.lastSeen = Math.max(group.lastSeen, log.timestamp)
    groups.set(key, group)
  }
  return {
    errors,
    warnings,
    total: errors + warnings,
    byType: top(types),
    byProxy: top(proxies),
    byDomain: top(domains),
    distinct: groups.size,
    groups: [...groups.values()]
      .sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
      .slice(0, count)
  }
}

export function registerLogbook(mcp: McpServer, ctx: ManagementContext, access: McpAccess): void {
  if (ctx.enabled('watch_logs'))
    mcp.registerTool(
      'watch_logs',
      {
        description:
          '限时等待新增脱敏内核日志。省略 cursor 从现在开始，传返回的 cursor 续读，expired 表示缓存截断。',
        inputSchema: logWatch.shape,
        annotations
      },
      async (query, { signal }) => watchLogs(ctx, query, signal)
    )
  if (ctx.enabled('watch_speed'))
    mcp.registerTool(
      'watch_speed',
      {
        description:
          '限时等待实时上下行速度采样（字节/秒）。省略 cursor 从现在开始，传返回的 cursor 续读。',
        inputSchema: watch,
        annotations
      },
      async (query, { signal }) => {
        if (!ctx.isAuthorized()) return ctx.fail(revoked)
        const page = await speedEvents.watch(query, () => true, signal)
        if (!ctx.isAuthorized() || signal.aborted) return ctx.fail(revoked)
        if (!page) return ctx.fail(busy)
        const { items, ...meta } = page
        return ctx.result({ ...meta, samples: items })
      }
    )
  if (ctx.enabled('get_error_summary'))
    mcp.registerTool(
      'get_error_summary',
      {
        description:
          '按错误类型、日志标明的节点或策略组、目标域名及脱敏消息汇总内核缓存中的错误和警告。无法识别的节点或域名不计入对应分组。',
        inputSchema: { ...range, limit },
        annotations
      },
      async ({ since, until, limit }) => {
        if (!ctx.isAuthorized()) return ctx.fail(revoked)
        if ((since ?? 0) > (until ?? Infinity)) return ctx.fail(invalidRange)
        return ctx.result(errorSummary(since, until, limit))
      }
    )
  if (ctx.enabled('get_diagnostic_settings'))
    mcp.registerTool(
      'get_diagnostic_settings',
      {
        description: '读取内核与实时日志等级、文件保存开关、保留天数、单文件大小和界面条数限制。',
        inputSchema: {},
        annotations
      },
      async () => {
        if (!ctx.isAuthorized()) return ctx.fail(revoked)
        try {
          const settings = await diagnosticSettings()
          return ctx.isAuthorized() ? ctx.result(settings) : ctx.fail(revoked)
        } catch {
          return ctx.fail('读取诊断设置失败。')
        }
      }
    )
  if (ctx.enabled('set_diagnostic_settings'))
    mcp.registerTool(
      'set_diagnostic_settings',
      {
        description: '修改日志等级和日志保存限制，实时等级设为 null 时跟随内核。',
        inputSchema: diagnosticPatch.shape,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (input) =>
        ctx.mutate('set_diagnostic_settings', 'logs', () => changeDiagnostics(ctx, input))
    )

  if (ctx.enabled('get_logbook_detail'))
    mcp.registerTool(
      'get_logbook_detail',
      {
        description: '按日志簿 id 查询事件以及前后一分钟内相邻的可见事件。',
        inputSchema: { id: z.string().uuid() },
        annotations
      },
      async ({ id }) => {
        const book = await readLogbook(access.id)
        if (!ctx.isAuthorized()) return ctx.fail(revoked)
        if (!book) return ctx.fail(unavailable)
        const index = book.entries.findIndex((item) => item.id === id)
        if (index < 0) return ctx.fail('记录不存在或已过期。')
        const entry = book.entries[index]
        const context = book.entries
          .slice(Math.max(0, index - 5), index + 6)
          .filter((row) => row.id !== id && Math.abs(row.timestamp - entry.timestamp) <= 60000)
        return ctx.result({ entry, context })
      }
    )
  const descriptions = {
    get_logbook: '倒序查询最近七天最多 4000 条结构化事件和可见操作。',
    get_core_restart_history: '查询内核启停、重启、失败和恢复事件。',
    get_network_history: '查询网络在线、离线及网络设置变更事件。',
    get_operation_history: '查询管理操作结果，独立客户端仅可查自己的操作。',
    export_diagnostics: '分页导出脱敏诊断 JSON。具备诊断权限时包含日志设置及缓存错误汇总。'
  }
  for (const name of Object.keys(descriptions) as (keyof typeof descriptions)[]) {
    if (!ctx.enabled(name)) continue
    mcp.registerTool(
      name,
      {
        description: descriptions[name],
        annotations,
        inputSchema: {
          ...range,
          limit,
          offset: z.number().int().min(0).max(100000).default(0),
          kind: z.enum(['core', 'network', 'profile', 'operation']).optional(),
          severity: z.enum(severities).optional(),
          keyword
        }
      },
      async ({ since = 0, until = Infinity, limit, offset, kind, severity, keyword }) => {
        if (since > until) return ctx.fail(invalidRange)
        const book = await readLogbook(access.id)
        if (!ctx.isAuthorized()) return ctx.fail(revoked)
        if (!book) return ctx.fail(unavailable)
        const selected = book.entries.filter((row) => {
          if (
            row.timestamp < since ||
            row.timestamp > until ||
            (kind && row.kind !== kind) ||
            (severity && row.severity !== severity)
          )
            return false
          const action = row.kind === 'operation' ? row.operation : row.action
          if (keyword && !(row.kind + ' ' + action).includes(keyword)) return false
          if (name === 'get_operation_history') return row.kind === 'operation'
          if (name === 'get_core_restart_history')
            return row.kind === 'core' || action === 'restart_core'
          if (name === 'get_network_history')
            return (
              row.kind === 'network' ||
              ['set_mode', 'set_system_proxy', 'set_tun', 'flush_dns_cache'].includes(action)
            )
          return true
        })
        const page = selected.slice(offset, offset + limit)
        const meta = {
          total: selected.length,
          nextOffset: offset + limit < selected.length ? offset + limit : null,
          pending: book.pending
        }
        if (name === 'get_operation_history') return ctx.result({ ...meta, operations: page })
        if (name === 'export_diagnostics') {
          const diagnostics = ctx.enabled('get_diagnostic_settings')
            ? {
                settings: await diagnosticSettings().catch(() => null),
                summary: errorSummary(since, until)
              }
            : null
          if (!ctx.isAuthorized()) return ctx.fail(revoked)
          return ctx.result({
            ...meta,
            exportedAt: new Date().toISOString(),
            entries: page,
            diagnostics
          })
        }
        return ctx.result({ ...meta, entries: page })
      }
    )
  }
}
