import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getAppConfig, getControledMihomoConfig } from '../config'
import { getRuntimeConfig } from '../core/factory'
import { getAxios, mihomoProxyDelay } from '../core/mihomoApi'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import {
  directory,
  groupMembers,
  identity,
  namedSelector,
  proxyName,
  selector,
  SelectionError,
  type Directory,
  type Entry,
  type Selection
} from './mcpExternalIdentity'
import {
  providerChanges,
  providerHealth,
  compareProviders,
  duplicates,
  origin
} from './mcpExternalProviders'
import { protocol } from './mcpProxyAnalysis'
import { nodeHealth } from './mcpInsights'
import { safeTrafficLabel as label } from './mcpTraffic'

export const proxySelector = { node: proxyName.optional(), ...selector }
const annotations = { readOnlyHint: true, openWorldHint: false }
const page = {
  offset: z.number().int().min(0).max(1000000).default(0),
  limit: z.number().int().min(1).max(100).default(50)
}
let testing = false
let lastTestTime = -Infinity
type Response = ReturnType<ManagementContext['result']> | ReturnType<ManagementContext['fail']>

export async function runLimitedDelay(ctx: ManagementContext, run: () => Promise<Response>) {
  if (!ctx.isAuthorized()) return ctx.fail('测速授权已失效。')
  if (testing || performance.now() - lastTestTime < 5000) return ctx.fail('测速限频，请稍后重试。')
  testing = true
  try {
    const result = await run()
    return ctx.isAuthorized() ? result : ctx.fail('测速授权已失效。')
  } catch (error) {
    return ctx.fail(error instanceof SelectionError ? error.message : '暂时无法完成测速。')
  } finally {
    testing = false
    lastTestTime = performance.now()
  }
}

export async function delayGroup(index: Directory, name: string) {
  const group = index.byName.get(name)?.find((entry) => 'all' in entry.node)?.node
  const [{ showHiddenProxyGroups }, { mode }] = await Promise.all([
    getAppConfig(),
    getControledMihomoConfig()
  ])
  if (!group || !('all' in group) || mode === 'direct' || (group.hidden && !showHiddenProxyGroups))
    throw new SelectionError('无法确认该策略组包含指定节点。')
  return group
}

export async function testProxyDelay(
  ctx: ManagementContext,
  input: Selection & { node?: string; group?: string }
) {
  const index = await directory()
  if (!index.complete) return ctx.fail('提供者列表不可用，无法核实节点是否重名。')
  const selection = { ...input, name: input.node ?? input.name }
  let target: Entry
  if (input.group) {
    const group = await delayGroup(index, input.group)
    const members = new Set(groupMembers(index, group))
    const matches = index.matches(selection).filter((entry) => members.has(entry))
    if (!matches.length) return ctx.fail('无法确认该策略组包含指定节点。')
    if (matches.length > 1) return ctx.fail('组内节点重名，请指定 provider 或 proxyId。')
    target = matches[0]
  } else {
    target = index.resolve(selection)
    if (!target.provider) return ctx.fail('请指定外部提供者中的节点。')
  }
  const { delay } = await measureEntry(ctx, index, target)
  return ctx.result({
    ...identity(target),
    node: label(target.node.name),
    group: input.group && label(input.group),
    delayMs: delay ?? null
  })
}

export async function measureEntry(ctx: ManagementContext, index: Directory, target: Entry) {
  const { provider, node } = target
  if ([node.name, provider].some((value) => value && /^(?:\.{1,2})$|[\\/\p{C}]/u.test(value)))
    throw new SelectionError('控制器无法安全定位此名称。')
  if (!ctx.isAuthorized()) throw new SelectionError('测速授权已失效。')
  if (index.runtime !== (await getRuntimeConfig()))
    throw new SelectionError('配置已切换，请重新测速。')
  if (provider === null) {
    if ((index.byName.get(node.name)?.length ?? 0) > 1)
      throw new SelectionError('控制器按名称测速，无法唯一定位此重名节点。')
    return mihomoProxyDelay(node.name)
  }
  const [{ delayTestUrl, delayTestTimeout }, api] = await Promise.all([getAppConfig(), getAxios()])
  if (index.runtime !== (await getRuntimeConfig()))
    throw new SelectionError('配置已切换，请重新测速。')
  if (!ctx.isAuthorized()) throw new SelectionError('测速授权已失效。')
  try {
    const path =
      '/providers/proxies/' +
      encodeURIComponent(provider) +
      '/' +
      encodeURIComponent(node.name) +
      '/healthcheck'
    const { delay } = await api.get<unknown, ControllerProxiesDelay>(path, {
      params: {
        url: delayTestUrl || 'https://www.gstatic.com/generate_204',
        timeout: delayTestTimeout || 5000
      }
    })
    if (!Number.isFinite(delay)) throw new Error()
    return { delay, message: undefined }
  } catch {
    throw new SelectionError('提供者节点测速失败或控制器不支持指定提供者的单节点测速。')
  }
}

