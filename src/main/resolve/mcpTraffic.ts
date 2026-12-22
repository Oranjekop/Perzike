import { channel } from 'node:diagnostics_channel'
import { isIP } from 'node:net'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'
import dayjs from 'dayjs'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getCoreMetrics, mihomoProxyProviders } from '../core/mihomoApi'
import { runtimeProxies } from './mcpProxySnapshot'
import { directCorePid } from '../core/manager'
import { getCoreStatus } from '../service/api'
import { getCachedMihomoLogs } from '../utils/log'
import { getHourlyTraffic, type TrafficChange } from './trafficStats'
import { getProfileConfig } from '../config/profile'
import { collectSample, setStoreEnabled, isCollectingHistory } from './mcpTrafficStore'
import { registerTrafficHistory } from './mcpTrafficHistory'

export { configureTrafficHistory } from './mcpTrafficStore'
export { exportTrafficReport } from './mcpTrafficHistory'

const changes = channel('perzike:traffic:changes')
const samples = channel('perzike:mihomo:speed')
const snapshots = channel('perzike:mihomo:connections')
const dimensions = ['process', 'device', 'host', 'strategy', 'interface'] as const
type Dimension = (typeof dimensions)[number]
type Counters = { upload: number; download: number; connections: number; lastUsed: number }
type Row = Record<Dimension, string> & Counters & { firstSeen: number; policyGroup: string }
type Speed = { time: number; up: number; down: number }
const rows = new Map<string, Row>()
const speeds: Speed[] = []
const rowLimit = 10000
let day = ''
let since = 0
let truncated = false
let profile: ProfileConfig | undefined
let sampleTime = 0
let hour = 0
let subscription = ''
let providers = new Map<string, string>()
let providerProfile = ''
let refreshAt = 0
let providerRequest = 0

function refreshProviders(now: number) {
  if (providerProfile !== subscription) {
    providerProfile = subscription
    providers.clear()
    refreshAt = 0
  }
  if (now < refreshAt) return
  refreshAt = now + 60000
  const request = ++providerRequest
  void mihomoProxyProviders()
    .then(({ providers: entries }) => {
      if (providerRequest !== request) return
      const names = new Map<string, string>()
      for (const [key, entry] of Object.entries(entries)) {
        if (entry.vehicleType === 'Compatible') continue
        const provider = safeLabel(key) || 'unknown'
        for (const { name } of entry.proxies ?? []) {
          if (name)
            names.set(name, names.has(name) && names.get(name) !== provider ? 'unknown' : provider)
        }
      }
      providers = names
    })
    .catch(() => {
      if (request === providerRequest) providers.clear()
    })
}
let connectionCount: { time: number; count: number } | undefined
let performanceSample: { time: number; pending: ReturnType<typeof readPerformance> } | undefined

function reset(date: string, now: number): void {
  rows.clear()
  day = date
  since = now
  truncated = false
}

