import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import { z } from 'zod'
import { permissionSchema, toolGroup, type McpAccess } from './mcpAccess'
import { toolMetadata } from './mcpToolGuide'
import type { ManagementContext } from './mcpManagement'

const discovery = new Set([
  'get_capabilities',
  'read_result_page',
  'get_mcp_server_status',
  'get_mcp_permissions',
  'get_mcp_tool_details',
  'search_mcp_tools',
  'diagnose_mcp_connection'
])
export function category(name: string): McpToolGroup {
  if (
    discovery.has(name) ||
    /^get_mcp_tool_|^recommend_mcp_tools$|^get_mcp_(compatibility|api_changes|session_summary)$/.test(
      name
    )
  )
    return 'basic'
  if (name.includes('automation')) return 'management'
  if (
    /site_policy|site_network|site_prox|site_selection|slow_sites|unstable_routes|service_domains|site_optimization/.test(
      name
    )
  )
    return 'network'
  if (
    /performance|throughput|resource_usage|memory_growth|cpu_spikes|monitoring_metrics|storage_usage|cache_statistics/.test(
      name
    ) &&
    !name.includes('capture') &&
    !name.includes('proxy') &&
    !name.startsWith('benchmark')
  )
    return 'management'
  if (
    /^(get_status|get_active_profile|list_profiles|list_proxy_groups|get_traffic_summary|get_network_summary|get_profile_update_status|get_proxy_health|list_providers|get_traffic_trend|get_traffic_ranking|list_operations)$/.test(
      name
    )
  )
    return 'basic'
  if (
    /^(set_device_alias|set_|restart_|select_|clear_|restore_|close_|manage_|switch_|flush_|reload_)|_mcp_|security|access_ban/.test(
      name
    ) &&
    !/override|rule|capture|profile/.test(name)
  )
    return 'management'
  if (
    /subscription|profile_update|provider|external_resource|resource_history|^(update_profile|switch_profile|update_geo_database)$/.test(
      name
    )
  )
    return 'subscriptions'
  if (/rule|routing|geoip|simulate_config_change/.test(name)) return 'rules'
  if (/config|override|profile/.test(name)) return 'config'
  if (
    /traffic|device|capture|connection|speed|policy_usage|neighbor/.test(name) &&
    !/connectivity/.test(name)
  )
    return 'traffic'
  if (/operation_history|diagnostic_settings|core_restart/.test(name)) return 'management'
  return 'network'
}

export function filterCatalog(
  mcp: McpServer,
  access: McpAccess,
  names: string[],
  catalog = new Map<string, RegisteredTool>()
) {
  const disabled = new Set(access.disabledTools)
  const register = mcp.registerTool.bind(mcp)
  mcp.registerTool = (name, options, callback) => {
    const tool = register(name, options, callback)
    if (
      disabled.has(name) ||
      (access.toolGroups && !discovery.has(name) && !access.toolGroups.includes(category(name)))
    ) {
      tool.remove()
    } else {
      names.push(name)
      catalog.set(name, tool)
    }
    return tool
  }
  return catalog
}

type Stats = { calls: number; failed: number; totalMs: number; lastCall: number }
type Failure = { name: string; time: number; reason: string }
type Usage = { lastSeen: number; calls: number; tools: Map<string, Stats>; errors: Failure[] }
const clients = new Map<string, Usage>()
export function usageFor(id: string) {
  return clients.get(id)
}

// Derive prerequisites from the same registration paths used by tools/list.
const prerequisites = new Map<string, (keyof McpPermissions)[]>()
let registeredNames: ((permissions: McpPermissions) => string[]) | undefined
export function configurePermissionLookup(list: (permissions: McpPermissions) => string[]) {
  registeredNames = list
  prerequisites.clear()
}
export function requiredPermissions(name: string): (keyof McpPermissions)[] {
  if (!prerequisites.size && registeredNames) {
    const keys = permissionSchema.keyof().options
    const full = permissionSchema.parse(Object.fromEntries(keys.map((key) => [key, true])))
    const names = registeredNames(full)
    for (const tool of names) prerequisites.set(tool, [])
    for (const key of keys) {
      const available = new Set(registeredNames({ ...full, [key]: false }))
      for (const tool of names) if (!available.has(tool)) prerequisites.get(tool)!.push(key)
    }
  }
  return prerequisites.get(name) ?? []
}

export function panelRows(catalog: Map<string, RegisteredTool>, id: string) {
  const usage = usageFor(id)
  return Array.from(catalog, ([name, tool]) => {
    const schema = tool.inputSchema && normalizeObjectSchema(tool.inputSchema)
    const inputSchema = schema
      ? toJsonSchemaCompat(schema, { pipeStrategy: 'input', strictUnions: true })
      : { type: 'object', properties: {} }
    const stats = usage?.tools.get(name)
    return {
      name,
      description: tool.description ?? '',
      parameters: Object.keys(inputSchema.properties ?? {}),
      calls: stats?.calls ?? 0,
      failed: stats?.failed ?? 0,
      averageMs: stats?.calls ? stats.totalMs / stats.calls : 0,
      bytes: Buffer.byteLength(
        JSON.stringify({
          name,
          description: tool.description,
          inputSchema,
          annotations: tool.annotations,
          execution: tool.execution,
          _meta: tool._meta
        })
      )
    }
  })
}
export function pruneActivity(ids: Set<string>) {
  for (const id of clients.keys()) if (!ids.has(id)) clients.delete(id)
}
export function getMcpActivity() {
  return Object.fromEntries(
    Array.from(clients, ([id, { lastSeen, calls }]) => [id, { lastSeen, calls }])
  )
}

