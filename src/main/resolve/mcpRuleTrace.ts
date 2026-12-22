import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mihomoRules } from '../core/mihomoApi'
import type { McpAccess } from './mcpAccess'
import { simulationHistory } from './mcpConnections'
import type { ManagementContext } from './mcpManagement'
import { analyze, route, sourceOf } from './mcpRouting'
import { overlap } from './mcpRuleOverlap'
import { kind, ruleCatalog } from './mcpRuleSet'
import {
  matchRule,
  publicRule,
  snapshot,
  targetSchema,
  type RuleTrace,
  type Target
} from './mcpRules'

const annotations = { readOnlyHint: true, openWorldHint: false }
const index = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const limit = z.number().int().min(1).max(100).default(20)
const pair = { firstIndex: index, secondIndex: index }
const name = z.string().trim().min(1).max(128)
type Rules = ControllerRulesDetail[]

async function traceTarget(
  rules: Rules,
  target: Target,
  page?: { offset: number; limit: number },
  expected?: number
) {
  if (!Object.values(target).some((value) => value != null)) return { status: 'missing_target' }
  const wanted = expected == null ? null : rules.find((rule) => rule.index === expected)
  if (expected != null && !wanted) return { found: false }
  const state = await snapshot()
  const rows: Record<string, unknown>[] = []
  const path: Record<string, unknown>[] = []
  let selected: Record<string, unknown> | null = null
  let tested = 0
  let remaining = 256
  const trace: RuleTrace = {
    conditions: [],
    truncated: false,
    record(rule, parents, reason) {
      const position = tested++
      const onPage = page && position >= page.offset && rows.length < page.limit
      const inspect = !parents.length && rule.index === expected
      const inChain = reason === 'matched' || reason === 'enter_subrule'
      if (!onPage && !inspect && !inChain) return
      const row = {
        rule: publicRule(rule),
        parents: parents.map((item) => item.index),
        reason,
        conditions: trace.conditions,
        truncated: trace.truncated
      }
      if (onPage) {
        const conditions = trace.conditions.slice(0, remaining)
        remaining -= conditions.length
        rows.push({
          ...row,
          conditions,
          truncated: row.truncated || conditions.length < row.conditions.length
        })
      }
      if (inspect) selected = row
      if (inChain) {
        path.length = parents.length
        path.push(row)
      }
    }
  }
  const decision = await matchRule(
    rules,
    target,
    true,
    state,
    true,
    performance.now() + 2500,
    undefined,
    trace
  )
  const matched =
    'rule' in decision ? decision.rule : 'candidate' in decision ? decision.candidate : null
  const chain = matched ? path : []
  if (wanted) {
    const winner = ('via' in decision && decision.via?.[0]) || matched
    let reason = selected?.['reason'] ?? (winner ? 'earlier_match' : 'evaluation_incomplete')
    if (reason === 'enter_subrule')
      reason = winner?.index === expected ? 'matched' : 'subrule_no_hit'
    if (decision.status === 'unknown' && (reason === 'matched' || reason === 'earlier_match'))
      reason = 'uncertain_priority'
    return {
      found: true,
      expected: publicRule(wanted),
      evaluation: selected,
      reason,
      winner,
      decision,
      chain
    }
  }
  return {
    decision,
    chain,
    ...(page
      ? { tested, offset: page.offset, rows, truncated: tested > page.offset + rows.length }
      : {})
  }
}

function hitHistory(rule: ControllerRulesDetail, minutes: number, bucketMinutes: number) {
  const samples = simulationHistory(2000)
  if (!samples) return { available: false }
  const now = Date.now()
  const from = now - minutes * 60000
  const width = bucketMinutes * 60000
  const buckets = Array.from({ length: Math.ceil(minutes / bucketMinutes) }, (_, i) => ({
    from: new Date(from + i * width).toISOString(),
    hits: 0
  }))
  let hits = 0
  let unattributed = 0
  const type = kind(rule.type)
  for (const sample of samples) {
    const time = Date.parse(sample.start)
    if (!Number.isFinite(time) || time < from || time >= now || kind(sample.rule) !== type) continue
    if (type !== 'match') {
      if (!sample.rulePayload) {
        unattributed++
        continue
      }
      if (sample.rulePayload !== rule.payload) continue
    }
    buckets[Math.floor((time - from) / width)].hits++
    hits++
  }
  return {
    available: true,
    source: 'sampled_connection_starts',
    groupedBy: 'type_payload',
    rule: publicRule(rule),
    sampleSize: samples.length,
    hits,
    unattributed,
    buckets,
    bucketMinutes,
    until: new Date(now).toISOString()
  }
}

const advice: Record<string, string> = {
  redundant: '核对前置规则与 UDP 支持后合并重复条件',
  conflict: '核对策略优先级，将需要例外处理的条件移至宽泛条件之前',
  missingProvider: '修正规则集引用或恢复对应提供者',
  missingPolicy: '修正策略名或恢复代理组',
  missingSubRule: '检查子规则组名称和定义',
  possibleDnsLookup: '确认是否需要解析域名，再评估 no-resolve',
  zeroHits: '延长观察时间并确认规则适用场景'
}

