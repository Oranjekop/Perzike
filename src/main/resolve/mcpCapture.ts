import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext, ManagementTool } from './mcpManagement'
import {
  archiveFor,
  filtersSchema,
  rowLimit,
  sessionsFor,
  bucketMs,
  archiveBytes,
  sessionBytes,
  settingsSchema,
  presetName,
  presetsSchema,
  updateArchive,
  matchesRow,
  startSession,
  stopSession,
  type Session,
  type Row
} from './mcpCaptureStore'

export { flushCaptures, stopCaptures } from './mcpCaptureStore'

function requestIndicesByFirstSeen(session: Session) {
  // Admission can lag first observation. Keep the original index for detail lookups.
  const { requests } = session
  const indices = Array.from(requests.keys())
  if (requests.some((row, index) => index > 0 && row.firstSeen < requests[index - 1].firstSeen))
    indices.sort((a, b) => requests[a].firstSeen - requests[b].firstSeen)
  return indices
}

function summary({ requests, timeline, ...metadata }: Session) {
  return {
    ...metadata,
    status: metadata.stoppedAt === null ? 'running' : 'stopped',
    durationMs: (metadata.stoppedAt ?? Date.now()) - metadata.startedAt,
    connections: requests.length,
    upload: requests.reduce((sum, row) => sum + row.upload, 0),
    download: requests.reduce((sum, row) => sum + row.download, 0)
  }
}

type Dimension = 'host' | 'process' | 'proxy' | 'rule' | 'network'
function rank(rows: Row[], key: Dimension, limit: number) {
  const totals = new Map<
    string,
    { name: string; connections: number; upload: number; download: number }
  >()
  for (const row of rows) {
    const name = row[key]
    const item = totals.get(name) ?? { name, connections: 0, upload: 0, download: 0 }
    item.connections++
    item.upload += row.upload
    item.download += row.download
    totals.set(name, item)
  }
  return [...totals.values()]
    .sort((a, b) => b.download + b.upload - a.download - a.upload || b.connections - a.connections)
    .slice(0, limit)
}

function compare(before: Session, after: Session) {
  const baseline = summary(before)
  const current = summary(after)
  const hosts = (session: Session) =>
    new Set(session.requests.map((row) => row.host).filter(Boolean))
  const oldHosts = hosts(before)
  const newHosts = hosts(after)
  const added = [...newHosts].filter((host) => !oldHosts.has(host))
  const removed = [...oldHosts].filter((host) => !newHosts.has(host))
  return {
    baseline,
    current,
    delta: {
      connections: current.connections - baseline.connections,
      upload: current.upload - baseline.upload,
      download: current.download - baseline.download,
      durationMs: current.durationMs - baseline.durationMs
    },
    addedHostCount: added.length,
    removedHostCount: removed.length,
    addedHosts: added.slice(0, 50),
    removedHosts: removed.slice(0, 50)
  }
}

function exportData(session: Session, format: 'json' | 'csv') {
  const aliases = new Map<string, string>()
  function alias(field: Dimension, value: string) {
    if (!value) return ''
    const key = field + '/' + value
    if (!aliases.has(key)) aliases.set(key, field + '-' + (aliases.size + 1))
    return aliases.get(key)!
  }
  const rows = session.requests.map((row) => ({
    firstMs: row.firstSeen - session.startedAt,
    lastMs: row.lastSeen - session.startedAt,
    host: alias('host', row.host),
    process: alias('process', row.process),
    rule: alias('rule', row.rule),
    proxy: alias('proxy', row.proxy),
    network: row.network,
    destinationPort: row.destinationPort,
    upload: row.upload,
    download: row.download
  }))
  // CSV cells contain only generated aliases, constrained protocol/port values and numbers.
  const data =
    format === 'json'
      ? JSON.stringify(rows)
      : [
          'firstMs,lastMs,host,process,rule,proxy,network,destinationPort,upload,download',
          ...rows.map((row) => Object.values(row).join(','))
        ].join('\r\n')
  return { format, redacted: true, connections: rows.length, truncated: session.truncated, data }
}

