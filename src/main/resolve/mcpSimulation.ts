import { isIP } from 'node:net'
import { z } from 'zod'
import { simulationHistory } from './mcpConnections'
import { aligned, configured, route, type RoutingRule } from './mcpRouting'
import { kind, safeName } from './mcpRuleSet'
import type { matchRule, Target } from './mcpRules'

const mode = z.enum(['direct', 'global', 'rule'])
const lines = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^[^\r\n\0]+$/)
  )
  .max(256)
const name = z.string().min(1).max(128)
export const changesSchema = z
  .object({
    mode: mode.optional(),
    rules: lines.optional(),
    prependRules: lines.optional(),
    appendRules: lines.optional(),
    removeIndexes: z.array(z.number().int().min(0)).max(256).optional(),
    selections: z
      .array(z.object({ group: name, node: name }).strict())
      .max(32)
      .optional()
  })
  .strict()
  .refine((change) => {
    if (change.rules && (change.removeIndexes || change.prependRules || change.appendRules))
      return false
    return !!(
      change.mode ||
      change.rules ||
      change.prependRules?.length ||
      change.appendRules?.length ||
      change.removeIndexes?.length ||
      change.selections?.length
    )
  }, '请指定变更。rules 全量替换与规则增删不可同时使用。')

export function unusedRules(
  rules: ControllerRulesDetail[],
  limit: number,
  offset: number,
  minMissCount: number,
  summarize: (rule: RoutingRule) => unknown
) {
  const items: unknown[] = []
  const counts = {
    disabled: 0,
    unknown: 0,
    used: 0,
    zeroHits: 0,
    neverEvaluated: 0,
    unknownMissCount: 0
  }
  let total = 0
  const scanned = Math.min(100000, rules.length)
  for (let i = 0; i < scanned; i++) {
    const rule = rules[i]
    const stats = rule.extra
    if (stats?.disabled) counts.disabled++
    else if (!Number.isSafeInteger(stats?.hitCount) || stats.hitCount < 0) counts.unknown++
    else if (stats.hitCount > 0) counts.used++
    else {
      counts.zeroHits++
      const known = Number.isSafeInteger(stats.missCount) && stats.missCount >= 0
      if (!known) counts.unknownMissCount++
      else if (!stats.missCount) counts.neverEvaluated++
      if (minMissCount && (!known || stats.missCount < minMissCount)) continue
      if (total++ >= offset && items.length < limit) items.push(summarize(rule))
    }
  }
  return {
    scanned,
    incomplete: scanned < rules.length,
    counts,
    total,
    offset,
    items,
    hasMore: offset + items.length < total,
    statisticsScope: '当前内核计数，统计起点未知，重载可能重置。'
  }
}

type State = NonNullable<Parameters<typeof matchRule>[3]>
type Mode = z.infer<typeof mode> | null
type Changes = z.infer<typeof changesSchema>

function historyTarget(entry: NonNullable<ReturnType<typeof simulationHistory>>[number]): Target {
  const host = entry.sniffHost || entry.host
  return {
    domain: host && !isIP(host) ? host : undefined,
    ip: entry.destinationIP || (isIP(host) ? host : undefined),
    port: Number(entry.destinationPort) || undefined,
    protocol: entry.network === 'tcp' || entry.network === 'udp' ? entry.network : undefined,
    sourceIp: entry.sourceIP || undefined,
    sourcePort: Number(entry.sourcePort) || undefined,
    process: entry.process || undefined,
    inName: entry.inboundName || undefined,
    inPort: Number(entry.inboundPort) || undefined,
    inType: entry.type || undefined
  }
}

function maskedDomain(value?: string) {
  if (!value || !/^[\p{L}\p{N}._-]{1,254}$/u.test(value) || isIP(value)) return null
  const labels = value.replace(/\.$/, '').split('.')
  const suffix = labels.length > 1 ? '.' + labels.pop() : ''
  return labels.map((label) => label.slice(0, 1) + '***').join('.') + suffix
}

function publicTarget({ domain, ip, port, protocol }: Target) {
  let address: string | null = null
  if (ip && isIP(ip) === 4) address = ip.split('.').slice(0, 2).join('.') + '.*.*'
  if (ip && isIP(ip) === 6) address = ip.split(':')[0] + ':*'
  return { domain: maskedDomain(domain), ip: address, port, protocol }
}

function ruleSummary(rule: {
  index: number
  type: string
  payload: string | null
  proxy: string | null
  noResolve?: boolean
}) {
  return {
    index: rule.index,
    type: rule.type,
    policy: rule.proxy,
    payload: kind(rule.type).startsWith('domain') ? maskedDomain(rule.payload ?? '') : null,
    noResolve: !!rule.noResolve
  }
}

function pathDetails(chain: string[], proxies: State['proxies'], incomplete = false) {
  const exit = chain.findIndex((name) => {
    const node = proxies && Object.hasOwn(proxies, name) ? proxies[name] : null
    return !node || !('now' in node)
  })
  return {
    chain,
    incomplete: incomplete || exit < 0,
    outbound: incomplete || exit < 0 ? null : chain[exit],
    dialerChain: exit < 0 ? [] : chain.slice(exit + 1)
  }
}

