import { nodeHealth } from './mcpInsights'
import { safeTrafficLabel as label } from './mcpTraffic'
import { getAvoidanceSnapshot } from './mcpPolicies'
import type { proxyInventory } from './mcpProxySnapshot'

type Inventory = Awaited<ReturnType<typeof proxyInventory>>
type NodeInfo = ControllerProxiesDetail | ControllerGroupDetail

export function protocol(node: NodeInfo) {
  const fields = ['udp', 'xudp', 'tfo', 'mptcp', 'smux', 'uot'] as const
  const flags = Object.fromEntries(
    fields.map((key) => {
      const value = Reflect.get(node, key)
      return [key, typeof value === 'boolean' ? value : null]
    })
  )
  return { name: label(node.name), type: node.type, alive: nodeHealth(node).alive, ...flags }
}

export function failures(node: NodeInfo) {
  const events: { time: string; event: 'failure' | 'recovery'; delayMs: number | null }[] = []
  let failed = false
  const history = node.history ?? []
  for (const { time, delay } of history) {
    if (!Number.isFinite(delay) || delay < 0) continue
    if (!delay || failed)
      events.push({
        time: label(time),
        event: delay ? 'recovery' : 'failure',
        delayMs: delay || null
      })
    failed = !delay
  }
  return {
    samples: history.length,
    alive: nodeHealth(node).alive,
    failures: events.filter((e) => e.event === 'failure').length,
    events: events.slice(-100).reverse()
  }
}

export function candidates(
  group: ControllerGroupDetail,
  inventory: Inventory,
  offset = 0,
  limit = group.all.length
) {
  const { proxies } = inventory
  const avoided = getAvoidanceSnapshot()
    .filter((item) => item.group === group.name)
    .map((item) => item.node)
  const avoidedNames = new Set(avoided)
  const rows = group.all.slice(offset, offset + limit).map((name, index) => {
    const node = proxies[name]
    const extra = group.extra?.[name] ?? node?.extra?.[group.testUrl ?? '']
    const health = node ? nodeHealth(extra ? { ...node, ...extra } : node) : null
    return {
      name: label(name),
      priority: offset + index + 1,
      selected: name === group.now,
      type: node?.type ?? null,
      alive: health?.alive ?? extra?.alive ?? null,
      delayMs: health?.delayMs ?? null,
      successRate: health?.successRate ?? null,
      samples: health?.samples ?? 0,
      avoided: avoidedNames.has(name),
      resolved: !!node
    }
  })
  return { rows, avoided: avoided.map(label) }
}

export function explain(group: ControllerGroupDetail, inventory: Inventory) {
  const { rows, avoided } = candidates(group, inventory)
  const available = rows.filter((row) => row.alive && !row.avoided)
  let fastest: (typeof rows)[number] | null = null
  for (const row of available) {
    if (row.delayMs !== null && row.delayMs < (fastest?.delayMs ?? Infinity)) fastest = row
  }
  const selected = rows.find((row) => row.selected)
  let reason = '内核未提供选择依据'
  if (group.fixed) reason = '已手动固定'
  else if (group.type === 'Selector') reason = '按选择器当前设置转发'
  else if (group.type === 'LoadBalance') reason = '按连接负载均衡，实际出口取决于连接'
  else if (group.type === 'Relay') reason = '按配置顺序串联成员'
  else if (group.type === 'Fallback')
    reason = available[0]?.selected
      ? '当前节点为首个已知可用候选'
      : '按顺序回退，现有健康记录不足以确认选择'
  else if (group.type === 'URLTest')
    reason =
      fastest && fastest.delayMs === selected?.delayMs && selected.alive
        ? '当前节点处于已知最低延迟'
        : '自动测速选择，采样时间和切换容差可能影响结果'
  return {
    group: label(group.name),
    type: group.type,
    now: label(group.now),
    fixed: label(group.fixed ?? '') || null,
    reason,
    inferred: true,
    selected: selected ?? null,
    fastest: fastest ?? null,
    firstAvailable: available[0] ?? null,
    avoided: avoided.slice(0, 100)
  }
}

function outgoing(node: NodeInfo, active: boolean) {
  if ('all' in node) {
    if (!active || node.type === 'Relay' || (node.type === 'LoadBalance' && !node.fixed))
      return node.all
    const selected = node.fixed || node.now
    return selected ? [selected] : []
  }
  return node['dialer-proxy'] ? [node['dialer-proxy']] : []
}

export function dependencies(name: string, { proxies }: Inventory, offset: number, limit: number) {
  const direct = outgoing(proxies[name], false)
  const parents = Object.values(proxies).filter((node) => outgoing(node, false).includes(name))
  return {
    name: label(name),
    dependencies: direct.slice(offset, offset + limit).map(label),
    total: direct.length,
    usedBy: parents.slice(offset, offset + limit).map((node) => label(node.name)),
    usedByTotal: parents.length
  }
}

export function chain(name: string, inventory: Inventory) {
  const { proxies, unique, providers } = inventory
  const path = new Set<string>()
  const visited = new Set<string>()
  const steps: { name: string; parent: string | null; state: string }[] = []
  let truncated = false
  function visit(current: string, parent: string | null) {
    if (steps.length >= 200 || path.size >= 64) {
      truncated = true
      return
    }
    const node = proxies[current]
    let state = 'ok'
    if (path.has(current)) state = 'cycle'
    else if (!node)
      state = unique.get(current) === null ? 'ambiguous' : providers ? 'missing' : 'unresolved'
    else if (node.alive === false) state = 'unavailable'
    else if ('all' in node && !outgoing(node, true).length) state = 'empty'
    else if (
      'all' in node &&
      (node.fixed || node.now) &&
      node.type !== 'Relay' &&
      node.type !== 'LoadBalance' &&
      !node.all.includes(node.fixed || node.now)
    )
      state = 'invalid_selection'
    steps.push({ name: label(current), parent: parent ? label(parent) : null, state })
    if (!node || visited.has(current)) return
    visited.add(current)
    path.add(current)
    for (const child of outgoing(node, true)) {
      visit(child, current)
      if (truncated) break
    }
    path.delete(current)
  }
  visit(name, null)
  return {
    steps,
    truncated,
    hasCycle: steps.some((step) => step.state === 'cycle'),
    issues: steps.filter((step) => step.state !== 'ok').length
  }
}
