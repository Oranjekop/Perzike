import { randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { getCoreMetrics, mihomoConfig, mihomoRules, mihomoVersion } from '../core/mihomoApi'
import type { McpAccess } from './mcpAccess'

const maxResponse = 256 * 1024
const maxCachedBytes = 8 * 1024 * 1024
const pageSize = 16000
type Page = { owner: string; json: string; bytes: number; timer: NodeJS.Timeout }
const pages = new Map<string, Page>()
let cachedBytes = 0

function removePage(id: string) {
  const page = pages.get(id)
  if (!page) return
  clearTimeout(page.timer)
  cachedBytes -= page.bytes
  pages.delete(id)
}

export function clearResultPages(owner?: string) {
  for (const [id, page] of pages) if (!owner || page.owner === owner) removePage(id)
}

function pageData(token: string, json: string, offset: number) {
  let end = Math.min(offset + pageSize, json.length)
  // Keep surrogate pairs together when returning a JSON fragment.
  if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--
  return {
    truncated: true,
    token,
    offset,
    nextOffset: end < json.length ? end : null,
    fragment: json.slice(offset, end),
    instruction:
      '用 read_result_page 读取 nextOffset，按顺序拼接 fragment 后解析 JSON。结果缓存 60 秒。'
  }
}

function response(value: Record<string, unknown>, text = JSON.stringify(value)) {
  return { content: [{ type: 'text' as const, text }], structuredContent: value }
}

export function toolResult(
  value: Record<string, unknown>,
  owner: string,
  isAuthorized: () => boolean
) {
  const json = JSON.stringify(value)
  const bytes = Buffer.byteLength(json)
  // JSON appears twice on the wire. The text copy escapes quotes and backslashes.
  if (bytes < 80000 || bytes + Buffer.byteLength(JSON.stringify(json)) < maxResponse - 4096)
    return response(value, json)
  if (!isAuthorized() || bytes > maxCachedBytes)
    return response({ truncated: true, bytes, error: '结果过大，请缩小查询范围或减少分页条数。' })
  while ((cachedBytes + bytes > maxCachedBytes || pages.size >= 16) && pages.size) {
    removePage(pages.keys().next().value!)
  }
  const token = randomUUID()
  const timer = setTimeout(() => removePage(token), 60000).unref()
  pages.set(token, { owner, json, bytes, timer })
  cachedBytes += bytes
  return response(pageData(token, json, 0))
}

export function guardTransport(
  transport: StreamableHTTPServerTransport,
  authorized: () => boolean,
  onResponse?: (error?: string) => void
) {
  const send = transport.send.bind(transport)
  transport.send = (message, options) => {
    const expired = !authorized()
    if ('id' in message && (expired || Buffer.byteLength(JSON.stringify(message)) > maxResponse)) {
      onResponse?.(expired ? 'expired' : 'response_limit')
      return send(
        {
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: expired ? -32001 : -32002,
            message: expired ? '客户端授权已失效。' : '响应超过 256 KiB，请缩小查询范围。'
          }
        },
        options
      )
    }
    if ('error' in message) onResponse?.('rpc_' + message.error.code)
    if ('result' in message) onResponse?.(message.result.isError ? 'tool_failed' : undefined)
    return send(message, options)
  }
}

const resources = {
  network: async () => {
    const config = await mihomoConfig()
    return { mode: config.mode, tun: config.tun?.enable, ipv6: config.ipv6 }
  },
  rules: async () => {
    const { rules } = await mihomoRules()
    return {
      total: rules.length,
      disabled: rules.filter((item) => item.extra?.disabled).length,
      hits: rules.reduce((sum, item) => sum + (item.extra?.hitCount ?? 0), 0)
    }
  },
  traffic: async () => getCoreMetrics().traffic ?? { available: false }
}

const prompts = {
  diagnose_dns: [
    '排查 DNS 解析',
    '用 get_network_summary、get_dns_statistics 检查解析状态。按需用 trace_dns 分析解析路径，标明哪些证据来自配置。'
  ],
  check_routing: [
    '检查规则分流',
    '结合 explain_connection、explain_routing、get_rule_source 比较实际策略和预测策略，说明缺少的匹配条件。'
  ],
  choose_proxy: [
    '比较代理节点',
    '结合 list_proxy_groups、get_proxy_health 和 get_policy_usage 比较可用性、延迟和使用情况，列出建议节点及依据。'
  ],
  troubleshoot_subscription: [
    '排查订阅异常',
    '检查 get_profile_update_status、get_subscription_usage、list_providers 和 compare_profiles，给出异常阶段及处理建议。'
  ]
}

export function registerDiscovery(
  mcp: McpServer,
  access: McpAccess,
  tools: string[],
  result: (value: Record<string, unknown>) => ReturnType<typeof response>,
  isAuthorized: () => boolean
) {
  const annotations = { readOnlyHint: true, openWorldHint: false }
  mcp.registerTool(
    'get_capabilities',
    {
      description: '查看当前客户端权限、到期时间、可用工具、资源、提示模板及内核信息。',
      annotations
    },
    async () => {
      const version = await mihomoVersion().catch(() => null)
      return result({
        client: access,
        tools,
        count: tools.length,
        resources: Object.keys(resources).map((name) => 'perzike://' + name),
        prompts: ['troubleshoot_proxy', ...Object.keys(prompts)],
        maxResponseBytes: maxResponse,
        core: {
          available: !!version,
          version: version?.version ?? null,
          meta: version?.meta ?? null
        }
      })
    }
  )
  mcp.registerTool(
    'read_result_page',
    {
      description: '读取本客户端超长结果的下一段。传入上页 token 和 nextOffset 作为 offset。',
      annotations,
      inputSchema: { token: z.string().uuid(), offset: z.number().int().min(0) }
    },
    async ({ token, offset }) => {
      const page = pages.get(token)
      if (!page || page.owner !== access.id || offset >= page.json.length || !isAuthorized())
        return {
          isError: true,
          content: [{ type: 'text' as const, text: '结果已过期或分页参数无效。' }]
        }
      return response(pageData(token, page.json, offset))
    }
  )
  for (const [name, load] of Object.entries(resources)) {
    const uri = 'perzike://' + name
    mcp.registerResource(name, uri, { mimeType: 'application/json' }, async () => {
      const data = await load().catch(() => ({ available: false }))
      if (!isAuthorized()) throw new Error('授权已失效')
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] }
    })
  }
  for (const [name, [description, text]] of Object.entries(prompts)) {
    mcp.registerPrompt(
      name,
      {
        description,
        argsSchema: {
          target: z
            .string()
            .trim()
            .max(254)
            .regex(/^[\p{L}\p{N}_. ()-]+$/u)
            .optional()
        }
      },
      ({ target }) => ({
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                description,
                target,
                text,
                '仅使用已授权的只读工具，主动发起网络请求前确认用户意图。'
              ]
                .filter(Boolean)
                .join(' ')
            }
          }
        ]
      })
    )
  }
}
