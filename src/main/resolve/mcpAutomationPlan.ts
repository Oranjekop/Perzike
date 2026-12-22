import { z } from 'zod'

const name = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{C}]+$/u)
const id = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .optional()
const trigger = z.discriminatedUnion('type', [
  z.object({ type: z.literal('manual') }).strict(),
  z.object({ type: z.literal('interval'), minutes: z.number().int().min(1).max(10080) }).strict(),
  z
    .object({
      type: z.literal('weekly'),
      weekday: z.number().int().min(0).max(6).describe('本地时间，周日为 0'),
      hour: z.number().int().min(0).max(23),
      minute: z.number().int().min(0).max(59).default(0)
    })
    .strict(),
  z.object({ type: z.literal('network_change') }).strict(),
  z.object({ type: z.literal('node_failure'), name }).strict(),
  z.object({ type: z.literal('subscription_update') }).strict(),
  z.object({ type: z.literal('config_update') }).strict()
])
const action = z.discriminatedUnion('tool', [
  z
    .object({ tool: z.literal('get_traffic_trend'), period: z.literal('week').default('week') })
    .strict(),
  z
    .object({
      tool: z.literal('get_subscription_usage'),
      id,
      offset: z.number().int().min(0).max(100000).default(0),
      usagePercent: z.number().min(1).max(100).default(90),
      expiryDays: z.number().int().min(0).max(365).default(7)
    })
    .strict(),
  z.object({ tool: z.literal('get_health_report') }).strict(),
  z
    .object({
      tool: z.literal('test_group_delay'),
      group: name,
      nodes: z.array(name).min(1).max(5).optional(),
      offset: z.number().int().min(0).max(100000).default(0),
      limit: z.number().int().min(1).max(5).default(5)
    })
    .strict(),
  z.object({ tool: z.literal('diagnose_proxy'), group: name.optional() }).strict(),
  z.object({ tool: z.literal('validate_profile'), id }).strict(),
  z
    .object({
      tool: z.literal('verify_config_effect'),
      before: z.string().uuid(),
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
    })
    .strict()
])

export const definition = z
  .object({
    name,
    trigger,
    action,
    timeoutMs: z.number().int().min(1000).max(60000).default(15000),
    retries: z.number().int().min(0).max(2).default(1),
    cooldownSeconds: z.number().int().min(5).max(86400).default(30)
  })
  .strict()
export type Definition = z.infer<typeof definition>
type Trigger = Definition['trigger']
type Action = Definition['action']
export const monitorTool = 'get_proxy_failure_history'
export function plan({ trigger, action }: Definition) {
  const { tool, ...params } = action
  const args =
    action.tool === 'get_subscription_usage' ? { id: action.id, offset: action.offset } : params
  return { tool, args, monitor: trigger.type === 'node_failure' ? monitorTool : null }
}
export function nextRun(trigger: Trigger, now: number) {
  if (trigger.type === 'interval') return now + trigger.minutes * 60000
  if (trigger.type !== 'weekly') return null
  const date = new Date(now)
  date.setDate(date.getDate() + ((trigger.weekday - date.getDay() + 7) % 7))
  date.setHours(trigger.hour, trigger.minute, 0, 0)
  if (date.getTime() <= now) date.setDate(date.getDate() + 7)
  return date.getTime()
}

const usage = z.object({
  id: z.string().nullable(),
  usedBytes: z.number().nullable(),
  totalBytes: z.number().nullable(),
  expiresAt: z.number().nullable()
})
export function summarize(action: Action, data: Record<string, unknown>): Record<string, unknown> {
  switch (action.tool) {
    case 'get_subscription_usage': {
      const profiles = z.array(usage).max(30).parse(data.profiles)
      const rows = profiles.map((row) => {
        const percent =
          row.totalBytes && row.usedBytes !== null ? (row.usedBytes / row.totalBytes) * 100 : null
        return {
          ...row,
          percent,
          usageAlert: percent === null ? null : percent >= action.usagePercent,
          expiryAlert:
            row.expiresAt === null
              ? null
              : row.expiresAt <= Date.now() + action.expiryDays * 86400000
        }
      })
      return {
        total: data.total,
        offset: action.offset,
        truncated: Number(data.total) > action.offset + profiles.length,
        usageAlerts: rows.filter((row) => row.usageAlert).length,
        expiryAlerts: rows.filter((row) => row.expiryAlert).length,
        profiles: rows
      }
    }
    case 'test_group_delay':
      return {
        group: action.group,
        offset: data.offset,
        nextOffset: data.nextOffset,
        total: data.total,
        nodes: z
          .array(
            z.object({
              node: z.string(),
              delayMs: z.number().nullable(),
              error: z.string().nullable()
            })
          )
          .max(5)
          .parse(data.nodes)
      }
    case 'get_health_report':
      return {
        findings: data.findings,
        connections: data.connections,
        rules: data.rules,
        unhealthy: (data.nodes as { unhealthy?: number } | null)?.unhealthy ?? null
      }
    case 'diagnose_proxy':
      return {
        coreReachable: data.coreReachable,
        mode: data.mode,
        recentWarningsAndErrors: data.recentWarningsAndErrors,
        groups: data.groups
      }
    case 'get_traffic_trend':
      return { period: data.period, points: data.points, asOf: data.asOf }
    case 'verify_config_effect':
      return { status: data.status, items: data.items }
    case 'validate_profile':
      return { valid: data.valid, source: data.source }
  }
}
