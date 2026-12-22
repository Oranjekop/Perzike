import {
  directory,
  groupMembers,
  identity,
  selector,
  namedSelector,
  SelectionError
} from './mcpExternalIdentity'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mihomoRules, mihomoConfig, mihomoGetConnections } from '../core/mihomoApi'
import { getProfileConfig } from '../config/profile'
import type { McpAccess } from './mcpAccess'
import { connectionEvidence, simulationHistory } from './mcpConnections'
import { compareDns, normalizeDomain } from './mcpDns'
import { loadProfile } from './mcpHistory'
import { runtimeProxies } from './mcpProxySnapshot'
import { nodeHealth } from './mcpInsights'
import type { ManagementContext } from './mcpManagement'
import { networkSummary } from './mcpNetwork'
import { parseTarget, proxyPort, requestPinned, resolveAddress, runProbe } from './mcpProbe'
import { safeName } from './mcpRuleSet'
import { predictRule } from './mcpRules'
import createWorker from './mcpSubscriptionWorker?nodeWorker'
import type { analyzeSource } from './mcpSubscriptionWorker'
import { counts } from './mcpLabels'
import { getTrafficStats } from './trafficStats'

const name = z.string().trim().min(1).max(512)
const profileId = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/)
const limit = z.number().int().min(1).max(100).default(20)
const offset = z.number().int().min(0).max(1000000).default(0)
const read = { readOnlyHint: true, openWorldHint: false }