function safeLabel(value: string): string {
  return typeof value === 'string' &&
    !/[\p{C}@/\\?=#]|(?:token|secret|password|bearer)\b/iu.test(value)
    ? value.slice(0, 253)
    : ''
}

export { safeLabel as safeTrafficLabel }

export function deviceTraffic() {
  const date = dayjs().format('YYYY-MM-DD')
  const current = date === day
  return {
    date,
    since: current && since ? since : null,
    truncated: current && truncated,
    rows: current ? [...rows.values()].filter((row) => row.device) : []
  }
}

function recordChange(message: unknown): void {
  if (!message) {
    reset('', 0)
    return
  }
  const {
    connection,
    date,
    now,
    host,
    strategy,
    interfaceName,
    uploadDelta,
    downloadDelta,
    isNewRequest
  } = message as TrafficChange
  if (date !== day) reset(date, now)
  const metadata = connection.metadata
  const process = safeLabel(metadata?.process?.split(/[\\/]/).pop() ?? '')
  const address = metadata?.sourceIP
  const device = address && !address.includes('%') && isIP(address) ? address : ''
  const chain = connection.chains
  const fields = {
    policyGroup: chain?.length > 1 ? safeLabel(chain.at(-1) ?? '') : '',
    process,
    device,
    host: safeLabel(host),
    strategy: safeLabel(strategy),
    interface: safeLabel(interfaceName)
  }
  if (isCollectingHistory()) {
    if (sampleTime !== now) {
      sampleTime = now
      hour = dayjs(now).startOf('hour').valueOf()
      subscription = safeLabel(profile?.current ?? '')
      refreshProviders(now)
      // The config object is normally mutated in place, but a reload can replace it.
      void getProfileConfig()
        .then((config) => {
          if (sampleTime === now) profile = config
        })
        .catch(() => {
          if (sampleTime === now) profile = undefined
        })
    }
    const ip = metadata?.destinationIP
    const network = metadata?.network
    const rawNode = chain?.[0] ?? ''
    const node = safeLabel(rawNode)
    const route = !node ? 'unknown' : /^(DIRECT|直连网络)$/i.test(node) ? 'direct' : 'proxy'
    collectSample(
      {
        hour,
        process,
        device,
        host: fields.host,
        interface: fields.interface,
        ip: ip && !ip.includes('%') && isIP(ip) ? ip : '',
        node,
        policyGroup: fields.policyGroup,
        provider: route === 'direct' ? 'DIRECT' : (providers.get(rawNode) ?? 'unknown'),
        subscription,
        network: network === 'tcp' || network === 'udp' ? network : '',
        route,
        upload: uploadDelta,
        download: downloadDelta,
        connections: Number(isNewRequest),
        firstSeen: now,
        lastUsed: now
      },
      isNewRequest ? Date.parse(connection.start) : (message as TrafficChange).previousTime,
      connection
    )
  }
  const key = Object.values(fields).join('\u001f')
  let row = rows.get(key)
  if (!row) {
    if (rows.size >= rowLimit) {
      truncated = true
      return
    }
    row = { ...fields, upload: 0, download: 0, connections: 0, firstSeen: now, lastUsed: now }
    rows.set(key, row)
  }
  row.upload += uploadDelta
  row.download += downloadDelta
  if (isNewRequest) row.connections++
  row.lastUsed = now
}

function recordSpeed(message: unknown): void {
  const sample = message as Speed
  if (![sample.time, sample.up, sample.down].every((value) => Number.isFinite(value) && value >= 0))
    return
  const last = speeds.at(-1)
  if (last && Math.floor(last.time / 1000) === Math.floor(sample.time / 1000)) speeds.pop()
  speeds.push(sample)
  if (speeds.length > 300) speeds.shift()
}

function countConnections(message: unknown): void {
  const connections = (message as ControllerConnections)?.connections
  connectionCount = { time: Date.now(), count: connections?.length ?? 0 }
}

export function setTrafficEnabled(enabled: boolean): void {
  setStoreEnabled(enabled)
  if (enabled) {
    void getProfileConfig()
      .then((config) => {
        profile = config
        if (isCollectingHistory()) {
          subscription = safeLabel(config.current ?? '')
          refreshProviders(Date.now())
        }
      })
      .catch(() => {})
    changes.subscribe(recordChange)
    samples.subscribe(recordSpeed)
    snapshots.subscribe(countConnections)
  } else {
    changes.unsubscribe(recordChange)
    samples.unsubscribe(recordSpeed)
    snapshots.unsubscribe(countConnections)
    reset('', 0)
    profile = undefined
    providerRequest++
    providers.clear()
    refreshAt = 0
    sampleTime = 0
    speeds.length = 0
    connectionCount = undefined
    performanceSample = undefined
  }
}

const value = z.string().trim().min(1).max(253).optional()
const page = {
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).max(rowLimit).default(0)
}
const filters = {
  ...page,
  host: value,
  process: value,
  strategy: value,
  device: value,
  interface: value
}
function aggregate(
  query: z.infer<z.ZodObject<typeof filters>>,
  first: Dimension,
  second?: Dimension
) {
  const today = dayjs().format('YYYY-MM-DD')
  if (day !== today) reset(today, Date.now())
  const groups = new Map<string, Counters & { key: string; secondaryKey?: string; total: number }>()
  const conditions = dimensions
    .filter((key) => query[key])
    .map((key) => ({ key, text: query[key]!.toLowerCase() }))
  let totalBytes = 0
  for (const row of rows.values()) {
    if (conditions.some(({ key, text }) => !row[key].toLowerCase().includes(text))) continue
    const key = row[first]
    const secondaryKey = second && row[second]
    const id = key + '\u001f' + (secondaryKey ?? '')
    const group = groups.get(id) ?? {
      key,
      secondaryKey,
      upload: 0,
      download: 0,
      total: 0,
      connections: 0,
      lastUsed: 0
    }
    group.upload += row.upload
    group.download += row.download
    group.total += row.upload + row.download
    group.connections += row.connections
    group.lastUsed = Math.max(group.lastUsed, row.lastUsed)
    groups.set(id, group)
    totalBytes += row.upload + row.download
  }
  const ranked = [...groups.values()].sort((a, b) => b.total - a.total)
  return {
    date: today,
    since,
    truncated,
    groupBy: first,
    thenBy: second,
    totalBytes,
    total: ranked.length,
    groups: ranked
      .slice(query.offset, query.offset + query.limit)
      .map((group) => ({ ...group, share: totalBytes ? group.total / totalBytes : null }))
  }
}

