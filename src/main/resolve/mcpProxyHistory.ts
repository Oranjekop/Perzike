import { mihomoProxies } from '../core/mihomoApi'
import { getProfileConfig } from '../config/profile'
import { safeTrafficLabel as label } from './mcpTraffic'

type Change = {
  timestamp: number
  group: string
  from: string | null
  to: string | null
  action: 'select' | 'restore_auto' | 'manual' | 'automatic' | 'unknown'
  source: 'mcp' | 'sample'
}
const changes: Change[] = []
const previous = new Map<string, { now: string; fixed: string }>()
let timer: NodeJS.Timeout | null = null
let profile: string | null = null
let revision = 0
const intervalMs = 30000

function append(change: Change): void {
  changes.push(change)
  if (changes.length > 500) changes.shift()
}

export function recordProxySelection(group: string, from: string, node: string | null): void {
  if (!timer) return
  revision++
  append({
    timestamp: Date.now(),
    group,
    from: from || null,
    to: node,
    action: node === null ? 'restore_auto' : 'select',
    source: 'mcp'
  })
  previous.delete(group)
}

async function sample(): Promise<void> {
  const version = revision
  const current = (await getProfileConfig()).current ?? 'default'
  const { proxies } = await mihomoProxies()
  const after = (await getProfileConfig()).current ?? 'default'
  if (version !== revision || !timer || current !== after) return
  if (profile !== null && profile !== current) {
    previous.clear()
    changes.length = 0
  }
  profile = current
  const seen = new Set<string>()
  for (const node of Object.values(proxies)) {
    if (!('all' in node) || !node.now || node.type === 'LoadBalance' || node.type === 'Relay')
      continue
    const { name, now, type } = node
    const fixed = node.fixed || ''
    seen.add(name)
    const last = previous.get(name)
    if (last && (now !== last.now || fixed !== last.fixed)) {
      let action: Change['action'] = 'unknown'
      if (type === 'Selector' || fixed) action = 'manual'
      else if (last.fixed) action = 'restore_auto'
      else if (type === 'URLTest' || type === 'Fallback') action = 'automatic'
      append({
        timestamp: Date.now(),
        group: name,
        from: last.now,
        to: now,
        action,
        source: 'sample'
      })
    }
    previous.set(name, { now, fixed })
  }
  for (const name of previous.keys()) if (!seen.has(name)) previous.delete(name)
}

let pending: Promise<void> | null = null
function refresh(): Promise<void> {
  if (!timer) return Promise.resolve()
  if (!pending) {
    const work = sample()
      .catch(() => {})
      .finally(() => {
        if (pending === work) pending = null
      })
    pending = work
  }
  return pending
}

export function setProxyHistoryEnabled(enabled: boolean): void {
  if (enabled === !!timer) return
  revision++
  if (enabled) {
    timer = setInterval(refresh, intervalMs)
    timer.unref()
    void refresh()
  } else {
    if (timer) clearInterval(timer)
    timer = null
    pending = null
    changes.length = 0
    previous.clear()
    profile = null
  }
}

export async function switchHistory(limit: number, group?: string) {
  await refresh()
  const entries = changes.filter((item) => !group || item.group === group)
  return {
    enabled: !!timer,
    intervalMs,
    total: entries.length,
    items: entries
      .slice(-limit)
      .reverse()
      .map((item) => ({
        ...item,
        group: label(item.group),
        from: label(item.from ?? '') || null,
        to: label(item.to ?? '') || null
      }))
  }
}