export function registerExternal(mcp: McpServer, ctx: ManagementContext, access: McpAccess) {
  const { allowDiagnostics, allowConfigRead, allowDelayTest } = access.permissions
  if (allowDelayTest)
    mcp.registerTool(
      'test_external_proxy',
      {
        description: '使用当前测速地址按 proxyId 或提供者和名称测试单个动态节点。',
        inputSchema: namedSelector,
        annotations: { ...annotations, openWorldHint: true }
      },
      (input) => runLimitedDelay(ctx, () => testProxyDelay(ctx, input))
    )
  if (!allowDiagnostics) return
  async function read(
    task: (index: Directory) => Record<string, unknown> | Promise<Record<string, unknown>>
  ) {
    if (!ctx.isAuthorized()) return ctx.fail('诊断授权已失效。')
    try {
      const index = await directory()
      if (!index.complete) return ctx.fail('内核提供者列表不可用。')
      if (!ctx.isAuthorized()) return ctx.fail('诊断授权已失效。')
      const data = await task(index)
      return ctx.isAuthorized() ? ctx.result(data) : ctx.fail('诊断授权已失效。')
    } catch (error) {
      return ctx.fail(error instanceof SelectionError ? error.message : '暂时无法读取节点信息。')
    }
  }
  mcp.registerTool(
    'resolve_proxy_identifier',
    {
      description: '按名称、提供者或 proxyId 查询节点标识，重名时列出候选。',
      annotations,
      inputSchema: { ...namedSelector, ...page }
    },
    (input) =>
      read((index) => {
        const rows =
          input.provider && !input.name && !input.proxyId
            ? index.entries.filter((entry) => entry.provider === input.provider)
            : index.matches(input)
        return {
          total: rows.length,
          ambiguous: rows.length > 1,
          items: rows.slice(input.offset, input.offset + input.limit).map(identity)
        }
      })
  )
  mcp.registerTool(
    'get_external_proxy_detail',
    {
      description: '查看指定动态节点的协议、状态和最近十次健康检查。',
      annotations,
      inputSchema: namedSelector
    },
    (input) =>
      read((index) => {
        const entry = index.resolve(input)
        if (entry.provider === null) throw new SelectionError('请选择外部提供者中的节点。')
        const { history, ...health } = nodeHealth(entry.node)
        return {
          ...identity(entry),
          ...protocol(entry.node),
          ...health,
          id: identity(entry).proxyId,
          history: history.map((item) => ({ ...item, time: label(item.time) }))
        }
      })
  )
  mcp.registerTool(
    'detect_duplicate_proxies',
    {
      description:
        '检测重名、相同内核 ID 和相同协议、主机、端口的代理。端点检查最多读取 16 个提供者。',
      annotations,
      inputSchema: page
    },
    (input) => read((index) => duplicates(index, input))
  )
  mcp.registerTool(
    'compare_proxy_providers',
    {
      description: '对比 2 至 10 个提供者的协议、健康状况和节点名称重合情况。',
      annotations,
      inputSchema: { providers: z.array(proxyName).min(2).max(10) }
    },
    (input) => read((index) => compareProviders(index, input.providers))
  )
  mcp.registerTool(
    'analyze_provider_health',
    {
      description: '查看提供者的更新时间、到期状态、可用节点和延迟采样。',
      annotations,
      inputSchema: { provider: proxyName }
    },
    (input) => read((index) => providerHealth(index, input.provider))
  )
  mcp.registerTool(
    'get_provider_node_changes',
    {
      description:
        '比较当前订阅同一提供者最近两次观测的节点名称、协议、能力和可读取的端点。首次查询建立内存基线。',
      annotations,
      inputSchema: { provider: proxyName, ...page }
    },
    (input) => read((index) => providerChanges(index, input, access.id, ctx.isAuthorized))
  )
  if (allowConfigRead)
    mcp.registerTool(
      'find_proxy_origin',
      {
        description: '查看节点所属订阅、提供者和可能影响该配置段的覆写。',
        annotations,
        inputSchema: namedSelector
      },
      (input) => read((index) => origin(index.resolve(input)))
    )
}
