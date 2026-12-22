import { isIP } from 'node:net'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mihomoConfig, mihomoRules } from '../core/mihomoApi'
import type { McpAccess } from './mcpAccess'
import { automationBaseline, baselineSchema } from './mcpAutomationBaseline'
import type { Definition } from './mcpAutomationPlan'
import type { Task } from './mcpAutomationStore'
import { healthReport, nodes, performanceSummary, snapshots } from './mcpAnalysis'
import {
  checks,
  correlate,
  correlationSchema,
  failures,
  hypotheses,
  windowSchema,
  type Check
} from './mcpIncidentEvidence'
import type { ManagementContext } from './mcpManagement'
import { runtimeProxies } from './mcpProxySnapshot'
import { ruleCatalog } from './mcpRuleSet'
import { matchRule, type Target } from './mcpRules'
import { changesSchema, simulate } from './mcpSimulation'

type Report = Awaited<ReturnType<typeof healthReport>>
const snapshotId = z.string().uuid()
const compare = { before: snapshotId, after: snapshotId.optional() }
const annotations = { readOnlyHint: true, openWorldHint: false }
const planSchema = z
  .object({
    checks: z
      .array(z.enum(Object.keys(checks) as [Check, ...Check[]]))
      .min(1)
      .max(Object.keys(checks).length)
  })
  .strict()

function quality(report: Report) {
  const { network, nodes } = report
  return {
    coreReachable: network?.coreReachable ?? null,
    serviceReachable: network?.serviceReachable ?? null,
    ipv4DefaultRoute: network?.ipv4Link.defaultRoute ?? null,
    ipv6DefaultRoute: network?.ipv6Link.defaultRoute ?? null,
    mode: network?.mode ?? null,
    tunEnabled: network?.tunEnabled ?? null,
    dnsEnabled: network?.dnsEnabled ?? null,
    systemProxyConfigured: network?.systemProxyConfigured ?? null,
    totalNodes: nodes?.total ?? null,
    unhealthy: nodes?.unhealthy ?? null,
    untested: nodes?.untested ?? null,
    rules: report.rules?.total ?? null,
    disabledRules: report.rules?.disabled ?? null,
    connections: report.connections
  }
}
export function captureBaseline(
  action: Definition['action'],
  owner: string,
  remote: boolean,
  previous?: Task
) {
  if (action.tool !== 'verify_config_effect') return
  const keys = Object.keys(action.expected) as (keyof typeof action.expected)[]
  const saved = previous?.baseline
  const original = previous?.definition.action
  if (
    saved &&
    previous.owner === owner &&
    previous.remote === remote &&
    original?.tool === action.tool &&
    original.before === action.before &&
    keys.every((key) => saved[key] !== undefined)
  ) {
    return baselineSchema.parse({
      time: saved.time,
      ...Object.fromEntries(keys.map((key) => [key, saved[key]]))
    })
  }
  const snapshot = snapshots.get(action.before)
  if (snapshot?.owner !== owner || snapshot.remote !== remote) return
  const values = quality(snapshot.report)
  return baselineSchema.parse({
    time: snapshot.report.time,
    ...Object.fromEntries(keys.map((key) => [key, values[key]]))
  })
}

function diagnosis(report: Report, evidence: ReturnType<typeof failures>) {
  const { network, nodes } = report
  const candidates: { check: Check; source: string; count: number }[] = hypotheses(evidence)
  if (network?.coreReachable === false)
    candidates.push({ check: 'controller', source: 'coreReachable', count: 1 })
  if (network?.serviceReachable === false)
    candidates.push({ check: 'service', source: 'serviceReachable', count: 1 })
  if (
    network?.ipv4Link.defaultRoute === false ||
    (network?.ipv6Enabled && network.ipv6Link.defaultRoute === false)
  )
    candidates.push({ check: 'route', source: 'defaultRoute', count: 1 })
  if (nodes?.unhealthy)
    candidates.push({ check: 'proxy', source: 'unhealthy', count: nodes.unhealthy })
  return {
    status: candidates.length ? 'hypotheses' : 'insufficient_evidence',
    candidates,
    snapshotTime: report.time,
    quality: quality(report),
    failures: evidence,
    missing: [
      ...evidence.missing,
      ...(!network ? ['network'] : []),
      ...(!nodes ? ['nodes'] : []),
      ...(!report.rules ? ['rules'] : [])
    ]
  }
}