export function registerRuleTrace(mcp: McpServer, ctx: ManagementContext, access: McpAccess) {
  const { allowDiagnostics, allowConfigRead, allowHistory } = access.permissions
  if (!allowDiagnostics) return
  async function read(run: () => Promise<Record<string, unknown>>) {
    try {
      if (ctx.isAuthorized()) {
        const data = await run()
        if (ctx.isAuthorized()) return ctx.result(data)
      }
    } catch {
      return ctx.fail('规则或规则集暂不可用，请检查内核和当前配置。')
    }
    return ctx.fail('当前授权已失效。')
  }
  function withRules(
    run: (rules: Rules) => Promise<Record<string, unknown>> | Record<string, unknown>
  ) {
    return read(async () => {
      const { rules } = await mihomoRules()
      if (!ctx.isAuthorized()) throw new Error()
      return run(rules)
    })
  }

  if (allowConfigRead)
    mcp.registerTool(
      'get_rule_source_location',
      {
        description:
          '按内核下标定位规则。generated 为生成 YAML，其他阶段列出同文候选位置，行列从 1 开始，最多十处。',
        inputSchema: { index },
        annotations
      },
      ({ index }) =>
        withRules(async (rules) => {
          const rule = rules.find((item) => item.index === index)
          if (!rule) return { found: false }
          return {
            found: true,
            rule: publicRule(rule),
            ...(await sourceOf(rules, rule, await ruleCatalog(), true))
          }
        })
    )

  mcp.registerTool(
    'get_rule_match_chain',
    {
      description:
        '静态推断目标命中的子规则、逻辑条件、规则集条目和出站代理链。未知前置条件会使结果仅为候选。',
      inputSchema: targetSchema.shape,
      annotations
    },
    (target) => withRules((rules) => traceTarget(rules, target))
  )

  mcp.registerTool(
    'trace_rule_evaluation',
    {
      description:
        '按实际求值顺序分页追踪静态匹配，列出禁用、条件失败、信息不足、PASS 和 UDP 跳过原因。',
      inputSchema: { ...targetSchema.shape, offset: index.default(0), limit },
      annotations
    },
    ({ offset, limit, ...target }) =>
      withRules((rules) => traceTarget(rules, target, { offset, limit }))
  )

  mcp.registerTool(
    'explain_rule_mismatch',
    {
      description: '按预期顶层规则下标和目标条件，解释未命中、提前命中或判断依据不足的原因。',
      inputSchema: { ...targetSchema.shape, index },
      annotations
    },
    ({ index, ...target }) => withRules((rules) => traceTarget(rules, target, undefined, index))
  )

  mcp.registerTool(
    'compare_rule_priority',
    {
      description: '比较两条顶层规则的实际顺序、可用性和静态覆盖关系。',
      inputSchema: pair,
      annotations
    },
    ({ firstIndex, secondIndex }) =>
      withRules(async (rules) => {
        const ordered = rules.filter(
          (rule) => rule.index === firstIndex || rule.index === secondIndex
        )
        if (ordered.length !== 2) return { found: false }
        const { proxies } = await snapshot()
        const eligible = ordered.filter(
          (rule) => !rule.extra?.disabled && !route(rule.proxy, proxies).pass
        )
        const comparison = analyze(eligible, null, proxies, 1, true)
        return {
          found: true,
          ordered: ordered.map(publicRule),
          firstEligible: eligible[0]?.index ?? null,
          coverage: comparison.issues[0] ?? null,
          policyCheck: !!proxies
        }
      })
  )

  mcp.registerTool(
    'find_shadowed_rules',
    {
      description:
        '查找同一作用域内被前置 MATCH、重复条件、域名后缀或网段覆盖的规则。静态结果需结合 UDP 和解析条件核对。',
      inputSchema: { limit },
      annotations
    },
    ({ limit }) =>
      withRules(async (rules) => {
        const { catalog, proxies } = await snapshot()
        return analyze(rules, catalog, proxies, limit, true)
      })
  )

  if (allowHistory)
    mcp.registerTool(
      'get_rule_hit_history',
      {
        description:
          '按规则类型和载荷汇总近 30 分钟内最多 2000 条采样连接的开始时间趋势。同条件规则共享统计，空桶表示未观察到。',
        inputSchema: {
          index,
          minutes: z.number().int().min(1).max(30).default(30),
          bucketMinutes: z.number().int().min(1).max(30).default(5)
        },
        annotations
      },
      ({ index, minutes, bucketMinutes }) =>
        withRules((rules) => {
          const rule = rules.find((item) => item.index === index)
          return rule ? hitHistory(rule, minutes, bucketMinutes) : { found: false }
        })
    )

  mcp.registerTool(
    'analyze_rule_set_overlap',
    {
      description:
        '按名称双向统计两个本地规则集的域名、后缀、CIDR 和 ASN 条目覆盖数。复杂条件标为未分析。',
      inputSchema: { left: name, right: name, limit },
      annotations
    },
    ({ left, right, limit }) => read(() => overlap(left, right, limit))
  )

  mcp.registerTool(
    'suggest_rule_optimization',
    {
      description: '根据遮蔽、引用缺失、解析开销和零命中记录生成只读优化建议。',
      inputSchema: { limit },
      annotations
    },
    ({ limit }) =>
      withRules(async (rules) => {
        const { catalog, proxies } = await snapshot()
        const conflicts = analyze(rules, catalog, proxies, limit, true)
        const diagnostics = analyze(rules, catalog, proxies, limit)
        const candidates = [
          ...conflicts.issues,
          ...diagnostics.issues.filter(
            (item) => !['conflict', 'shadowed'].includes(String(item.kind))
          )
        ]
        return {
          suggestions: candidates
            .slice(0, limit)
            .map((item) => ({ ...item, suggestion: advice[String(item.kind)] })),
          scanned: diagnostics.scanned,
          incomplete: conflicts.incomplete || diagnostics.incomplete,
          truncated: conflicts.truncated || diagnostics.truncated || candidates.length > limit
        }
      })
  )
}
