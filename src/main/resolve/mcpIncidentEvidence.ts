import { z } from 'zod'
import { getCachedMihomoLogs } from '../utils/log'
import type { McpAccess } from './mcpAccess'
import { recentEvents } from './mcpEvents'
import { counts } from './mcpLabels'
import { errorType, message, range } from './mcpLogbook'
import { readLogbook } from './mcpLogStore'

export const windowSchema = z.object({
  ...range,
  limit: z.number().int().min(1).max(50).default(20)
})
type Window = z.infer<typeof windowSchema>
export const correlationSchema = windowSchema.extend({
  windowSeconds: z.number().int().min(1).max(600).default(60)
})

export function failures(
  { since = 0, until = Date.now(), limit }: Window,
  matchesSource?: (payload: string) => boolean
) {
  if (since > until) throw new Error()
  const logs = getCachedMihomoLogs()
  const samples = logs
    .flatMap(({ timestamp, type, payload }) => {
      if (timestamp < since || timestamp > until || (type !== 'warning' && type !== 'error'))
        return []
      if (matchesSource && !matchesSource(payload)) return []
      const text = message(payload)
      if (!/\b(?:dial|tcp|udp|connect(?:ion)?|lookup|dns|tls|handshake|resolve)\b/i.test(text))
        return []
      return [{ timestamp, level: type, category: errorType(text) }]
    })
    .sort((a, b) => b.timestamp - a.timestamp)
  const first = logs[0]?.timestamp ?? null
  return {
    source: 'cached_connection_warnings_and_errors',
    since,
    until,
    cacheStart: first,
    cacheEnd: logs.at(-1)?.timestamp ?? null,
    startsBeforeCache: first === null || since < first,
    total: samples.length,
    byType: counts(samples.map((s) => s.category)),
    samples: samples.slice(0, limit),
    truncated: samples.length > limit,
    missing: samples.length ? [] : ['matching_log_samples']
  }
}

export async function correlate(
  input: z.infer<typeof correlationSchema>,
  access: McpAccess,
  snapshotTime = Date.now()
) {
  const evidence = failures({
    ...input,
    until: Math.min(input.until ?? snapshotTime, snapshotTime)
  })
  const radius = input.windowSeconds * 1000
  const since = Math.max(0, evidence.since - radius)
  const until = Math.min(snapshotTime, evidence.until + radius)
  const recent = recentEvents(0, 200, undefined, { since, until }, access.id).events
  const journal = access.permissions.allowHistory
    ? await readLogbook(access.id).catch(() => null)
    : null
  const timeline = new Map<
    string,
    { timestamp: number; kind: string; action: string; severity: string }
  >()
  function add(timestamp: number, kind: string, action: string, severity: string) {
    timeline.set([timestamp, kind, action, severity].join('/'), {
      timestamp,
      kind,
      action,
      severity
    })
  }
  for (const item of recent) {
    if (item.kind === 'policy' && !access.permissions.allowPolicies) continue
    add(item.timestamp, item.kind, item.action, item.severity)
  }
  for (const item of journal?.entries ?? []) {
    if (item.timestamp < since || item.timestamp > until) continue
    if (item.kind === 'operation') {
      if (item.clientId === access.id) add(item.timestamp, item.kind, item.operation, item.severity)
    } else add(item.timestamp, item.kind, item.action, item.severity)
  }
  const events = [...timeline.values()].sort((a, b) => b.timestamp - a.timestamp)
  const pairs = evidence.samples.map((sample) => {
    let nearest: (typeof events)[number] | null = null
    let nearby = 0
    for (const event of events) {
      const offset = event.timestamp - sample.timestamp
      if (offset > radius) continue
      if (offset < -radius) break
      nearby++
      if (!nearest || Math.abs(offset) < Math.abs(nearest.timestamp - sample.timestamp))
        nearest = event
    }
    return {
      sample,
      nearby,
      nearest,
      offsetMs: nearest ? nearest.timestamp - sample.timestamp : null
    }
  })
  return {
    failures: evidence,
    windowSeconds: input.windowSeconds,
    eventRange: { since, until },
    events: events.slice(0, input.limit),
    eventCount: events.length,
    pairs,
    history: journal ? 'available' : access.permissions.allowHistory ? 'unavailable' : 'disabled',
    missing: [...evidence.missing, ...(events.length ? [] : ['events'])],
    basis: 'temporal_proximity_only'
  }
}

export const checks = {
  controller: '检查内核启动状态和控制器可达性。',
  service: '核对系统服务状态及内核进程。',
  route: '核对系统默认路由及网络连接。',
  proxy: '核对失败节点的延迟样本和策略组选择。',
  dns: '核对解析器可达性及域名解析记录。',
  tls: '核对系统时钟、证书有效期与握手日志。',
  timeout: '核对出口延迟、超时和目标服务响应。',
  refused: '核对目标服务端口和监听状态。',
  reset: '核对连接重置时间和上游服务日志。',
  unreachable: '核对目标网段的路由及出口。',
  authentication: '核对代理认证配置及授权状态。'
}
export type Check = keyof typeof checks
export function hypotheses(evidence: ReturnType<typeof failures>) {
  return evidence.byType.flatMap(({ key, count }) =>
    key === 'other'
      ? []
      : [
          {
            check: key as Check,
            source: 'cached_logs',
            count
          }
        ]
  )
}
