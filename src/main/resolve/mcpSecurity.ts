import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { active, localAccess, type McpAccess, type StoredSettings } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'

type Reason = 'forbidden' | 'authentication_failed' | 'rate_limit' | 'banned'
type Event = { time: number; address: string; reason: Reason; clientId?: string }
const events: Event[] = []
const activity = new Map<string, { lastUsed: number; requests: number; remote: boolean }>()
const failures = new Map<string, { start: number; count: number; until: number }>()

function prune(now: number) {
  for (const [address, record] of failures) {
    if (record.until ? record.until <= now : now - record.start >= 60000) failures.delete(address)
  }
}

export function recordSecurityEvent(address: string, reason: Reason, clientId?: string) {
  events.push({ time: Date.now(), address, reason, clientId })
  if (events.length > 500) events.shift()
}

export function recordAccess(access: McpAccess, address: string) {
  if (access.remote) failures.delete(address)
  activity.set(access.id, {
    lastUsed: Date.now(),
    requests: (activity.get(access.id)?.requests ?? 0) + 1,
    remote: access.remote
  })
}

export function remainingBan(address: string) {
  return Math.max(0, Math.ceil(((failures.get(address)?.until ?? 0) - Date.now()) / 1000))
}

export function failedAccess(address: string, remote: boolean) {
  recordSecurityEvent(address, 'authentication_failed')
  if (!remote) return
  const now = Date.now()
  prune(now)
  const item = failures.get(address) ?? { start: now, count: 0, until: 0 }
  if (++item.count >= 8) {
    item.until = now + 300000
    recordSecurityEvent(address, 'banned')
  }
  if (!failures.has(address) && failures.size >= 1024)
    failures.delete(failures.keys().next().value!)
  failures.set(address, item)
}

export function refreshSecurity(settings: StoredSettings) {
  const ids = new Set(['local', ...settings.clients.map((client) => client.id)])
  for (const id of activity.keys()) if (!ids.has(id)) activity.delete(id)
  if (!settings.enabled) {
    failures.clear()
    activity.clear()
    events.length = 0
  }
}

export function registerSecurity(mcp: McpServer, ctx: ManagementContext, settings: StoredSettings) {
  const annotations = { readOnlyHint: true, openWorldHint: false }
  const offset = z.number().int().min(0).max(1024).default(0)
  const limit = z.number().int().min(1).max(100).default(50)
  if (ctx.enabled('get_mcp_clients'))
    mcp.registerTool(
      'get_mcp_clients',
      {
        description: '查看接入客户端、权限、有效期和本次运行最近成功鉴权时间及请求次数。',
        annotations
      },
      async () =>
        ctx.result({
          clients: [
            {
              id: 'local',
              name: 'local',
              remote: false,
              permissions: localAccess(settings).permissions
            },
            ...settings.clients
          ].map((client) => ({
            id: client.id,
            name: client.name,
            remote: client.remote,
            expiresAt: 'expiresAt' in client ? client.expiresAt : null,
            active: 'expiresAt' in client ? active(client) : true,
            permissions: client.permissions,
            activity: activity.get(client.id) ?? null
          }))
        })
    )
  if (ctx.enabled('get_security_events'))
    mcp.registerTool(
      'get_security_events',
      {
        description: '倒序查询本次运行最近500条MCP访问拒绝、鉴权失败、限流和封禁记录。',
        annotations,
        inputSchema: {
          offset,
          limit,
          reason: z.enum(['forbidden', 'authentication_failed', 'rate_limit', 'banned']).optional()
        }
      },
      async ({ offset, limit, reason }) => {
        const rows = events.filter((row) => !reason || reason === row.reason).reverse()
        return ctx.result({ total: rows.length, events: rows.slice(offset, offset + limit) })
      }
    )
  if (ctx.enabled('list_access_bans'))
    mcp.registerTool(
      'list_access_bans',
      {
        description: '列出当前MCP局域网临时封禁。60秒内连续8次鉴权失败封禁5分钟。',
        annotations,
        inputSchema: { offset, limit }
      },
      async ({ offset, limit }) => {
        prune(Date.now())
        const rows = Array.from(failures, ([address, { until }]) => ({ address, until })).filter(
          (row) => row.until
        )
        return ctx.result({ total: rows.length, bans: rows.slice(offset, offset + limit) })
      }
    )
  if (ctx.enabled('clear_access_ban'))
    mcp.registerTool(
      'clear_access_ban',
      {
        description: '解除指定来源的MCP局域网临时封禁。',
        inputSchema: { address: z.string().ip({ version: 'v4' }) },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      async ({ address }) =>
        ctx.mutate('clear_access_ban', address, async () => {
          if (!ctx.isAuthorized() || !remainingBan(address))
            return ctx.fail('来源未被封禁或授权已失效。')
          failures.delete(address)
          return ctx.result({ address, cleared: true })
        })
    )
}