export function registerCapture(mcp: McpServer, ctx: ManagementContext, access: McpAccess): void {
  if (!access.permissions.allowDiagnostics || !access.permissions.allowCapture) return
  const owner = access.id
  const sessionId = z.string().uuid()
  const missing = '找不到当前客户端的采集会话。'
  const find = async (id: string) =>
    (await sessionsFor(owner)).find((item) => item.sessionId === id)
  const authorized = () =>
    ctx.isAuthorized() && (access.expiresAt == null || Date.now() < access.expiresAt)
  function register<T extends z.ZodRawShape>(
    name: ManagementTool,
    description: string,
    inputSchema: T,
    run: (
      input: z.output<z.ZodObject<T>>
    ) => Promise<ReturnType<ManagementContext['result']> | ReturnType<ManagementContext['fail']>>,
    write = false
  ) {
    if (!ctx.enabled(name)) return
    mcp.registerTool<z.ZodRawShape, z.ZodRawShape>(
      name,
      {
        description,
        inputSchema,
        annotations: {
          readOnlyHint: !write,
          destructiveHint: [
            'delete_capture_session',
            'clear_capture_history',
            'set_capture_settings'
          ].includes(name),
          openWorldHint: false
        }
      },
      async (input) => {
        const execute = async () => {
          if (!authorized()) return ctx.fail('授权已变更，请重新连接。')
          try {
            const result = await run(input as z.output<z.ZodObject<T>>)
            return authorized() ? result : ctx.fail('授权已变更，请重新连接。')
          } catch {
            return ctx.fail(
              authorized() ? '采集历史读写失败，请检查数据目录。' : '授权已变更，请重新连接。'
            )
          }
        }
        return write ? ctx.mutate(name, 'capture', execute) : execute()
      }
    )
  }

  register(
    'get_capture_settings',
    '读取当前客户端采集时长、连接上限和历史保留策略。',
    {},
    async () => {
      return ctx.result({ settings: (await archiveFor(owner)).settings })
    }
  )
  register(
    'set_capture_settings',
    '修改默认采集参数。缩减保留天数、会话数和容量会立即淘汰超限历史。',
    { settings: settingsSchema.partial() },
    async ({ settings }) => {
      if (!Object.keys(settings).length) return ctx.fail('请提供采集设置。')
      const archive = await updateArchive(owner, authorized, (current, active) => {
        if (
          active &&
          settings.maxStorageBytes &&
          settings.maxStorageBytes < current.settings.maxStorageBytes
        )
          return {}
        return { settings: { ...current.settings, ...settings } }
      })
      if (settings.maxStorageBytes && archive.settings.maxStorageBytes !== settings.maxStorageBytes)
        return ctx.fail('请在当前采集结束后缩减容量。')
      return ctx.result({ settings: archive.settings })
    },
    true
  )
  register(
    'get_capture_storage_usage',
    '查看本客户端历史归档 JSON 字节数、容量和每个已结束会话的大小。',
    {},
    async () => {
      const archive = await archiveFor(owner)
      const usedBytes = archiveBytes(archive)
      const { maxStorageBytes, maxSessions } = archive.settings
      return ctx.result({
        usedBytes,
        maxStorageBytes,
        availableBytes: maxStorageBytes - usedBytes,
        maxSessions,
        sessions: archive.sessions.map((item) => ({
          sessionId: item.sessionId,
          bytes: sessionBytes(item)
        }))
      })
    }
  )

  const range = {
    from: z.number().int().nonnegative().optional().describe('起始 Unix 毫秒，含'),
    to: z.number().int().nonnegative().optional().describe('结束 Unix 毫秒，不含'),
    filters: filtersSchema.optional()
  }
  const inRange = (time: number, from = 0, to = Infinity) => time >= from && time < to
  register(
    'search_capture_sessions',
    '跨会话检索连接，按首次观测时间筛选，返回会话 ID 和从零开始的记录下标。',
    {
      ...range,
      offset: z.number().int().min(0).max(10500).default(0),
      limit: z.number().int().min(1).max(50).default(20)
    },
    async ({ filters, from, to, offset, limit }) => {
      if ((from ?? 0) >= (to ?? Infinity)) return ctx.fail('时间范围无效。')
      const requests: (Row & { sessionId: string; requestIndex: number })[] = []
      let total = 0
      for (const session of await sessionsFor(owner)) {
        for (const requestIndex of requestIndicesByFirstSeen(session)) {
          const row = session.requests[requestIndex]
          if (!inRange(row.firstSeen, from, to) || (filters && !matchesRow(row, filters))) continue
          if (total >= offset && requests.length < limit)
            requests.push({ sessionId: session.sessionId, requestIndex, ...row })
          total++
        }
      }
      const next = offset + requests.length
      return ctx.result({ total, offset, nextOffset: next < total ? next : null, requests })
    }
  )
  register(
    'get_capture_request_detail',
    '按列表或搜索返回的 requestIndex 查看单条连接记录。',
    {
      sessionId,
      requestIndex: z
        .number()
        .int()
        .min(0)
        .max(rowLimit - 1)
    },
    async ({ sessionId, requestIndex }) => {
      const request = (await find(sessionId))?.requests[requestIndex]
      return request
        ? ctx.result({
            sessionId,
            requestIndex,
            request,
            durationMs: request.lastSeen - request.firstSeen,
            totalBytes: request.upload + request.download
          })
        : ctx.fail('找不到当前客户端的采集记录。')
    }
  )
  register(
    'get_capture_timeline',
    '每 5 秒汇总新增连接与流量增量，跨过筛选门槛时计入累计值。旧记录按首次观测归集整条流量。',
    { sessionId },
    async ({ sessionId }) => {
      const session = await find(sessionId)
      if (!session) return ctx.fail(missing)
      if (session.timeline)
        return ctx.result({
          sessionId,
          bucketMs,
          mode: 'sampled',
          timeline: session.timeline,
          truncated: session.truncated
        })
      const buckets = new Map<
        number,
        { start: number; connections: number; upload: number; download: number }
      >()
      for (const row of session.requests) {
        const start =
          session.startedAt + Math.floor((row.firstSeen - session.startedAt) / bucketMs) * bucketMs
        const bucket = buckets.get(start) ?? { start, connections: 0, upload: 0, download: 0 }
        bucket.connections++
        bucket.upload += row.upload
        bucket.download += row.download
        buckets.set(start, bucket)
      }
      return ctx.result({
        sessionId,
        bucketMs,
        mode: 'firstSeen',
        timeline: [...buckets.values()],
        truncated: session.truncated
      })
    }
  )
  register(
    'merge_capture_reports',
    '按会话累加连接与流量，返回合并分布。跨会话重复连接分别计数。',
    {
      sessionIds: z.array(sessionId).min(2).max(21),
      limit: z.number().int().min(1).max(20).default(10)
    },
    async ({ sessionIds, limit }) => {
      const ids = new Set(sessionIds)
      if (ids.size !== sessionIds.length) return ctx.fail('会话 ID 不能重复。')
      const sessions = (await sessionsFor(owner)).filter((item) => ids.has(item.sessionId))
      if (sessions.length !== ids.size) return ctx.fail(missing)
      const rows = sessions.flatMap((item) => item.requests)
      return ctx.result({
        sessionIds,
        connections: rows.length,
        upload: rows.reduce((sum, row) => sum + row.upload, 0),
        download: rows.reduce((sum, row) => sum + row.download, 0),
        truncated: sessions.some((item) => item.truncated),
        hosts: rank(rows, 'host', limit),
        processes: rank(rows, 'process', limit),
        proxies: rank(rows, 'proxy', limit),
        rules: rank(rows, 'rule', limit),
        networks: rank(rows, 'network', 3)
      })
    }
  )
  register(
    'delete_capture_session',
    '删除当前客户端指定的已结束会话。',
    { sessionId },
    async ({ sessionId }) => {
      let deleted = false
      await updateArchive(owner, authorized, (archive) => {
        const sessions = archive.sessions.filter((item) => item.sessionId !== sessionId)
        deleted = sessions.length < archive.sessions.length
        return deleted ? { sessions } : {}
      })
      return deleted
        ? ctx.result({ sessionId, deleted })
        : ctx.fail('找不到当前客户端已结束的采集会话。')
    },
    true
  )
  register(
    'clear_capture_history',
    '按会话结束时间和连接条件删除整个历史会话。任一连接匹配即删除。清空全部须指定 all=true。',
    { ...range, all: z.boolean().default(false) },
    async ({ from, to, filters, all }) => {
      const scoped = from != null || to != null || filters != null
      if (filters && !Object.keys(filters).length) return ctx.fail('清理条件不能为空。')
      if (scoped === all || (from ?? 0) >= (to ?? Infinity))
        return ctx.fail('请指定有效清理条件，或单独传入 all=true。')
      let deleted = 0
      await updateArchive(owner, authorized, (archive) => {
        const sessions = archive.sessions.filter(
          (item) =>
            !inRange(item.stoppedAt ?? item.endsAt, from, to) ||
            (filters && !item.requests.some((row) => matchesRow(row, filters)))
        )
        deleted = archive.sessions.length - sessions.length
        return deleted ? { sessions } : {}
      })
      return ctx.result({ deleted })
    },
    true
  )

  register(
    'start_capture_session',
    '采样 Mihomo 连接元数据，每个客户端同时一个会话。每条连接计一次，既有连接按首次采样后的流量增量统计。可临时覆盖默认筛选。',
    {
      durationSeconds: settingsSchema.shape.durationSeconds.optional(),
      preset: presetName.optional(),
      filters: filtersSchema.optional()
    },
    async ({ durationSeconds, filters, preset }) => {
      const session = await startSession(
        owner,
        authorized,
        durationSeconds,
        access.expiresAt,
        filters,
        preset
      )
      if (session === null) return ctx.fail('找不到当前客户端的过滤预设。')
      return session
        ? ctx.result({ ...summary(session), rowLimit: session.maxRequests })
        : ctx.fail('已有进行中的采集或并发采集已达上限。')
    },
    true
  )

  register(
    'stop_capture_session',
    '停止并保存当前客户端的采集会话。',
    { sessionId },
    async ({ sessionId }) => {
      const session = await stopSession(owner, sessionId, authorized)
      return session
        ? ctx.result(summary(session))
        : ctx.fail('找不到当前客户端正在运行的采集会话。')
    },
    true
  )

  register('list_capture_sessions', '列出当前客户端正在采集和最近保存的会话。', {}, async () =>
    ctx.result({ sessions: (await sessionsFor(owner)).map(summary) })
  )
  register('get_capture_filters', '读取当前客户端新会话的默认筛选和预设。', {}, async () => {
    const { filters, presets } = await archiveFor(owner)
    return ctx.result({ filters, presets })
  })
  register(
    'set_capture_filters',
    '传 filters 替换默认筛选，{} 清除。传 presets 替换预设列表。包含词任一命中，排除词优先，domain 支持 *，device 为源 IP，group 为策略组子串。流量和时长从首次观测计算。',
    { filters: filtersSchema.optional(), presets: presetsSchema.optional() },
    async ({ filters, presets }) => {
      if (!filters && !presets) return ctx.fail('请提供筛选条件或预设列表。')
      const archive = await updateArchive(owner, authorized, () => ({
        ...(filters && { filters }),
        ...(presets && { presets })
      }))
      return ctx.result({ filters: archive.filters, presets: archive.presets })
    },
    true
  )

  register(
    'list_capture_session_requests',
    '按首次观测顺序分页查看连接元数据。时间为 Unix 毫秒，流量为字节。',
    {
      sessionId,
      offset: z.number().int().min(0).max(rowLimit).default(0),
      limit: z.number().int().min(1).max(50).default(20)
    },
    async ({ sessionId, offset, limit }) => {
      const session = await find(sessionId)
      if (!session) return ctx.fail(missing)
      const requests = requestIndicesByFirstSeen(session)
        .slice(offset, offset + limit)
        .map((requestIndex) => ({ ...session.requests[requestIndex], requestIndex }))
      const next = offset + requests.length
      return ctx.result({
        sessionId,
        total: session.requests.length,
        truncated: session.truncated,
        offset,
        nextOffset: next < session.requests.length ? next : null,
        requests
      })
    }
  )

  register(
    'get_capture_session_summary',
    '查看会话状态、采样次数、连接数和上下行字节数。',
    { sessionId },
    async ({ sessionId }) => {
      const session = await find(sessionId)
      return session ? ctx.result(summary(session)) : ctx.fail(missing)
    }
  )
  register(
    'compare_capture_sessions',
    '对比两次采集的连接数、时长、流量和主机变化。差值为当前减基准，主机各列前 50 个。',
    { baselineSessionId: sessionId, sessionId },
    async ({ baselineSessionId, sessionId }) => {
      const sessions = await sessionsFor(owner)
      const before = sessions.find((item) => item.sessionId === baselineSessionId)
      const after = sessions.find((item) => item.sessionId === sessionId)
      return before && after ? ctx.result(compare(before, after)) : ctx.fail(missing)
    }
  )
  register(
    'analyze_capture_session',
    '按总流量分析主机、进程、末端代理、规则和协议分布。',
    { sessionId, limit: z.number().int().min(1).max(20).default(10) },
    async ({ sessionId, limit }) => {
      const session = await find(sessionId)
      if (!session) return ctx.fail(missing)
      const rows = session.requests
      return ctx.result({
        summary: summary(session),
        hosts: rank(rows, 'host', limit),
        processes: rank(rows, 'process', limit),
        proxies: rank(rows, 'proxy', limit),
        rules: rank(rows, 'rule', limit),
        networks: rank(rows, 'network', 3)
      })
    }
  )
  register(
    'export_capture_session',
    '内联返回脱敏 JSON 或 CSV 字符串。名称替换为会话内代号，时间为相对毫秒。',
    { sessionId, format: z.enum(['json', 'csv']).default('json') },
    async ({ sessionId, format }) => {
      const session = await find(sessionId)
      return session ? ctx.result(exportData(session, format)) : ctx.fail(missing)
    }
  )
}
