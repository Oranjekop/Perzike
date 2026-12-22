import { createHash } from 'node:crypto'
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { mihomoVersion } from '../core/mihomoApi'
import type { McpAccess } from './mcpAccess'
import { category, requiredPermissions, usageFor } from './mcpCatalog'
import type { ManagementContext } from './mcpManagement'
import { examplesFor, inputFor } from './mcpToolExamples'
import { costFor, dependencies, workflows } from './mcpToolMetadata'

export { toolMetadata } from './mcpToolMetadata'

const annotations = { readOnlyHint: true, openWorldHint: false }
const toolName = z.string().trim().min(1).max(128)
const added = new Set([
  'get_mcp_tool_groups',
  'get_mcp_tool_dependencies',
  'get_mcp_tool_examples',
  'recommend_mcp_tools',
  'get_mcp_tool_cost',
  'get_mcp_compatibility',
  'get_mcp_api_changes',
  'get_mcp_session_summary'
])

function recommend(task: string, catalog: Map<string, RegisteredTool>, limit: number) {
  const query = task.toLowerCase()
  const names = new Set<string>()
  if (catalog.has(query)) names.add(query)
  for (const [pattern, sequence] of workflows) {
    if (!pattern.test(query)) continue
    for (const name of sequence) if (catalog.has(name)) names.add(name)
  }
  if (names.size < limit) {
    const words = query.match(/[a-z0-9_]+|[\p{Script=Han}]{2,}/gu) ?? []
    const terms = new Set(
      words.flatMap((word) =>
        /^[\p{Script=Han}]{3,}$/u.test(word)
          ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))
          : [word]
      )
    )
    const scores: { name: string; score: number; write: boolean }[] = []
    for (const [name, tool] of catalog) {
      if (names.has(name)) continue
      const description = tool.description?.toLowerCase() ?? ''
      let score = 0
      for (const term of terms)
        score += name.includes(term) ? 2 : Number(description.includes(term))
      if (score) scores.push({ name, score, write: !tool.annotations?.readOnlyHint })
    }
    scores.sort((a, b) => b.score - a.score || Number(a.write) - Number(b.write))
    for (const row of scores.slice(0, limit - names.size)) names.add(row.name)
  }
  return [...names].slice(0, limit).map((name, index) => {
    const tool = catalog.get(name)!
    return {
      step: index + 1,
      name,
      description: tool.description,
      readOnly: tool.annotations?.readOnlyHint === true,
      external: tool.annotations?.openWorldHint === true
    }
  })
}