const execute = promisify(execFile)
async function coreProcessMetrics(pid: unknown) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
  const options = { timeout: 3000, windowsHide: true, maxBuffer: 4096 }
  const { stdout } =
    process.platform === 'win32'
      ? await execute(
          join(
            process.env.SystemRoot ?? 'C:\\Windows',
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe'
          ),
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$ErrorActionPreference = 'Stop'
            $core = [Diagnostics.Process]::GetProcessById(${pid})
            $start = $core.TotalProcessorTime
            $timer = [Diagnostics.Stopwatch]::StartNew()
            Start-Sleep -Milliseconds 250
            $core.Refresh()
            $usage = ($core.TotalProcessorTime - $start).TotalMilliseconds * 100 / $timer.Elapsed.TotalMilliseconds
            $usage.ToString([Globalization.CultureInfo]::InvariantCulture)
            $core.WorkingSet64`
          ],
          options
        )
      : await execute('/bin/ps', ['-p', String(pid), '-o', '%cpu=', '-o', 'rss='], {
          ...options,
          env: { LC_ALL: 'C' }
        })
  const [cpu, rss] = stdout.trim().split(/\s+/).map(Number)
  return {
    cpuPercent: Number.isFinite(cpu) && cpu >= 0 ? cpu : null,
    residentBytes:
      Number.isFinite(rss) && rss > 0 ? rss * (process.platform === 'win32' ? 1 : 1024) : null
  }
}

export async function readPerformance(onMetrics?: (metrics: Electron.ProcessMetric[]) => void) {
  const directPid = directCorePid()
  const status = directPid ? null : await getCoreStatus().catch(() => null)
  const sample = await coreProcessMetrics(directPid ?? status?.pid).catch(() => null)
  const metrics = app.getAppMetrics()
  onMetrics?.(metrics)
  const { traffic, memoryBytes } = getCoreMetrics()
  return {
    timestamp: Date.now(),
    app: {
      cpuPercent: metrics.reduce((sum, item) => sum + item.cpu.percentCPUUsage, 0),
      workingSetBytes: metrics.reduce((sum, item) => sum + item.memory.workingSetSize * 1024, 0),
      processes: metrics.length
    },
    core: {
      cpuPercent: sample?.cpuPercent ?? null,
      memoryBytes,
      residentBytes:
        typeof status?.memory === 'number' ? status.memory : (sample?.residentBytes ?? null),
      traffic
    }
  }
}

export function registerTraffic(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean,
  historySize: () => number,
  clientId: string,
  allowHistory: boolean
): void {
  if (allowHistory) registerTrafficHistory(mcp, result, isAuthorized, clientId)
  const annotations = { readOnlyHint: true, openWorldHint: false }
  const fail = (text = '授权已变更或内核不可用。') => ({
    isError: true,
    content: [{ type: 'text' as const, text }]
  })
  const scope =
    '仅当天授权期间的采样增量，首次采样含现有连接累计值。按字段包含匹配，空键为未知，truncated 表示超过一万种组合。'
  for (const [name, dimension, description] of [
    ['get_process_traffic', 'process', '按进程名查看字节数、连接数和占比。'],
    ['get_device_traffic', 'device', '按来源 IP 统计设备流量，本机或 NAT 来源可能合并。'],
    [
      'get_policy_usage',
      'strategy',
      '按实际出站节点统计流量，lastUsed 为最后新增连接或流量的毫秒时间。'
    ]
  ] as const) {
    mcp.registerTool(
      name,
      { description: description + scope, inputSchema: filters, annotations },
      async (query) => (isAuthorized() ? result(aggregate(query, dimension)) : fail())
    )
  }
  mcp.registerTool(
    'get_traffic_breakdown',
    {
      description:
        '按任意两个不同维度交叉统计，key 和 secondaryKey 对应 groupBy 和 thenBy。' + scope,
      inputSchema: { ...filters, groupBy: z.enum(dimensions), thenBy: z.enum(dimensions) },
      annotations
    },
    async (query) => {
      if (!isAuthorized()) return fail()
      if (query.groupBy === query.thenBy) return fail('请选择两个不同的统计维度。')
      return result(aggregate(query, query.groupBy, query.thenBy))
    }
  )
  mcp.registerTool(
    'get_hourly_traffic',
    {
      description:
        '最近 1 至 168 个本地自然小时的直连和代理字节数，含当前小时。旧数据归入 unclassified，缺测为 null。',
      inputSchema: { hours: z.number().int().min(1).max(168).default(24) },
      annotations
    },
    async ({ hours }) => (isAuthorized() ? result(getHourlyTraffic(hours)) : fail())
  )
  mcp.registerTool(
    'get_speed_history',
    {
      description: '最近 1 至 300 秒的实际速度样本，time 为毫秒，up、down 为字节/秒，缺测不补零。',
      inputSchema: { seconds: z.number().int().min(1).max(300).default(60) },
      annotations
    },
    async ({ seconds }) => {
      if (!isAuthorized()) return fail()
      const cutoff = Date.now() - seconds * 1000
      return result({ seconds, samples: speeds.filter((item) => item.time > cutoff) })
    }
  )
  mcp.registerTool(
    'get_performance',
    {
      description:
        '读取 Electron 进程合计和直启或服务内核的 CPU、内存、活动连接数及缓存条目数。性能样本复用 5 秒，缺测为 null，内核 CPU 使用系统进程统计口径。',
      inputSchema: {},
      annotations
    },
    async () => {
      if (!isAuthorized()) return fail()
      const now = Date.now()
      if (!performanceSample || now - performanceSample.time >= 5000) {
        performanceSample = { time: now, pending: readPerformance() }
      }
      const sample = performanceSample
      const metrics = await sample.pending.catch(() => null)
      if (!isAuthorized() || !metrics || sample !== performanceSample) return fail()
      return result({
        ...metrics,
        activeConnections:
          connectionCount && Date.now() - connectionCount.time < 10000
            ? connectionCount.count
            : null,
        cache: {
          connections: historySize(),
          trafficRows: rows.size,
          speedSamples: speeds.length,
          logs: getCachedMihomoLogs().length
        }
      })
    }
  )
  mcp.registerTool(
    'get_proxy_runtime_status',
    {
      description:
        '分页查看代理节点或组的协议、当前选择、存活状态和 UDP、TFO、XUDP、MPTCP 等能力，name 为精确名称。',
      inputSchema: { ...page, name: z.string().min(1).max(512).optional() },
      annotations
    },
    async ({ offset, limit, name }) => {
      if (!isAuthorized()) return fail()
      const snapshot = await runtimeProxies().catch(() => null)
      if (!snapshot || !isAuthorized()) return fail()
      const nodes = Object.values(snapshot.proxies).filter((node) => !name || name === node.name)
      return result({
        total: nodes.length,
        nodes: nodes.slice(offset, offset + limit).map((node) => ({
          name: safeLabel(node.name),
          type: node.type,
          selected: 'now' in node ? safeLabel(node.now) : null,
          alive: node.type === 'Compatible' && !node.history?.length ? null : (node.alive ?? null),
          delayMs: node.history?.at(-1)?.delay || null,
          lastTestAt: safeLabel(node.history?.at(-1)?.time ?? '') || null,
          sampleCount: node.history?.length ?? 0,
          failedSamples: node.history?.filter((sample) => sample.delay === 0).length ?? 0,
          interface: safeLabel(node.interface) || null,
          dialerProxy: 'dialer-proxy' in node ? safeLabel(node['dialer-proxy']) || null : null,
          udp: node.udp ?? null,
          tfo: node.tfo ?? null,
          xudp: node.xudp ?? null,
          mptcp: node.mptcp ?? null,
          smux: node.smux ?? null,
          uot: node.uot ?? null
        }))
      })
    }
  )
}