function nodes(proxies: ControllerProxies['proxies']) {
  return Object.values(proxies).filter(
    (entry): entry is ControllerProxiesDetail =>
      !('all' in entry) &&
      !['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'Dns'].includes(entry.type)
  )
}

function performanceSummary(node: ControllerProxiesDetail) {
  const { history, ...health } = nodeHealth(node)
  const delays = history.map((row) => row.delayMs)
  const changes: number[] = []
  for (let i = 1; i < delays.length; i++) {
    const previous = delays[i - 1],
      current = delays[i]
    if (previous !== null && current !== null) changes.push(Math.abs(previous - current))
  }
  let consecutiveFailures = 0
  for (let i = delays.length - 1; i >= 0 && delays[i] === null; i--) consecutiveFailures++
  const jitterMs = changes.length
    ? Math.round(changes.reduce((sum, value) => sum + value, 0) / changes.length)
    : null
  const score =
    health.averageMs === null || health.successRate === null || !health.alive
      ? null
      : Math.round(health.averageMs + (health.stdDevMs ?? 0) + 1000 * (1 - health.successRate))
  return { ...health, id: safeName(node.name), jitterMs, consecutiveFailures, score }
}

async function application(processName: string) {
  const recent = simulationHistory(2000)
  const rows =
    recent?.filter((row) => row.process.toLowerCase() === processName.toLowerCase()) ?? []
  const proxies = await runtimeProxies()
    .then((data) => data.proxies)
    .catch(() => null)
  const policies = counts(rows.map((row) => row.chains.at(-1) ?? '')).slice(0, 50)
  const rejected = rows.filter((row) =>
    row.chains.some((policy) => policy === 'REJECT' || policy === 'REJECT-DROP')
  )
  const findings: string[] = []
  if (!rows.length) findings.push('最近采样中未识别到该进程，请核对进程名和内核进程识别设置。')
  if (rejected.length) findings.push('存在命中拒绝策略的连接。')
  const routes = policies.map(({ key, count }) => {
    const node = proxies && Object.hasOwn(proxies, key) ? proxies[key] : null
    return {
      policy: safeName(key),
      count,
      alive: node?.alive ?? null,
      delayMs: node?.history?.at(-1)?.delay || null
    }
  })
  if (routes.some((route) => route.alive === false)) findings.push('部分出站节点当前不可用。')
  return {
    process: processName,
    historyEnabled: !!recent,
    sampleMinutes: 30,
    sampleLimit: 2000,
    matches: rows.length,
    active: rows.filter((row) => row.status === 'active').length,
    rejected: rejected.length,
    upload: rows.reduce((sum, row) => sum + row.upload, 0),
    download: rows.reduce((sum, row) => sum + row.download, 0),
    hosts: counts(rows.map((row) => row.host)).slice(0, 50),
    rules: counts(rows.map((row) => row.rule)).slice(0, 50),
    routes,
    findings
  }
}

async function website(url: URL, domain: string, active: boolean, ctx: ManagementContext) {
  const [observed, mode] = await Promise.all([
    connectionEvidence(domain),
    mihomoConfig()
      .then((core) => core.mode)
      .catch(() => null)
  ])
  const port = url.protocol === 'https:' ? 443 : 80
  const prediction = (ip?: string) =>
    mode === 'rule'
      ? predictRule({ domain, port, protocol: 'tcp', ip }).catch(() => null)
      : Promise.resolve(null)
  const summary = { domain, port, mode, observed, active }
  if (!active) return { ...summary, prediction: await prediction() }
  return runProbe<Record<string, unknown>>(
    12000,
    ctx.isAuthorized,
    async (timer) => {
      const [dns, ip] = await Promise.all([
        compareDns(domain, timer.partialSignal()).catch(() => null),
        resolveAddress(domain, timer, ctx.isAuthorized)
      ])
      const evidence = { ...summary, dns, ip, prediction: await prediction(ip) }
      if (!ip) return { ...evidence, error: '未取得通过公网地址校验的目标。' }
      timer.enter('config')
      const endpoint = await proxyPort()
      timer.signal.throwIfAborted()
      if (!ctx.isAuthorized()) throw new Error()
      try {
        const response = await requestPinned(url, ip, timer, endpoint)
        return {
          ...evidence,
          ...response,
          route: await response.route,
          ...timer.report(),
          scope: '经当前代理固定公网 IP 访问，按域名推演的策略可能不同。'
        }
      } catch {
        return { ...evidence, error: '网站请求失败', ...timer.report(true) }
      }
    },
    (error, timing) => ({ ...summary, error, ...timing })
  )
}

async function healthReport() {
  const [network, proxies, rules, connections, profile] = await Promise.all([
    networkSummary(false).catch(() => null),
    runtimeProxies()
      .then((data) => data.proxies)
      .catch(() => null),
    mihomoRules()
      .then((data) => data.rules)
      .catch(() => null),
    mihomoGetConnections()
      .then((data) => data.connections?.length ?? 0)
      .catch(() => null),
    getProfileConfig()
      .then((data) => data.current ?? null)
      .catch(() => null)
  ])
  const available = proxies ? nodes(proxies) : null
  const groups = proxies
    ? Object.values(proxies).filter((node): node is ControllerGroupDetail => 'now' in node)
    : []
  const unhealthy = available?.filter((node) => node.alive === false)
  const findings: string[] = []
  if (!network?.coreReachable) findings.push('内核控制器不可达或网络摘要不可用。')
  if (network?.serviceReachable === false) findings.push('系统服务不可达。')
  if (network?.ipv4Link.defaultRoute === false) findings.push('缺少 IPv4 默认路由。')
  if (network?.ipv6Enabled && network.ipv6Link.defaultRoute === false)
    findings.push('已开启 IPv6 但缺少默认路由。')
  if (network?.tunEnabled && !network.autoRoute) findings.push('TUN 已开启，自动路由已关闭。')
  if (unhealthy?.length) findings.push('部分节点最近一次健康检查失败。')
  if (!proxies || !rules || connections === null) findings.push('部分内核数据暂不可用。')
  return {
    time: Date.now(),
    profile,
    network,
    connections,
    rules: rules
      ? { total: rules.length, disabled: rules.filter((row) => row.extra?.disabled).length }
      : null,
    nodes: available
      ? {
          total: available.length,
          unhealthy: unhealthy?.length,
          untested: available.filter((item) => !item.history?.length).length,
          failed: unhealthy?.slice(0, 50).map((item) => safeName(item.name))
        }
      : null,
    groups: groups.slice(0, 128).map((group) => ({
      name: safeName(group.name),
      selected: safeName(group.now),
      alive: group.alive
    })),
    groupsTruncated: groups.length > 128,
    findings
  }
}

type Report = Awaited<ReturnType<typeof healthReport>>
export { snapshots, healthReport, nodes, performanceSummary }
const snapshots = new Map<string, { owner: string; remote: boolean; report: Report }>()
export function clearDiagnosticSnapshots() {
  snapshots.clear()
}

function differences(before: Report, after: Report) {
  const changes: { field: string; before: unknown; after: unknown }[] = []
  function visit(field: string, a: unknown, b: unknown) {
    if (isDeepStrictEqual(a, b)) return
    if (
      a &&
      b &&
      typeof a === 'object' &&
      typeof b === 'object' &&
      !Array.isArray(a) &&
      !Array.isArray(b)
    ) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
        visit(field ? field + '.' + key : key, Reflect.get(a, key), Reflect.get(b, key))
    } else changes.push({ field, before: a, after: b })
  }
  visit('', before, after)
  return {
    from: before.time,
    to: after.time,
    changes: changes.filter((change) => change.field !== 'time')
  }
}

