import { channel } from 'node:diagnostics_channel'

export const eventKinds = ['core', 'profile', 'network', 'policy'] as const
type EventKind = (typeof eventKinds)[number]
export const severities = ['info', 'warning', 'error'] as const
type Severity = (typeof severities)[number]
type RecentEvent = {
  kind: EventKind
  action: string
  timestamp: number
  severity: Severity
  clientId?: string
}

// Cursors are independent of the wall clock, including changes in the same millisecond.
export class ObservationQueue<T> {
  private cursor = 0
  private items: (T & { cursor: number })[] = []
  private listeners = new Set<() => void>()

  constructor(private capacity: number) {}

  push(item: T): void {
    this.items.push({ ...item, cursor: ++this.cursor })
    if (this.items.length > this.capacity) this.items.shift()
    for (const notify of this.listeners) notify()
  }

  clear(): void {
    this.items.length = 0
    this.cursor++
    for (const notify of this.listeners) notify()
  }

  recent() {
    return this.items.slice().reverse()
  }

  prune(expired: (item: T) => boolean): void {
    while (this.items.length && expired(this.items[0])) this.items.shift()
  }

  async watch(
    options: { cursor?: number; limit: number; timeoutMs: number },
    matches: (item: T) => boolean,
    signal: AbortSignal
  ) {
    const after = options.cursor ?? this.cursor
    let expired = after > this.cursor || after < (this.items[0]?.cursor ?? this.cursor + 1) - 1
    const collect = () =>
      this.items.filter((item) => (expired || item.cursor > after) && matches(item))
    let rows = collect()
    let timedOut = false
    if (!rows.length && !expired && options.timeoutMs && !signal.aborted) {
      if (this.listeners.size >= 16) return null
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          this.listeners.delete(notify)
          signal.removeEventListener('abort', finish)
          resolve()
        }
        const notify = () => {
          if (!this.items.length || matches(this.items[this.items.length - 1])) finish()
        }
        const timer = setTimeout(() => {
          timedOut = true
          finish()
        }, options.timeoutMs)
        this.listeners.add(notify)
        signal.addEventListener('abort', finish, { once: true })
      })
      expired = after < (this.items[0]?.cursor ?? this.cursor + 1) - 1
      rows = collect()
    }
    const items = rows.slice(0, options.limit)
    const hasMore = rows.length > items.length
    return {
      items,
      cursor: hasMore ? items[items.length - 1].cursor : this.cursor,
      hasMore,
      expired,
      timedOut
    }
  }
}

type EventFilter = {
  kind?: EventKind
  severity?: Severity
  keyword?: string
  since?: number
  until?: number
}
export function eventMatches(query: EventFilter, clientId: string) {
  return (item: RecentEvent) =>
    (!item.clientId || clientId === 'local' || item.clientId === clientId) &&
    (!query.kind || query.kind === item.kind) &&
    (!query.severity || query.severity === item.severity) &&
    (!query.keyword || (item.kind + ' ' + item.action).toLowerCase().includes(query.keyword)) &&
    item.timestamp >= (query.since ?? 0) &&
    item.timestamp <= (query.until ?? Infinity)
}

export const events = new ObservationQueue<RecentEvent>(200)
type Speed = { time: number; up: number; down: number }
export const speedEvents = new ObservationQueue<Speed>(300)
const samples = channel('perzike:mihomo:speed')
const journal = channel('perzike:mcp:events')
function recordSpeed(value: unknown): void {
  const { time, up, down } = value as Speed
  if ([time, up, down].every((n) => Number.isFinite(n) && n >= 0))
    speedEvents.push({ time, up, down })
}
let enabled = false

export function setEventsEnabled(value: boolean): void {
  if (enabled === value) return
  enabled = value
  if (enabled) samples.subscribe(recordSpeed)
  else {
    samples.unsubscribe(recordSpeed)
    speedEvents.clear()
    events.clear()
  }
}

// Callers supply fixed action names, never subscription URLs or raw errors.
export function recordEvent(kind: EventKind, action: string, clientId?: string): void {
  if ((!enabled && !journal.hasSubscribers) || !eventKinds.includes(kind)) return
  if (!/^[\p{L}\p{N} _.-]{1,80}$/u.test(action) || !action.trim()) return
  const severity = /fail|error|crash/i.test(action)
    ? 'error'
    : /offline|exited|warning|unexpected/i.test(action)
      ? 'warning'
      : 'info'
  const event: RecentEvent = {
    kind,
    action: action.trim(),
    timestamp: Date.now(),
    severity,
    clientId
  }
  if (enabled) events.push(event)
  if (journal.hasSubscribers) journal.publish(event)
}

export function recentEvents(
  offset: number,
  limit: number,
  kind?: EventKind,
  query: EventFilter & { cursor?: number } = {},
  clientId = 'local'
) {
  const selected = events
    .recent()
    .filter(eventMatches({ ...query, kind }, clientId))
    .filter((item) => item.cursor < (query.cursor ?? Infinity))
  const page = selected.slice(offset, offset + limit)
  return {
    total: selected.length,
    events: page,
    nextCursor: offset + limit < selected.length ? page.at(-1)?.cursor : null
  }
}