function proposedRules(rules: RoutingRule[], state: State, change: Changes) {
  const removed = new Set(change.removeIndexes)
  const next: RoutingRule[] = []
  function insert(lines: string[]) {
    for (const line of lines) {
      const rule = configured(line, next.length)
      if (!rule || (kind(rule.type) === 'match' ? !!rule.payload : !rule.payload)) return false
      next.push(rule)
    }
    return true
  }
  if (change.rules) return insert(change.rules) ? next : null
  if (!removed.size && !change.prependRules?.length && !change.appendRules?.length) return rules
  if (!insert(change.prependRules ?? [])) return null
  const offset = rules.length - (state.catalog?.rules.length ?? 0)
  for (const rule of rules) {
    if (removed.delete(rule.index)) continue
    // Resolve the original configuration before renumbering the retained rules.
    const base =
      rule.noResolve === undefined && state.catalog && offset >= 0
        ? configured(state.catalog.rules[rule.index - offset], rule.index)
        : null
    const condition: RoutingRule = base && aligned(rule, base) ? base : rule
    next.push({
      ...condition,
      extra: rule.extra,
      noResolve: !!condition.noResolve,
      index: next.length
    })
  }
  return !removed.size && insert(change.appendRules ?? []) ? next : null
}

export async function simulate(
  rules: ControllerRulesDetail[],
  state: State,
  currentMode: unknown,
  change: Changes,
  inputs: Target[] | undefined,
  limit: number,
  match: typeof matchRule,
  authorized: () => boolean
) {
  if (rules.length > 100000) return { status: 'unknown', reason: 'rule_limit' }
  const deadline = performance.now() + 5000
  const beforeMode = mode.safeParse(currentMode).data ?? null
  const afterMode = change.mode ?? beforeMode
  const afterRules = proposedRules(rules, state, change)
  if (!afterRules) return { status: 'invalid', reason: 'rule_or_index' }
  if (afterRules.length > 100000) return { status: 'unknown', reason: 'rule_limit' }
  const proxies = state.proxies && change.selections?.length ? { ...state.proxies } : state.proxies
  const selections: Record<string, string | null>[] = []
  const seen = new Set<string>()
  for (const { group, node } of change.selections ?? []) {
    const previous = proxies && Object.hasOwn(proxies, group) ? proxies[group] : null
    if (
      !proxies ||
      !previous ||
      !('now' in previous) ||
      !previous.all.includes(node) ||
      seen.has(group)
    )
      return { status: 'invalid', reason: 'group_or_node' }
    seen.add(group)
    selections.push({
      group: safeName(group),
      before: safeName(previous.now),
      after: safeName(node)
    })
    proxies[group] = { ...previous, now: node, fixed: node }
  }
  const afterState = { ...state, proxies }
  const proposed = change.rules
    ? afterRules
    : [
        ...afterRules.slice(0, change.prependRules?.length ?? 0),
        ...afterRules.slice(afterRules.length - (change.appendRules?.length ?? 0))
      ]
  const diff = {
    mode: { before: beforeMode, after: afterMode },
    selections,
    rules: {
      before: rules.length,
      after: afterRules.length,
      replaced: !!change.rules,
      prepended: change.prependRules?.length ?? 0,
      appended: change.appendRules?.length ?? 0,
      removed: [...new Set(change.removeIndexes)],
      truncated: proposed.length > 32,
      proposed: proposed.slice(0, 32).map((rule) => ({
        index: rule.index,
        type: safeName(rule.type),
        policy: safeName(rule.proxy)
      }))
    }
  }
  const history = inputs ? null : simulationHistory(limit)
  const targets = inputs ?? history?.map(historyTarget) ?? []
  const unresolved = { policy: null, outbound: null, chain: null, incomplete: true }
  async function predict(target: Target, list: RoutingRule[], config: State, activeMode: Mode) {
    if (!authorized()) throw new Error()
    if (!activeMode || performance.now() >= deadline) return { status: 'unknown', ...unresolved }
    if (activeMode !== 'rule') {
      const policy = activeMode === 'direct' ? 'DIRECT' : 'GLOBAL'
      const decision = route(policy, config.proxies)
      return {
        status: 'mode',
        policy,
        ...pathDetails(decision.chain, config.proxies, decision.incomplete)
      }
    }
    const result = await match(list, target, false, config, false, deadline)
    if (!('rule' in result) || !result.rule?.proxy) return { status: result.status, ...unresolved }
    return {
      status: result.status,
      index: result.rule.index,
      policy: result.rule.proxy,
      rule: ruleSummary(result.rule),
      via: result.via?.map(ruleSummary),
      ...pathDetails(result.chain, config.proxies, result.incomplete)
    }
  }
  const summary = { changed: 0, unchanged: 0, unknown: 0 }
  const transitions = new Map<string, { before: string; after: string; count: number }>()
  const results: Record<string, unknown>[] = []
  for (const [index, target] of targets.entries()) {
    const before = await predict(target, rules, state, beforeMode)
    const after = await predict(target, afterRules, afterState, afterMode)
    const policyChanged = before.policy && after.policy ? before.policy !== after.policy : null
    const outboundChanged =
      before.outbound && after.outbound ? before.outbound !== after.outbound : null
    const chainChanged =
      before.chain && after.chain && !before.incomplete && !after.incomplete
        ? before.chain.length !== after.chain.length ||
          before.chain.some((name, i) => name !== after.chain?.[i])
        : null
    const status =
      chainChanged === null ? 'unknown' : chainChanged || outboundChanged ? 'changed' : 'unchanged'
    if (before.policy && after.policy) {
      const key = JSON.stringify([before.policy, after.policy])
      const transition = transitions.get(key) ?? {
        before: before.policy,
        after: after.policy,
        count: 0
      }
      transition.count++
      transitions.set(key, transition)
    }
    summary[status]++
    results.push({
      index,
      target: publicTarget(target),
      before,
      after,
      policyChanged,
      outboundChanged,
      chainChanged,
      status
    })
  }
  return {
    simulation: true,
    source: inputs ? 'targets' : 'history',
    diff,
    summary,
    policyTransitions: [...transitions.values()],
    results,
    historyAvailable: inputs ? undefined : !!history,
    budgetExceeded: performance.now() >= deadline
  }
}