export function registerToolGuide(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess,
  catalog: Map<string, RegisteredTool>
) {
  const missing = () => ctx.fail('当前客户端没有此工具。')
  mcp.registerTool(
    'get_mcp_tool_groups',
    { description: '按当前授权分组统计工具数量及各组涉及的权限。', annotations },
    () => {
      const groups = new Map<
        McpToolGroup,
        { count: number; permissions: Set<keyof McpPermissions> }
      >()
      for (const name of catalog.keys()) {
        const group = category(name)
        const row = groups.get(group) ?? { count: 0, permissions: new Set<keyof McpPermissions>() }
        row.count++
        for (const key of requiredPermissions(name)) row.permissions.add(key)
        groups.set(group, row)
      }
      return ctx.result({
        total: catalog.size,
        groups: Array.from(groups, ([group, row]) => ({
          group,
          count: row.count,
          requiredPermissions: [...row.permissions]
        }))
      })
    }
  )
  mcp.registerTool(
    'get_mcp_tool_dependencies',
    {
      description: '查询工具的必需和可选权限、运行条件及输入来源。',
      annotations,
      inputSchema: { name: toolName }
    },
    ({ name }) =>
      catalog.has(name) ? ctx.result({ name, ...dependencies(name, catalog) }) : missing()
  )
  mcp.registerTool(
    'get_mcp_tool_examples',
    {
      description: '获取通过参数校验的调用示例。节点、配置等本机标识请从输入来源取值。',
      annotations,
      inputSchema: { name: toolName }
    },
    ({ name }) => {
      const tool = catalog.get(name)
      if (!tool) return missing()
      const examples = examplesFor(name, tool, catalog)
      return ctx.result({
        name,
        examples,
        inputSources: dependencies(name, catalog).inputSources,
        ...(!examples.length && { inputSchema: inputFor(tool) })
      })
    }
  )
  mcp.registerTool(
    'recommend_mcp_tools',
    {
      description: '根据任务推荐可用工具及调用顺序。',
      annotations,
      inputSchema: {
        task: z.string().trim().min(1).max(256),
        limit: z.number().int().min(1).max(20).default(5)
      }
    },
    ({ task, limit }) => ctx.result({ tools: recommend(task, catalog, limit) })
  )
  mcp.registerTool(
    'get_mcp_tool_cost',
    {
      description:
        '查询耗时估计、本客户端实测均值、网络负载和共享冷却组。可选主动探测仅在启用时消耗流量。',
      annotations,
      inputSchema: { name: toolName }
    },
    ({ name }) => {
      const tool = catalog.get(name)
      if (!tool) return missing()
      const stats = usageFor(access.id)?.tools.get(name)
      return ctx.result({
        name,
        ...costFor(name, tool),
        calls: stats?.calls ?? 0,
        averageMs: stats?.calls ? stats.totalMs / stats.calls : null
      })
    }
  )
  mcp.registerTool(
    'get_mcp_compatibility',
    {
      description: '查看服务支持的协议版本、当前平台、内核状态及指定工具的运行要求。',
      annotations,
      inputSchema: { name: toolName.optional() }
    },
    async ({ name }) => {
      if (name && !catalog.has(name)) return missing()
      const core = await mihomoVersion().catch(() => null)
      return ctx.result({
        protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
        platform: process.platform,
        core: { available: !!core, version: core?.version ?? null, meta: core?.meta ?? null },
        ...(name && { name, ...dependencies(name, catalog) })
      })
    }
  )
  mcp.registerTool(
    'get_mcp_api_changes',
    {
      description:
        '分页查看可用工具的参数签名。传入当前页各工具上次的名称到签名映射 baseline，缺少签名视为新增。默认列出本批工具发现接口变化。',
      annotations,
      inputSchema: {
        baseline: z.record(toolName, z.string().regex(/^[0-9a-f]{16}$/)).optional(),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(100).default(25)
      }
    },
    ({ baseline, offset, limit }) => {
      const tools = [...catalog.keys()].slice(offset, offset + limit).map((name) => {
        const schema = inputFor(catalog.get(name)!)
        const signature = createHash('sha256')
          .update(JSON.stringify(schema))
          .digest('hex')
          .slice(0, 16)
        const previous = baseline?.[name]
        let change = 'unknown'
        if (previous) change = previous === signature ? 'unchanged' : 'parametersChanged'
        else if (baseline || added.has(name)) change = 'added'
        else if (name === 'get_mcp_tool_details') change = 'metadataExtended'
        return { name, signature, change }
      })
      return ctx.result({
        total: catalog.size,
        tools,
        added: baseline
          ? tools.filter((t) => t.change === 'added').map((t) => t.name)
          : [...added].filter((name) => catalog.has(name)),
        compatibility: baseline
          ? '参数签名变化时请重新读取参数约束。'
          : '发现接口为新增工具，详情仅追加元数据字段。'
      })
    }
  )
  mcp.registerTool(
    'get_mcp_session_summary',
    {
      description: '汇总本客户端本次服务运行期间仍可见工具的已完成调用、失败及最近活动。',
      annotations
    },
    () => {
      const usage = usageFor(access.id)
      let calls = 0,
        failed = 0,
        totalMs = 0,
        lastCall = 0
      const tools: {
        name: string
        calls: number
        failed: number
        totalMs: number
        lastCall: number
      }[] = []
      for (const [name, stats] of usage?.tools ?? []) {
        if (!catalog.has(name)) continue
        calls += stats.calls
        failed += stats.failed
        totalMs += stats.totalMs
        lastCall = Math.max(lastCall, stats.lastCall)
        tools.push({ name, ...stats })
      }
      tools.sort((a, b) => b.lastCall - a.lastCall)
      return ctx.result({
        calls,
        succeeded: calls - failed,
        failed,
        averageMs: calls ? totalMs / calls : null,
        lastCall: lastCall || null,
        distinctTools: tools.length,
        recentTools: tools.slice(0, 10),
        errors: usage?.errors.filter((error) => catalog.has(error.name)).slice(0, 5) ?? []
      })
    }
  )
}