const port = z.number().int().min(1).max(65535).optional()
const ip = z
  .string()
  .max(45)
  .refine((value) => !value.includes('%') && !!isIP(value))
  .optional()
const targetSchema = z.object({
  url: z
    .string()
    .max(2048)
    .refine((value) => {
      try {
        const u = new URL(value)
        return (
          ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) &&
          !u.username &&
          !u.password &&
          u.port !== '0'
        )
      } catch {
        return false
      }
    })
    .optional(),
  processPath: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\p{C}]+$/u)
    .optional(),
  inName: z.string().trim().min(1).max(128).optional(),
  inType: z.string().trim().min(1).max(64).optional(),
  inPort: port,
  domain: z
    .string()
    .trim()
    .max(254)
    .regex(/^[\p{L}\p{N}_.-]+$/u)
    .optional(),
  ip,
  port,
  sourceIp: ip,
  sourcePort: port,
  process: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[\p{L}\p{N} ._()+-]+$/u)
    .optional(),
  protocol: z.enum(['tcp', 'udp', 'TCP', 'UDP']).optional()
})
function normalize(input: Target): Target {
  const target = { ...input }
  if (input.url) {
    const url = new URL(input.url)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host)) target.ip ??= host
    else target.domain ??= host
    target.port ??= Number(url.port || (['https:', 'wss:'].includes(url.protocol) ? 443 : 80))
    target.protocol ??= 'tcp'
  }
  target.domain = target.domain?.toLowerCase().replace(/\.$/, '')
  target.process ??= target.processPath?.split(/[\\/]/).pop()
  return target
}

const impact = z.object({
  changes: changesSchema,
  targets: z
    .array(
      z.union([
        targetSchema.shape.ip.unwrap(),
        targetSchema.shape.domain.unwrap(),
        targetSchema.shape.url.unwrap(),
        targetSchema
          .strict()
          .refine((value) => Object.values(value).some((item) => item !== undefined))
      ])
    )
    .min(1)
    .max(32)
    .optional(),
  historyLimit: z.number().int().min(1).max(32).default(16)
})

async function predict(input: z.infer<typeof impact>, ctx: ManagementContext) {
  const [{ rules }, core, catalog, proxies] = await Promise.all([
    mihomoRules(),
    mihomoConfig().catch(() => null),
    ruleCatalog().catch(() => null),
    runtimeProxies()
      .then((value) => value.proxies)
      .catch(() => null)
  ])
  const targets = input.targets?.map((value) => {
    if (typeof value !== 'string') return normalize(value)
    if (isIP(value)) return { ip: value }
    return normalize(value.includes('://') ? { url: value } : { domain: value })
  })
  const prediction = await simulate(
    rules,
    { catalog, proxies },
    core?.mode,
    input.changes,
    targets,
    input.historyLimit,
    matchRule,
    ctx.isAuthorized
  )
  return {
    previewOnly: true,
    ...prediction,
    missing: [
      ...(!core ? ['mode'] : []),
      ...(!catalog ? ['rule_catalog'] : []),
      ...(!proxies ? ['proxies'] : []),
      ...(prediction.results?.length === 0 ? ['history_samples'] : [])
    ]
  }
}