export function trackRequest(id: string, name: unknown, tools: string[]) {
  const usage: Usage = clients.get(id) ?? { lastSeen: 0, calls: 0, tools: new Map(), errors: [] }
  usage.lastSeen = Date.now()
  clients.set(id, usage)
  if (typeof name !== 'string') return
  const key = tools.includes(name) ? name : 'unknown'
  const start = performance.now()
  let recorded = false
  return (error?: string) => {
    if (recorded) return
    recorded = true
    usage.calls++
    const stats = usage.tools.get(key) ?? { calls: 0, failed: 0, totalMs: 0, lastCall: 0 }
    stats.calls++
    stats.totalMs += performance.now() - start
    stats.lastCall = Date.now()
    usage.tools.set(key, stats)
    if (error) {
      stats.failed++
      usage.errors.unshift({ name: key, time: stats.lastCall, reason: error })
      if (usage.errors.length > 100) usage.errors.pop()
    }
  }
}

export function registerCatalog(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess,
  catalog: Map<string, RegisteredTool>,
  status: () => Record<string, unknown>
) {
  const annotations = { readOnlyHint: true, openWorldHint: false }
  const summary = (name: string, tool: RegisteredTool) => ({
    name,
    description: tool.description,
    group: discovery.has(name) ? 'discovery' : category(name),
    readOnly: tool.annotations?.readOnlyHint === true,
    external: tool.annotations?.openWorldHint === true
  })
  mcp.registerTool(
    'get_mcp_server_status',
    { description: '查看 MCP 服务版本、监听状态和当前客户端的工具数量。', annotations },
    () => ctx.result({ ...status(), tools: catalog.size })
  )
  mcp.registerTool(
    'get_mcp_permissions',
    { description: '查看本客户端的授权、工具分组、有效期与实际可用工具。', annotations },
    () => ctx.result({ ...access, tools: [...catalog.keys()] })
  )
  mcp.registerTool(
    'diagnose_mcp_connection',
    { description: '检查当前请求的接入方式、监听、认证和证书状态。', annotations },
    () =>
      ctx.result({
        ...status(),
        authenticated: ctx.isAuthorized(),
        remote: access.remote,
        expiresAt: access.expiresAt ?? null,
        tools: catalog.size
      })
  )
  mcp.registerTool(
    'get_mcp_tool_details',
    {
      description: '查看已授权工具的参数结构、约束和读写属性。',
      annotations,
      inputSchema: { name: z.string().min(1).max(128) }
    },
    ({ name }) => {
      const tool = catalog.get(name)
      if (!tool) return ctx.fail('当前客户端没有此工具。')
      const schema = tool.inputSchema && normalizeObjectSchema(tool.inputSchema)
      return ctx.result({
        ...summary(name, tool),
        ...toolMetadata(name, tool, catalog),
        inputSchema: schema
          ? toJsonSchemaCompat(schema, { pipeStrategy: 'input', target: 'jsonSchema7' })
          : { type: 'object', properties: {} }
      })
    }
  )
  mcp.registerTool(
    'search_mcp_tools',
    {
      description: '按任务关键词、工具组和只读属性搜索已授权工具。',
      annotations,
      inputSchema: {
        query: z.string().trim().max(100).default(''),
        group: toolGroup.optional(),
        readOnly: z.boolean().optional(),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(100).default(25)
      }
    },
    ({ query, group, readOnly, offset, limit }) => {
      const terms = query.toLowerCase().split(/\s+/)
      const rows = Array.from(catalog, ([name, tool]) => summary(name, tool)).filter(
        (row) =>
          (!group || group === row.group) &&
          (readOnly === undefined || row.readOnly === readOnly) &&
          terms.every((t) => (row.name + ' ' + row.description).toLowerCase().includes(t))
      )
      return ctx.result({ total: rows.length, tools: rows.slice(offset, offset + limit) })
    }
  )
  mcp.registerTool(
    'get_mcp_usage_stats',
    { description: '本客户端本次运行各工具调用次数、失败数及平均耗时。', annotations },
    () =>
      ctx.result({
        tools: Array.from(clients.get(access.id)?.tools ?? [], ([name, s]) => ({
          name,
          ...s,
          averageMs: s.totalMs / s.calls
        }))
      })
  )
  mcp.registerTool(
    'get_mcp_error_history',
    { description: '本客户端最近100次工具失败的类别和时间，不记录参数。', annotations },
    () => ctx.result({ errors: clients.get(access.id)?.errors ?? [] })
  )
  if (access.permissions.allowSecurity)
    mcp.registerTool(
      'get_mcp_client_activity',
      { description: '已授权客户端的最后活动时间和本次运行调用次数。', annotations },
      () => ctx.result({ clients: getMcpActivity() })
    )
}
