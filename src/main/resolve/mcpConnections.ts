import { channel } from 'node:diagnostics_channel'
import { isIP } from 'node:net'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mihomoGetConnections } from '../core/mihomoApi'
import { getCachedMihomoLogs } from '../utils/log'
import {
  eventKinds,
  eventMatches,
  events,
  ObservationQueue,
  recentEvents,
  setEventsEnabled,
  severities
} from './mcpEvents'
import { registerTraffic, setTrafficEnabled } from './mcpTraffic'

const snapshots = channel('perzike:mihomo:connections')
const historyLimit = 2000
const historyTTL = 30 * 60_000
type Summary = ReturnType<typeof summarize>
const history = new Map<string, Summary & { lastSeen: number }>()
const openings = new ObservationQueue<Summary & { timestamp: number }>(500)
let details = new WeakMap<Summary, ReturnType<typeof connectionDetails>>()
let logCache = new WeakMap<ControllerLog, string>()
let cleanup: NodeJS.Timeout | undefined

const filter = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .transform((value) => value.toLowerCase())
  .optional()
const pagination = {
  offset: z.number().int().min(0).max(100_000).default(0),
  limit: z.number().int().min(1).max(50).default(20)
}
export const connectionFilters = {
  host: filter,
  process: filter,
  rule: filter,
  proxy: filter,
  network: z.enum(['tcp', 'udp']).optional()
}
const connectionSchema = { ...pagination, ...connectionFilters }
const recentSchema = { ...connectionSchema, status: z.enum(['active', 'closed']).optional() }
type ConnectionQuery = z.infer<z.ZodObject<typeof recentSchema>>
const timestamp = z
  .union([
    z.number().int().min(0).max(8640000000000000),
    z
      .string()
      .datetime({ offset: true })
      .transform((value) => Date.parse(value))
      .pipe(z.number().finite())
  ])
  .optional()

function connectionDetails({ metadata }: ControllerConnectionDetail) {
  const address = (value: string) =>
    typeof value === 'string' && !value.includes('%') && isIP(value) ? value : null
  const path = metadata.processPath
  const processPath =
    typeof path === 'string' &&
    path.length <= 512 &&
    /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path) &&
    !/[\p{C}@?=#]|(?:token|secret|password|bearer|credential|api[-_]?key)/iu.test(path)
      ? path.replace(/([\\/](?:Users|home|Documents and Settings|profiles)[\\/])[^\\/]+/gi, '$1~')
      : null
  const remote = metadata.remoteDestination?.match(/^(?:\[([a-f0-9:]+)\]|([\d.]+)):\d{1,5}$/i)
  return {
    sourceIP: address(metadata.sourceIP),
    sourcePort: /^\d{1,5}$/.test(metadata.sourcePort) ? metadata.sourcePort : null,
    inboundIP: address(metadata.inboundIP),
    destinationIP: address(metadata.destinationIP),
    remoteIP:
      address(metadata.remoteDestination) ?? (remote ? address(remote[1] ?? remote[2]) : null),
    processPath
  }
}