type Inventory = ReturnType<typeof analyzeSource>
const inventories = new Map<string, Promise<Inventory>>()
let running = 0
function analyzeVersion(version: string, source: string) {
  const existing = inventories.get(version)
  if (existing) return existing
  if (running >= 2) throw new Error('分析任务繁忙')
  const worker = createWorker({
    workerData: source,
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 24 }
  })
  running++
  const query = new Promise<Inventory>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('分析超时')), 15000)
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', () => reject(new Error('分析已停止')))
    worker.once('exit', () => clearTimeout(timeout))
  })
    .then(
      (result) => {
        if (result.names.size > 10000 || source.length > 4 * 1024 * 1024)
          inventories.delete(version)
        return result
      },
      (error) => {
        inventories.delete(version)
        throw error
      }
    )
    .finally(() => {
      running--
      void worker.terminate()
    })
  if (inventories.size >= 4) inventories.delete(inventories.keys().next().value!)
  inventories.set(version, query)
  return query
}

async function subscription(id: string) {
  const { original, current, source, version } = await loadProfile(id)
  if (!version) throw new Error('缺少版本')
  const { names, summary } = await analyzeVersion(version, source)
  const runtime =
    id === current
      ? await runtimeProxies()
          .then((data) => data.proxies)
          .catch(() => null)
      : null
  const unavailable = runtime
    ? nodes(runtime).filter((item) => names.has(item.name) && item.alive === false)
    : null

  return {
    names,
    summary: {
      ...summary,
      id,
      version,
      current: current === id,
      expiresAt: original.extra?.expire || null,
      unavailable: unavailable?.slice(0, 50).map((item) => safeName(item.name)) ?? null,
      unavailableCount: unavailable?.length ?? null
    }
  }
}

