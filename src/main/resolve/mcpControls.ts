import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mainWindow } from '..'
import { getAxios } from '../core/mihomoApi'
import type { ManagementContext } from './mcpManagement'

const annotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
const authorizationChanged = '授权已变更，请重新连接。'

export function registerControls(mcp: McpServer, ctx: ManagementContext): void {
  if (ctx.enabled('close_connection')) {
    mcp.registerTool(
      'close_connection',
      {
        description: '关闭 list_connections 中指定 ID 的单条活动连接。',
        inputSchema: { id: z.string().uuid() },
        annotations
      },
      async ({ id }) =>
        ctx.mutate('close_connection', id, async () => {
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          const controller = await getAxios()
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          const { connections } = await controller.get<unknown, ControllerConnections>(
            '/connections'
          )
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          if (!connections?.some((connection) => connection.id === id)) {
            return ctx.fail('连接已失效，请重新查询 list_connections。')
          }
          await controller.delete(`/connections/${encodeURIComponent(id)}`)
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          return ctx.result({ id, closed: true })
        })
    )
  }

  if (ctx.enabled('flush_dns_cache')) {
    mcp.registerTool(
      'flush_dns_cache',
      {
        description: '清空 mihomo 内核的 DNS 缓存（默认）或 Fake-IP 映射缓存。',
        inputSchema: { cache: z.enum(['dns', 'fakeip']).default('dns') },
        annotations
      },
      async ({ cache }) =>
        ctx.mutate('flush_dns_cache', cache, async () => {
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          const controller = await getAxios()
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          await controller.post(`/cache/${cache}/flush`)
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          return ctx.result({ cache, flushed: true })
        })
    )
  }

  if (ctx.enabled('set_rule_enabled')) {
    mcp.registerTool(
      'set_rule_enabled',
      {
        description:
          '临时启停单条规则。原样传入 list_rules 的 index、type、payload、proxy。仅 Match 规则可传空载荷 null。',
        inputSchema: {
          index: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
          type: z.string().min(1).max(40),
          payload: z.string().min(1).max(512).nullable(),
          proxy: z.string().min(1).max(256),
          enabled: z.boolean()
        },
        annotations: { ...annotations, idempotentHint: true }
      },
      async ({ index, type, payload, proxy, enabled }) =>
        ctx.mutate('set_rule_enabled', String(index), async () => {
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          const controller = await getAxios()
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)

          // mihomo accepts only an index on PATCH. Check the same identity on both reads.
          const expectedPayload = type === 'Match' && payload === null ? '' : payload
          const disabled = !enabled
          const readRule = async () => {
            const { rules } = await controller.get<unknown, ControllerRules>('/rules')
            const rule = rules[index]
            if (
              expectedPayload !== null &&
              rule?.index === index &&
              rule.type === type &&
              rule.payload === expectedPayload &&
              rule.proxy === proxy &&
              typeof rule.extra?.disabled === 'boolean'
            ) {
              return rule
            }
            return undefined
          }

          const current = await readRule()
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          if (!current) return ctx.fail('规则已变更或无法核对，请重新查询 list_rules。')
          if (current.extra.disabled === disabled) {
            return ctx.result({ index, enabled, changed: false })
          }
          await controller.patch('/rules/disable', { [index]: disabled })
          if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('rulesUpdated')
          }
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          const updated = await readRule()
          if (!ctx.isAuthorized()) return ctx.fail(authorizationChanged)
          if (!updated || updated.extra.disabled !== disabled) {
            return ctx.fail('已提交变更，但无法确认规则状态，请重新查询 list_rules。')
          }
          return ctx.result({ index, enabled, changed: true })
        })
    )
  }
}