function label(value: string): string {
  return typeof value === 'string' &&
    !/[\p{C}@/\\?=#]|(?:token|secret|password|bearer)\b/iu.test(value)
    ? value.slice(0, 128)
    : ''
}

export function connectionRulePayload(rule: string, payload: string): string | null {
  return typeof payload === 'string' &&
    /^(?:domain(?:suffix|keyword)?|geosite|geoip|ruleset|ipcidr|match)$/i.test(rule) &&
    /^[\p{L}\p{N}._,/:*-]{1,256}$/u.test(payload)
    ? payload
    : null
}

function safeHost(value: string): string {
  return value && /^[\p{L}\p{N}._-]{1,253}$/u.test(value) && !isIP(value) ? value : ''
}

function summarize({
  id,
  metadata,
  chains,
  rule,
  rulePayload,
  upload,
  download,
  start
}: ControllerConnectionDetail) {
  const sniffHost = safeHost(metadata.sniffHost)
  return {
    id,
    status: 'active' as 'active' | 'closed',
    host: safeHost(metadata.host) || sniffHost,
    sniffHost,
    type: label(metadata.type),
    dnsMode: label(metadata.dnsMode),
    inboundName: label(metadata.inboundName),
    inboundPort: /^\d{1,5}$/.test(metadata.inboundPort) ? metadata.inboundPort : '',
    process:
      typeof metadata.process === 'string'
        ? label(metadata.process.split(/[\\/]/).pop() ?? '')
        : '',
    network: metadata.network === 'tcp' || metadata.network === 'udp' ? metadata.network : '',
    destinationPort: /^\d{1,5}$/.test(metadata.destinationPort) ? metadata.destinationPort : '',
    rule: label(rule),
    rulePayload: connectionRulePayload(rule, rulePayload),
    chains: Array.isArray(chains) ? chains.slice(-16).reverse().map(label).filter(Boolean) : [],
    upload: Number.isFinite(upload) ? upload : 0,
    download: Number.isFinite(download) ? download : 0,
    uploadSpeed: null as number | null,
    downloadSpeed: null as number | null,
    start: typeof start === 'string' && /^[\dT:.Z+-]{1,40}$/.test(start) ? start : ''
  }
}

function activeSummary(connection: ControllerConnectionDetail, now: number): Summary {
  const current = summarize(connection)
  const sample = history.get(connection.id)
  if (
    sample?.status === 'active' &&
    sample.start === current.start &&
    now - sample.lastSeen <= 10_000
  ) {
    current.uploadSpeed = sample.uploadSpeed
    current.downloadSpeed = sample.downloadSpeed
  }
  return current
}

function withDuration(entry: Summary & { lastSeen?: number }, now: number) {
  const start = Date.parse(entry.start)
  const end = entry.status === 'closed' ? (entry.lastSeen ?? now) : now
  return { ...entry, durationMs: Number.isFinite(start) ? Math.max(0, end - start) : null }
}

function prune(now = Date.now()): void {
  openings.prune((item) => item.timestamp <= now - historyTTL)
  for (const [id, entry] of history) {
    if (entry.lastSeen > now - historyTTL && history.size <= historyLimit) break
    history.delete(id)
  }
}

function sameMetadata(
  entry: Summary,
  { metadata, rule, rulePayload, chains }: ControllerConnectionDetail
): boolean {
  return (
    entry.host === (metadata.host || metadata.sniffHost || '') &&
    entry.sniffHost === (metadata.sniffHost || '') &&
    entry.process === (metadata.process || '') &&
    entry.network === (metadata.network || '') &&
    entry.destinationPort === (metadata.destinationPort || '') &&
    entry.type === (metadata.type || '') &&
    entry.dnsMode === (metadata.dnsMode || '') &&
    entry.inboundName === (metadata.inboundName || '') &&
    entry.inboundPort === (metadata.inboundPort || '') &&
    entry.rule === rule &&
    entry.rulePayload === (rulePayload || null) &&
    entry.chains.length === chains?.length &&
    entry.chains.every((name, index) => name === chains[chains.length - index - 1])
  )
}

export type SnapshotObserver = (
  entries: Iterable<Readonly<Summary>>,
  now: number,
  truncated: boolean
) => void
let captureObserver: SnapshotObserver | undefined

export function observeCaptureSnapshots(observer?: SnapshotObserver): void {
  captureObserver = observer
}

function recordSnapshot(message: unknown): void {
  const connections = (message as ControllerConnections)?.connections ?? []
  if (!Array.isArray(connections)) return
  const now = Date.now()
  prune(now)
  // A full snapshot omits connections that have closed since the previous update.
  const active = new Set<string>()
  for (
    let index = Math.max(0, connections.length - historyLimit);
    index < connections.length;
    index++
  ) {
    const connection = connections[index]
    if (
      typeof connection?.id !== 'string' ||
      !connection.id ||
      connection.id.length > 128 ||
      !connection.metadata
    )
      continue
    active.add(connection.id)
    const previous = history.get(connection.id)
    const continuing = previous?.status === 'active' && previous.start === connection.start
    const entry =
      continuing && sameMetadata(previous, connection)
        ? previous
        : { ...summarize(connection), lastSeen: now }
    details.set(entry, connectionDetails(connection))
    if (!continuing) openings.push({ ...entry, timestamp: now })
    if (continuing) {
      const seconds = (now - previous.lastSeen) / 1000
      const upload = Number.isFinite(connection.upload) ? connection.upload : 0
      const download = Number.isFinite(connection.download) ? connection.download : 0
      entry.uploadSpeed =
        seconds > 0 ? Math.round(Math.max(0, upload - previous.upload) / seconds) : null
      entry.downloadSpeed =
        seconds > 0 ? Math.round(Math.max(0, download - previous.download) / seconds) : null
      entry.lastSeen = now
      entry.upload = upload
      entry.download = download
    }
    history.delete(connection.id)
    history.set(connection.id, entry)
  }
  for (const entry of history.values()) {
    if (active.has(entry.id)) continue
    entry.status = 'closed'
    entry.uploadSpeed = entry.downloadSpeed = 0
  }
  prune(now)
  captureObserver?.(history.values(), now, connections.length > historyLimit)
}

export function setHistoryEnabled(enabled: boolean): void {
  setEventsEnabled(enabled)
  if (enabled === Boolean(cleanup)) return
  setTrafficEnabled(enabled)
  if (enabled) {
    snapshots.subscribe(recordSnapshot)
    cleanup = setInterval(prune, 30_000)
    cleanup.unref()
  } else {
    snapshots.unsubscribe(recordSnapshot)
    clearInterval(cleanup)
    cleanup = undefined
    history.clear()
    openings.clear()
    details = new WeakMap()
    logCache = new WeakMap()
  }
}

function matches(value: string, filter?: string): boolean {
  return !filter || value.toLowerCase().includes(filter)
}

export function connectionMatches(
  entry: Summary,
  query: Omit<ConnectionQuery, 'offset' | 'limit'>
): boolean {
  return (
    (!query.status || entry.status === query.status) &&
    (!query.network || entry.network === query.network) &&
    matches(entry.host, query.host) &&
    matches(entry.process, query.process) &&
    (matches(entry.rule, query.rule) || matches(entry.rulePayload ?? '', query.rule)) &&
    (!query.proxy || entry.chains.some((name) => matches(name, query.proxy)))
  )
}

function connectionPage(entries: Iterable<Summary>, query: ConnectionQuery) {
  const connections: Summary[] = []
  let total = 0
  for (const entry of entries) {
    if (!connectionMatches(entry, query)) continue
    if (total >= query.offset && connections.length < query.limit) connections.push(entry)
    total++
  }
  const now = Date.now()
  return { total, connections: connections.map((entry) => withDuration(entry, now)) }
}

function redactLog(payload: string): string {
  return payload
    .slice(0, 2048)
    .replace(/[\r\n]/g, ' ')
    .replace(
      /(?:authorization|cookie|password|passwd|token|secret|api[-_ ]?key|bearer|uuid|credential|private[-_ ]?key|user(?:name)?["']?\s*[:=]|[a-z]:\\|\/(?:Users|home)\/)[\s\S]*/i,
      '[已隐藏]'
    )
    .replace(/\S+/g, (word) => (/[@?=\\/]/.test(word) ? '[已隐藏]' : word))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP]')
    .replace(/(?:[\da-f]{0,4}:){2,}[\da-f:]*/gi, '[IP]')
    .replace(/[\w-]{32,}/g, '[已隐藏]')
    .slice(0, 512)
}

function cachedMessage(log: ControllerLog): string {
  let message = logCache.get(log)
  if (message === undefined) {
    message = redactLog(log.payload)
    logCache.set(log, message)
  }
  return message
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '')
}

export function captureSource(entry: Readonly<Summary>) {
  return details.get(entry)?.sourceIP ?? ''
}

export function simulationHistory(limit: number) {
  if (!cleanup) return null
  prune()
  return [...history.values()]
    .reverse()
    .slice(0, limit)
    .map((entry) => ({ ...entry, ...details.get(entry) }))
}

export async function connectionEvidence(domain: string) {
  const session = cleanup
  const key = normalizeHost(domain.trim())
  if (!session || !safeHost(key)) return { available: false }
  const snapshot = await mihomoGetConnections().catch(() => null)
  if (session !== cleanup) return { available: false }
  const now = Date.now()
  prune(now)
  const matchesDomain = (host: string): boolean => !!host && normalizeHost(host) === key
  const active = (snapshot?.connections ?? [])
    .filter(({ metadata }) => matchesDomain(metadata.host) || matchesDomain(metadata.sniffHost))
    .slice(0, 10)
    .map((connection) => withDuration(activeSummary(connection, now), now))
  const recent = [...history.values()]
    .reverse()
    .filter((entry) => matchesDomain(entry.host) || matchesDomain(entry.sniffHost))
    .slice(0, 10)
    .map((entry) => withDuration(entry, now))
  const errors: ControllerLog[] = []
  for (const log of getCachedMihomoLogs().reverse()) {
    if (log.timestamp < now - historyTTL || (log.type !== 'warning' && log.type !== 'error'))
      continue
    const payload = cachedMessage(log)
    if (!payload.match(/[\p{L}\p{N}._-]+/gu)?.some(matchesDomain)) continue
    errors.push({ type: log.type, time: new Date(log.timestamp).toISOString(), payload })
    if (errors.length === 10) break
  }
  return { available: true, coreAvailable: !!snapshot, active, recent, errors }
}

export function registerConnections(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean,
  clientId = 'local',
  allowHistory = false
): void {
  const annotations = { readOnlyHint: true, openWorldHint: false }
  const unavailable = () => ({
    isError: true,
    content: [{ type: 'text' as const, text: 'Perzike 内核暂不可用，或配置已变更。' }]
  })
  mcp.registerTool(
    'list_connections',
    {
      description:
        '分页查看活动连接。主机名、进程名、规则和代理链名称支持忽略大小写的包含匹配。uploadSpeed、downloadSpeed 为最近采样字节/秒，采样不足为 null。durationMs 为持续毫秒数。',
      inputSchema: connectionSchema,
      annotations
    },
    async (query) => {
      if (!isAuthorized()) return unavailable()
      try {
        const { connections } = await mihomoGetConnections()
        if (!isAuthorized()) return unavailable()
        const now = Date.now()
        const active = (connections ?? []).map((connection) => activeSummary(connection, now))
        return result(connectionPage(active, query))
      } catch {
        return unavailable()
      }
    }
  )
  mcp.registerTool(
    'get_connection_detail',
    {
      description: '按连接列表中的 id 查询活动连接详情，已结束时返回最近观测记录。',
      inputSchema: { id: z.string().trim().min(1).max(128) },
      annotations
    },
    async ({ id }) => {
      if (!isAuthorized()) return unavailable()
      const snapshot = await mihomoGetConnections().catch(() => null)
      if (!isAuthorized()) return unavailable()
      const now = Date.now()
      prune(now)
      const current = snapshot?.connections?.find((connection) => connection.id === id)
      if (current)
        return result({
          ...withDuration(activeSummary(current, now), now),
          ...connectionDetails(current)
        })
      const entry = history.get(id)
      if (entry && (snapshot || entry.status === 'closed')) {
        return result({
          ...withDuration({ ...entry, status: 'closed', uploadSpeed: 0, downloadSpeed: 0 }, now),
          ...details.get(entry)
        })
      }
      if (!snapshot) return unavailable()
      return {
        isError: true,
        content: [{ type: 'text' as const, text: '未找到该连接或记录已过期。' }]
      }
    }
  )
  registerTraffic(mcp, result, isAuthorized, () => history.size, clientId, allowHistory)
  const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
  const eventFilter = {
    kind: z.enum(eventKinds).optional(),
    severity: z.enum(severities).optional(),
    keyword: filter
  }
  const watch = {
    cursor,
    limit: pagination.limit,
    timeoutMs: z.number().int().min(0).max(15000).default(5000)
  }
  const busy = () => ({
    isError: true,
    content: [{ type: 'text' as const, text: '并发等待过多，请稍后重试。' }]
  })
  mcp.registerTool(
    'watch_events',
    {
      description:
        '按时间正序限时等待新增事件。省略 cursor 从现在开始，后续传返回的 cursor。expired 表示历史已截断。',
      inputSchema: { ...watch, ...eventFilter },
      annotations
    },
    async (query, { signal }) => {
      const session = cleanup
      if (!session || !isAuthorized()) return unavailable()
      const page = await events.watch(query, eventMatches(query, clientId), signal)
      if (session !== cleanup || !isAuthorized() || signal.aborted) return unavailable()
      if (!page) return busy()
      const { items, ...meta } = page
      return result({ ...meta, events: items })
    }
  )
  const { host, process: processFilter, rule, proxy, network } = connectionSchema
  mcp.registerTool(
    'watch_connections',
    {
      description:
        '限时等待采样中新出现的连接，支持域名、进程等过滤。省略 cursor 从现在开始，传返回的 cursor 续读，最多保留 500 条。首帧包含已有连接。',
      inputSchema: { ...watch, host, process: processFilter, rule, proxy, network },
      annotations
    },
    async (query, { signal }) => {
      const session = cleanup
      if (!session || !isAuthorized()) return unavailable()
      prune()
      const page = await openings.watch(query, (item) => connectionMatches(item, query), signal)
      if (session !== cleanup || !isAuthorized() || signal.aborted) return unavailable()
      if (!page) return busy()
      const { items, ...meta } = page
      return result({ ...meta, connections: items })
    }
  )
  mcp.registerTool(
    'get_recent_events',
    {
      description:
        '倒序查看授权期间最近 200 条事件。since、until 为毫秒或带时区 ISO 时间，cursor 传上页 nextCursor 查看更早事件。',
      inputSchema: { ...pagination, ...eventFilter, since: timestamp, until: timestamp, cursor },
      annotations
    },
    async ({ kind, offset, limit, ...query }) => {
      if (!isAuthorized()) return unavailable()
      if ((query.since ?? 0) > (query.until ?? Infinity))
        return {
          isError: true,
          content: [{ type: 'text' as const, text: '开始时间不能晚于结束时间。' }]
        }
      return result(recentEvents(offset, limit, kind, query, clientId))
    }
  )
  mcp.registerTool(
    'list_recent_connections',
    {
      description:
        '按最后观测时间倒序查看近 30 分钟最多 2000 条连接。status 为 active（活动）或 closed（已从快照消失）。lastSeen 为毫秒时间戳。',
      inputSchema: recentSchema,
      annotations
    },
    async (query) => {
      if (!isAuthorized()) return unavailable()
      prune()
      return result(connectionPage([...history.values()].reverse(), query))
    }
  )
  mcp.registerTool(
    'search_logs',
    {
      description:
        '倒序检索内核缓存日志。关键词匹配脱敏文本，忽略大小写。since、until 均含边界，支持毫秒时间戳或带时区的 ISO 8601 时间。',
      inputSchema: {
        ...pagination,
        level: z.enum(['debug', 'info', 'warning', 'error']).optional(),
        keyword: filter,
        since: timestamp,
        until: timestamp
      },
      annotations
    },
    async ({ level, keyword, offset, limit, since, until }) => {
      if (!isAuthorized()) return unavailable()
      if (since !== undefined && until !== undefined && since > until) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: '开始时间不能晚于结束时间。' }]
        }
      }
      const logs: ControllerLog[] = []
      let total = 0
      for (const log of getCachedMihomoLogs().reverse()) {
        const { type, timestamp } = log
        if (level && level !== type) continue
        if (since !== undefined && timestamp < since) continue
        if (until !== undefined && timestamp > until) continue
        const inPage = total >= offset && logs.length < limit
        if (!inPage && !keyword) {
          total++
          continue
        }
        const message = cachedMessage(log)
        if (!matches(message, keyword)) continue
        if (inPage) logs.push({ type, time: new Date(timestamp).toISOString(), payload: message })
        total++
      }
      return result({ total, logs })
    }
  )
}