export function registerIncidents(mcp: McpServer, ctx: ManagementContext, access: McpAccess) {
  if (!access.permissions.allowDiagnostics) return
  async function query(read: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
    if (!ctx.isAuthorized()) return ctx.fail('授权已变更。')
    try {
      const data = await read()
      return ctx.isAuthorized() ? ctx.result(data) : ctx.fail('授权已变更。')
    } catch {
      return ctx.fail('请检查时间范围、快照归属或内核数据可用性。')
    }
  }
  function snapshot(id: string) {
    const item = snapshots.get(id)
    if (item?.owner !== access.id) throw new Error()
    return item.report
  }
  async function comparison(
    { before, after }: { before: string; after?: string },
    currentReport?: Report
  ) {
    const first = snapshot(before)
    const second = currentReport ?? (after ? snapshot(after) : await healthReport())
    if (second.time < first.time) throw new Error()
    const baseline = quality(first)
    const current = quality(second)
    const fields = Object.keys(current) as (keyof typeof current)[]
    const comparable = fields.filter((key) => baseline[key] !== null && current[key] !== null)
    return {
      from: first.time,
      to: second.time,
      baseline,
      current,
      changed: comparable.filter((key) => baseline[key] !== current[key]),
      missing: fields.filter((key) => !comparable.includes(key))
    }
  }
  mcp.registerTool(
    'analyze_connection_failures',
    {
      description: '统计缓存中连接相关警告和错误，按类别汇总。日志条数无法推算连接失败率。',
      annotations,
      inputSchema: windowSchema.shape
    },
    async (input) => query(() => failures(input))
  )
  mcp.registerTool(
    'correlate_network_events',
    {
      description:
        '为近期连接异常寻找时间窗口内最近的网络、内核和配置事件。有历史授权时合并日志簿。时间接近仅供排查。',
      annotations,
      inputSchema: correlationSchema.shape
    },
    async (input) => query(() => correlate(input, access))
  )
  const scope = windowSchema.extend({ snapshotId: snapshotId.optional() })
  async function inspect(input: z.infer<typeof scope>) {
    const report = input.snapshotId ? snapshot(input.snapshotId) : await healthReport()
    const evidence = failures({
      ...input,
      until: Math.min(input.until ?? report.time, report.time)
    })
    return diagnosis(report, evidence)
  }
  mcp.registerTool(
    'find_root_cause',
    {
      description: '结合当前或指定快照与截至快照时间的缓存日志，列出可能原因及证据。',
      annotations,
      inputSchema: scope.shape
    },
    async (input) => query(() => inspect(input))
  )
  mcp.registerTool(
    'compare_network_quality',
    {
      description: '比较本客户端两份健康快照的路由、节点和内核指标。省略 after 使用当前状态。',
      annotations,
      inputSchema: compare
    },
    async (input) => query(() => comparison(input))
  )
  mcp.registerTool(
    'analyze_proxy_stability',
    {
      description:
        '统计节点指定时间范围内最后十次已有检测的成功率、抖动和连续失败。alive 为当前状态。',
      annotations,
      inputSchema: { ...windowSchema.shape, proxy: z.string().min(1).max(512).optional() }
    },
    async ({ since = 0, until = Date.now(), limit, proxy }) =>
      query(async () => {
        if (since > until) throw new Error()
        const available = nodes((await runtimeProxies()).proxies).filter(
          (node) => !proxy || node.name === proxy
        )
        const rows = available.map((node) => {
          const history = (node.history ?? []).filter((item) => {
            const time = Date.parse(item.time)
            return time >= since && time <= until
          })
          return performanceSummary({ ...node, history })
        })
        const sampled = rows.filter((row) => row.samples > 0)
        sampled.sort(
          (a, b) =>
            (a.successRate ?? 1) - (b.successRate ?? 1) ||
            b.consecutiveFailures - a.consecutiveFailures
        )
        return {
          since,
          until,
          total: rows.length,
          untested: rows.length - sampled.length,
          nodes: sampled.slice(0, limit),
          truncated: sampled.length > limit,
          missing: !rows.length ? ['proxy'] : !sampled.length ? ['delay_samples'] : []
        }
      })
  )
  if (access.permissions.allowConfigRead)
    mcp.registerTool(
      'predict_rule_impact',
      {
        description:
          '只读模拟规则、模式和策略选择变化。传入域名、IP 或目标对象，省略时重放近期连接。',
        annotations,
        inputSchema: impact.shape
      },
      async (input) => query(() => predict(input, ctx))
    )
  mcp.registerTool(
    'generate_fix_plan',
    {
      description: '根据候选原因生成只读排查计划，plan 可交给 validate_fix_plan 复核。',
      annotations,
      inputSchema: scope.shape
    },
    async (input) =>
      query(async () => {
        const result = await inspect(input)
        const ids = result.candidates.map((item) => item.check)
        return {
          previewOnly: true,
          ...result,
          plan: ids.length ? { checks: ids } : null,
          steps: ids.map((id) => checks[id])
        }
      })
  )
  mcp.registerTool(
    'validate_fix_plan',
    {
      description:
        '复核检查证据和重复项。可指定快照核对证据，另传 changes 时按当前配置只读模拟目标或近期连接，需配置读取权限。',
      annotations,
      inputSchema: {
        ...scope.shape,
        plan: planSchema,
        changes: changesSchema.optional(),
        targets: impact.shape.targets,
        historyLimit: impact.shape.historyLimit.removeDefault().optional()
      }
    },
    async ({ plan, changes, targets, historyLimit, ...input }) => {
      if (changes && !access.permissions.allowConfigRead)
        return ctx.fail('预演修改需要配置读取权限。')
      if (!changes && (targets || historyLimit))
        return ctx.fail('指定预演目标或历史数量时需提供 changes。')
      return query(async () => {
        const result = await inspect(input)
        const items = plan.checks.map((check, index) => ({
          check,
          duplicate: plan.checks.indexOf(check) !== index,
          evidence: result.candidates.find((item) => item.check === check) ?? null
        }))
        const unverifiable: string[] = items
          .filter((item) => !item.evidence)
          .map((item) => item.check)
        if (!ctx.isAuthorized()) throw new Error()
        const simulation = changes
          ? await predict({ changes, targets, historyLimit: historyLimit ?? 16 }, ctx).catch(
              () => null
            )
          : null
        if (changes) {
          if (!simulation) unverifiable.push('simulation_unavailable')
          else if (simulation.reason) unverifiable.push(simulation.reason)
          else {
            unverifiable.push(...simulation.missing)
            for (const item of simulation.results ?? []) {
              if (item.status === 'unknown') unverifiable.push('target_' + item.index)
            }
          }
        }
        return {
          previewOnly: true,
          valid: !unverifiable.length && items.every((item) => !item.duplicate),
          unverifiable,
          simulation,
          items,
          missing: result.missing,
          snapshotTime: result.snapshotTime
        }
      })
    }
  )
  async function verificationInput(input: { before: string; after?: string }) {
    const task = automationBaseline(input.before, access.id, access.remote)
    if (!task) return comparison(input)
    // Older archives may have only an evicted snapshot ID.
    const action = task.definition.action
    if (action.tool !== 'verify_config_effect') throw new Error()
    const baseline = task.baseline ?? captureBaseline(action, access.id, access.remote)
    const report = await healthReport()
    if (baseline && report.time < baseline.time) throw new Error()
    const current = quality(report)
    const fields = Object.keys(action.expected) as (keyof typeof action.expected)[]
    const comparable = fields.filter((key) => baseline?.[key] != null && current[key] !== null)
    return {
      current,
      missing: fields.filter((key) => !comparable.includes(key)),
      changed: comparable.filter((key) => baseline?.[key] !== current[key])
    }
  }
  mcp.registerTool(
    'verify_config_effect',
    {
      description: '对比变更前快照和指定快照或当前状态，逐项核验期望值。仅验证观测结果。',
      annotations,
      inputSchema: {
        ...compare,
        expected: z
          .object({
            mode: z.enum(['direct', 'global', 'rule']).optional(),
            tunEnabled: z.boolean().optional(),
            dnsEnabled: z.boolean().optional(),
            systemProxyConfigured: z.boolean().optional(),
            coreReachable: z.boolean().optional(),
            rules: z.number().int().nonnegative().optional(),
            unhealthy: z.number().int().nonnegative().optional()
          })
          .strict()
          .refine((value) => Object.keys(value).length > 0)
      }
    },
    async ({ expected, ...input }) =>
      query(async () => {
        const result = await verificationInput(input)
        const items = (Object.keys(expected) as (keyof typeof expected)[]).map((field) => {
          const actual = result.current[field]
          return {
            field,
            expected: expected[field],
            actual,
            matched: actual === null ? null : actual === expected[field],
            changed: result.missing.includes(field) ? null : result.changed.includes(field)
          }
        })
        return {
          ...result,
          items,
          status: items.some((item) => item.matched === false)
            ? 'mismatch'
            : items.some((item) => item.matched === null)
              ? 'unknown'
              : 'matched'
        }
      })
  )
  mcp.registerTool(
    'generate_diagnostic_report',
    {
      description: '汇总健康指标、异常日志、事件关联和排查步骤。可指定快照和基线 before。',
      annotations,
      inputSchema: {
        ...correlationSchema.shape,
        snapshotId: snapshotId.optional(),
        before: snapshotId.optional()
      }
    },
    async (input) =>
      query(async () => {
        const report = input.snapshotId ? snapshot(input.snapshotId) : await healthReport()
        const { failures: evidence, ...events } = await correlate(input, access, report.time)
        const result = diagnosis(report, evidence)
        return {
          ...result,
          events,
          steps: result.candidates.map((item) => checks[item.check]),
          comparison: input.before ? await comparison({ before: input.before }, report) : null
        }
      })
  )
}