export function registerAnalysis(mcp: McpServer, ctx: ManagementContext, access: McpAccess) {
  async function query(load: () => Promise<Record<string, unknown>>) {
    if (!ctx.isAuthorized()) return ctx.fail('授权已失效。')
    try {
      const data = await load()
      return ctx.isAuthorized() ? ctx.result(data) : ctx.fail('授权已失效。')
    } catch (error) {
      if (error instanceof SelectionError) return ctx.fail(error.message)
      return ctx.fail('无法读取所需配置或内核数据，请检查参数与当前状态。')
    }
  }
  if (ctx.enabled('diagnose_application'))
    mcp.registerTool(
      'diagnose_application',
      {
        description:
          '按可执行文件名精确匹配最近30分钟连接样本，分析域名、规则、拒绝记录和出站健康。',
        annotations: read,
        inputSchema: { process: name }
      },
      async (input) => query(() => application(input.process))
    )
  if (ctx.enabled('diagnose_website'))
    mcp.registerTool(
      'diagnose_website',
      {
        description:
          '网站连接证据与分流预测。active=true 需要网络测试权限，将主动对比 DNS 并通过当前代理发起公网 HEAD，返回 TLS、跳转和路由证据。',
        annotations: { ...read, openWorldHint: access.permissions.allowNetworkTest },
        inputSchema: { url: z.string().max(2048), active: z.boolean().default(false) }
      },
      async (input) => {
        const target = parseTarget(input.url)
        const domain = target && normalizeDomain(target.hostname)
        if (!domain || !target)
          return ctx.fail('请使用公网域名的 HTTP(S) 默认端口 URL，移除凭据、参数和片段。')
        if (input.active && !access.permissions.allowNetworkTest)
          return ctx.fail('主动诊断需要网络测试权限。')
        return query(() => website(target, domain, input.active, ctx))
      }
    )
  if (ctx.enabled('recommend_proxy'))
    mcp.registerTool(
      'recommend_proxy',
      {
        description:
          '按组内最近10次健康检查推荐可用节点，按平均延迟+标准差+失败率×1000升序，仅建议，不切换。',
        annotations: read,
        inputSchema: {
          group: name,
          ...selector,
          udp: z.boolean().default(false),
          minSamples: z.number().int().min(1).max(10).default(1),
          limit
        }
      },
      async (input) =>
        query(async () => {
          const index = await directory()
          const group = index.byName.get(input.group)?.find((e) => 'all' in e.node)?.node
          if (!group || !('all' in group)) throw new Error()
          const target = input.proxyId ? index.resolve(input) : null
          const selected = groupMembers(index, group).filter((entry) => {
            if (
              (target && entry !== target) ||
              (input.provider && entry.provider !== input.provider)
            )
              return false
            const node = entry.node
            return (
              !('all' in node) &&
              !['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'Dns'].includes(
                node.type
              ) &&
              (!input.udp || node.udp)
            )
          })
          const ranked = selected
            .flatMap((entry) => {
              if ('all' in entry.node) return []
              return [{ ...performanceSummary(entry.node), ...identity(entry) }]
            })
            .filter((node) => node.score !== null && node.samples >= input.minSamples && node.id)
            .sort((a, b) => a.score! - b.score! || b.samples - a.samples)
          return {
            group: safeName(input.group),
            current: safeName(group.now),
            directMembers: selected.length,
            eligible: ranked.length,
            recommended: ranked[0]?.id ?? null,
            recommendedProxyId: ranked[0]?.proxyId ?? null,
            candidates: ranked.slice(0, input.limit)
          }
        })
    )
  if (ctx.enabled('compare_proxy_performance'))
    mcp.registerTool(
      'compare_proxy_performance',
      {
        description: '对比指定节点最近10次健康检查的成功率、延迟、相邻成功样本抖动与连续失败次数。',
        annotations: read,
        inputSchema: {
          nodes: z
            .array(z.union([name, z.object(namedSelector).strict()]))
            .min(1)
            .max(50)
            .optional(),
          ...selector
        }
      },
      async (input) =>
        query(async () => {
          const index = await directory()
          if (!input.nodes && !input.proxyId) throw new SelectionError('请提供 nodes 或 proxyId。')
          if (input.proxyId && input.nodes && input.nodes.length > 1)
            throw new SelectionError('对比多个节点时，请在 nodes 中分别指定 proxyId。')
          return {
            nodes: (input.nodes ?? [{}]).map((value) => {
              const item = typeof value === 'string' ? { name: value } : value
              if (
                (input.provider && item.provider && input.provider !== item.provider) ||
                (input.proxyId && item.proxyId && input.proxyId !== item.proxyId)
              )
                throw new SelectionError('节点筛选条件冲突。')
              const matches = index.matches({
                ...item,
                provider: item.provider ?? input.provider,
                proxyId: item.proxyId ?? input.proxyId
              })
              const entry = matches[0]
              if (matches.length !== 1 || 'all' in entry.node)
                return {
                  id: safeName(item.name ?? ''),
                  available: false,
                  ambiguous: matches.length > 1
                }
              return { ...performanceSummary(entry.node), ...identity(entry) }
            })
          }
        })
    )
  if (ctx.enabled('find_unused_proxies'))
    mcp.registerTool(
      'find_unused_proxies',
      {
        description:
          '查询所选周期内没有流量记录的当前出站节点。按名称关联，缺测或更名也会造成无记录。',
        annotations: read,
        inputSchema: {
          period: z.enum(['today', 'month', 'lastMonth']).default('month'),
          offset,
          limit
        }
      },
      async ({ period, offset, limit }) =>
        query(async () => {
          const current = nodes((await runtimeProxies()).proxies)
          const stats = getTrafficStats(period, 'strategy')
          const used = new Set(stats.groups.map((row) => row.key))
          const unused = current.filter((node) => !used.has(node.name))
          return {
            period,
            observedPolicies: used.size,
            total: used.size ? unused.length : null,
            available: used.size > 0,
            nodes: used.size
              ? unused
                  .slice(offset, offset + limit)
                  .map((item) => ({ name: safeName(item.name), type: item.type }))
              : []
          }
        })
    )
  if (ctx.enabled('analyze_subscription'))
    mcp.registerTool(
      'analyze_subscription',
      {
        description: '按配置 ID 分析静态节点重名、相同端点、协议、地区、异常引用及当前运行状态。',
        annotations: read,
        inputSchema: { id: profileId }
      },
      async ({ id }) => query(async () => (await subscription(id)).summary)
    )
  if (ctx.enabled('compare_subscriptions'))
    mcp.registerTool(
      'compare_subscriptions',
      {
        description: '对比两份源配置的节点增删、同名节点端点变化、协议、地区和重复情况。',
        annotations: read,
        inputSchema: { leftId: profileId, rightId: profileId, offset, limit }
      },
      async ({ leftId, rightId, offset, limit }) =>
        query(async () => {
          const left = await subscription(leftId)
          if (!ctx.isAuthorized()) throw new Error()
          const right = await subscription(rightId)

          const changes: { name: string | null; change: string }[] = []
          let total = 0
          function collect(key: string, change: string) {
            if (total >= offset && changes.length < limit)
              changes.push({ name: safeName(key), change })
            total++
          }
          for (const key of left.names.keys()) if (!right.names.has(key)) collect(key, 'removed')
          for (const [key, value] of right.names)
            if (left.names.get(key) !== value)
              collect(key, left.names.has(key) ? 'endpoint_changed' : 'added')
          return {
            left: left.summary,
            right: right.summary,
            total,
            changes
          }
        })
    )
  if (ctx.enabled('get_health_report'))
    mcp.registerTool(
      'get_health_report',
      {
        description: '汇总本机网络、内核、代理组、节点、规则和连接健康状况。',
        annotations: read
      },
      async () => query(healthReport)
    )
  if (ctx.enabled('create_diagnostic_snapshot'))
    mcp.registerTool(
      'create_diagnostic_snapshot',
      {
        description: '在内存保存当前客户端的健康报告快照，最多8份，保存接入设置或退出时清空。',
        annotations: { ...read, readOnlyHint: false, destructiveHint: false }
      },
      async () =>
        query(async () => {
          const report = await healthReport()
          if (!ctx.isAuthorized()) throw new Error()
          const owned = [...snapshots].filter(([, item]) => item.owner === access.id)
          if (owned.length >= 8) snapshots.delete(owned[0][0])
          const id = randomUUID()
          snapshots.set(id, { owner: access.id, remote: access.remote, report })
          return { id, report }
        })
    )
  if (ctx.enabled('compare_diagnostic_snapshots'))
    mcp.registerTool(
      'compare_diagnostic_snapshots',
      {
        description: '对比本客户端两份快照，省略 after 时和当前状态比较。',
        annotations: read,
        inputSchema: { before: z.string().uuid(), after: z.string().uuid().optional() }
      },
      async ({ before, after }) =>
        query(async () => {
          const first = snapshots.get(before)
          const second = after ? snapshots.get(after) : null
          if (first?.owner !== access.id || (after && second?.owner !== access.id))
            throw new Error()
          return differences(first.report, second?.report ?? (await healthReport()))
        })
    )
}
