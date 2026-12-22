import dayjs from 'dayjs'
import { channel } from 'node:diagnostics_channel'
import { readFileSync } from 'fs'
import { mkdir, rename, writeFile } from 'fs/promises'
import path from 'path'
import { dataDir } from '../utils/dirs'
import { clearTrafficHistory, flushTrafficHistory } from './mcpTrafficStore'

const STORE_VERSION = 1
const RETENTION_DAYS = 400
const TREND_BUCKET_MS = 5 * 60_000
const TREND_RETENTION_MS = 7 * 24 * 60 * 60_000
const WRITE_DELAY = 1500
const trafficChanges = channel('perzike:traffic:changes')
const RECORD_SEPARATOR = '\u001f'

interface StoredTrafficRecord {
  host: string
  strategy: string
  interfaceName: string
  upload: number
  download: number
  requests: number
}

interface StoredTrafficDay {
  records: Record<string, StoredTrafficRecord>
}

export interface TrafficChange {
  connection: ControllerConnectionDetail
  date: string
  now: number
  host: string
  strategy: string
  interfaceName: string
  uploadDelta: number
  downloadDelta: number
  previousTime?: number
  isNewRequest: boolean
}

interface StoredTrafficStore {
  version: number
  days: Record<string, StoredTrafficDay>
  trend?: {
    since: number
    buckets: Record<
      number,
      ConnectionCounter & { direct?: ConnectionCounter; legacy?: ConnectionCounter }
    >
  }
}

interface ConnectionCounter {
  upload: number
  download: number
}

interface TrafficRow extends StoredTrafficRecord {
  date: string
}

let store: StoredTrafficStore | null = null
let writeTimer: NodeJS.Timeout | null = null
let writeQueue: Promise<void> = Promise.resolve()
const connectionCounters = new Map<string, ConnectionCounter & { time: number }>()

function getStorePath(): string {
  return path.join(dataDir(), 'traffic-stats.json')
}

function createStore(): StoredTrafficStore {
  return { version: STORE_VERSION, days: {} }
}

function loadStore(): StoredTrafficStore {
  if (store) return store

  try {
    const parsed = JSON.parse(readFileSync(getStorePath(), 'utf8')) as Partial<StoredTrafficStore>
    if (parsed.version === STORE_VERSION && parsed.days && typeof parsed.days === 'object') {
      store = {
        version: STORE_VERSION,
        days: parsed.days as Record<string, StoredTrafficDay>,
        trend:
          parsed.trend && Number.isFinite(parsed.trend.since) && parsed.trend.buckets
            ? parsed.trend
            : undefined
      }
    } else {
      store = createStore()
    }
  } catch {
    store = createStore()
  }

  return store
}

function getString(values: unknown[], fallback: string): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return fallback
}

function getNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function getConnectionDimensions(connection: ControllerConnectionDetail): {
  host: string
  strategy: string
  interfaceName: string
} {
  const metadata = connection.metadata || {}
  return {
    host: getString([metadata.sniffHost, metadata.host, metadata.destinationIP], '未知主机'),
    strategy: getString([connection.chains?.[0]], '直连网络'),
    interfaceName: getString(
      [metadata.inboundName, metadata.inboundIP, metadata.sourceIP, metadata.network],
      '未知接口'
    )
  }
}

function getRecordId(host: string, strategy: string, interfaceName: string): string {
  return [host, strategy, interfaceName].join(RECORD_SEPARATOR)
}

function getTodayKey(): string {
  return dayjs().format('YYYY-MM-DD')
}

function getDay(storeValue: StoredTrafficStore, date: string): StoredTrafficDay {
  if (!storeValue.days[date]) {
    storeValue.days[date] = { records: {} }
  }
  return storeValue.days[date]
}

function pruneStore(storeValue: StoredTrafficStore): boolean {
  const cutoff = dayjs().subtract(RETENTION_DAYS, 'day').format('YYYY-MM-DD')
  let changed = false

  for (const date of Object.keys(storeValue.days)) {
    if (date < cutoff) {
      delete storeValue.days[date]
      changed = true
    }
  }

  return changed
}

function schedulePersist(): void {
  if (writeTimer) return

  writeTimer = setTimeout(() => {
    writeTimer = null
    void persistTrafficStats().catch(() => {
      console.error('流量统计保存失败，将重试')
      schedulePersist()
    })
  }, WRITE_DELAY)
}

export async function flushTrafficStats(): Promise<void> {
  const results = await Promise.allSettled([
    persistTrafficStats().catch(() => persistTrafficStats()),
    flushTrafficHistory()
  ])
  for (const result of results) if (result.status === 'rejected') throw result.reason
}

async function persistTrafficStats(): Promise<void> {
  if (writeTimer) {
    clearTimeout(writeTimer)
    writeTimer = null
  }

  if (!store) return

  const snapshot = JSON.stringify(store)
  const targetPath = getStorePath()
  const tempPath = `${targetPath}.tmp`
  const operation = writeQueue.then(async () => {
    await mkdir(path.dirname(targetPath), { recursive: true })
    await writeFile(tempPath, snapshot, 'utf8')
    await rename(tempPath, targetPath)
  })
  writeQueue = operation.catch(() => {})
  await operation
}

export function recordTrafficConnections(info: ControllerConnections): void {
  if (!Array.isArray(info?.connections)) return

  const storeValue = loadStore()
  const date = getTodayKey()
  const day = getDay(storeValue, date)
  const activeIds = new Set<string>()
  let changed = false
  let uploadBytes = 0
  let downloadBytes = 0
  const now = Date.now()
  const direct = { upload: 0, download: 0 }

  for (const connection of info.connections) {
    if (!connection?.id) continue

    const id = connection.id
    activeIds.add(id)
    const upload = getNumber(connection.upload)
    const download = getNumber(connection.download)
    const previous = connectionCounters.get(id)
    const reset =
      previous !== undefined && (upload < previous.upload || download < previous.download)
    const uploadDelta = previous && !reset ? upload - previous.upload : upload
    const downloadDelta = previous && !reset ? download - previous.download : download
    const isNewRequest = previous === undefined || reset

    connectionCounters.set(id, { upload, download, time: now })

    if (!isNewRequest && uploadDelta <= 0 && downloadDelta <= 0) continue

    const { host, strategy, interfaceName } = getConnectionDimensions(connection)
    if (/^(DIRECT|直连网络)$/i.test(strategy)) {
      direct.upload += uploadDelta
      direct.download += downloadDelta
    }
    if (trafficChanges.hasSubscribers) {
      trafficChanges.publish({
        connection,
        date,
        now,
        host,
        strategy,
        interfaceName,
        uploadDelta,
        downloadDelta,
        previousTime: previous?.time,
        isNewRequest
      })
    }
    const recordId = getRecordId(host, strategy, interfaceName)
    const record =
      day.records[recordId] ||
      (day.records[recordId] = {
        host,
        strategy,
        interfaceName,
        upload: 0,
        download: 0,
        requests: 0
      })

    record.upload += Math.max(uploadDelta, 0)
    record.download += Math.max(downloadDelta, 0)
    uploadBytes += Math.max(uploadDelta, 0)
    downloadBytes += Math.max(downloadDelta, 0)
    if (isNewRequest) record.requests += 1
    changed = true
  }

  for (const id of connectionCounters.keys()) {
    if (!activeIds.has(id)) connectionCounters.delete(id)
  }

  if (pruneStore(storeValue)) changed = true
  const trend = (storeValue.trend ??= { since: now, buckets: {} })
  const key = Math.floor(now / TREND_BUCKET_MS) * TREND_BUCKET_MS
  const bucket = trend.buckets[key]
  if (!bucket) {
    trend.buckets[key] = { upload: uploadBytes, download: downloadBytes, direct }
    for (const start of Object.keys(trend.buckets)) {
      if (Number(start) < key - TREND_RETENTION_MS) delete trend.buckets[Number(start)]
    }
    changed = true
  } else if (uploadBytes || downloadBytes) {
    if (!bucket.direct) {
      bucket.legacy = { upload: bucket.upload, download: bucket.download }
      bucket.direct = { upload: 0, download: 0 }
    }
    bucket.upload += uploadBytes
    bucket.download += downloadBytes
    bucket.direct.upload += direct.upload
    bucket.direct.download += direct.download
    changed = true
  }
  if (changed) schedulePersist()
}

export function getTrafficTrend(period: 'hour' | 'day' | 'week') {
  const trend = loadStore().trend
  const bucketMs =
    period === 'hour' ? TREND_BUCKET_MS : period === 'day' ? 60 * 60_000 : 24 * 60 * 60_000
  const count = period === 'hour' ? 12 : period === 'day' ? 24 : 7
  const now = Date.now()
  const end = (Math.floor(now / bucketMs) + 1) * bucketMs
  const start = end - count * bucketMs
  const points = Array.from({ length: count }, (_, index) => ({
    start: new Date(start + index * bucketMs).toISOString(),
    uploadBytes: 0,
    downloadBytes: 0,
    observedSamples: 0
  }))
  for (let sample = start; sample < now; sample += TREND_BUCKET_MS) {
    const bucket = trend?.buckets[sample]
    if (!bucket) continue
    const point = points[Math.floor((sample - start) / bucketMs)]
    point.uploadBytes += getNumber(bucket.upload)
    point.downloadBytes += getNumber(bucket.download)
    point.observedSamples++
  }
  return {
    period,
    bucketMs,
    sampleMs: TREND_BUCKET_MS,
    collectedSince: trend ? new Date(trend.since).toISOString() : null,
    asOf: new Date(now).toISOString(),
    points
  }
}

export function getHourlyTraffic(hours: number) {
  const trend = loadStore().trend
  const now = Date.now()
  const local = new Date(now)
  const hour = 3600000
  // Subtract elapsed minutes to preserve repeated local hours at a DST transition.
  const current = now - local.getMinutes() * 60000 - (now % 60000)
  const points = Array.from({ length: hours }, (_, index) => {
    const start = current - (hours - 1 - index) * hour
    const direct = { upload: 0, download: 0 }
    const proxy = { upload: 0, download: 0 }
    const unclassified = { upload: 0, download: 0 }
    let observedSamples = 0
    let classifiedSamples = 0
    for (let time = start; time < start + hour && time <= now; time += TREND_BUCKET_MS) {
      const bucket = trend?.buckets[time]
      if (!bucket) continue
      observedSamples++
      if (!bucket.direct) {
        unclassified.upload += getNumber(bucket.upload)
        unclassified.download += getNumber(bucket.download)
        continue
      }
      classifiedSamples++
      for (const direction of ['upload', 'download'] as const) {
        const legacy = getNumber(bucket.legacy?.[direction])
        unclassified[direction] += legacy
        const total = Math.max(0, getNumber(bucket[direction]) - legacy)
        const bytes = Math.min(total, getNumber(bucket.direct[direction]))
        direct[direction] += bytes
        proxy[direction] += total - bytes
      }
    }
    return {
      start: dayjs(start).format(),
      observedSamples,
      classifiedSamples,
      direct: classifiedSamples ? direct : null,
      proxy: classifiedSamples ? proxy : null,
      unclassified
    }
  })
  return { hours, sampleMs: TREND_BUCKET_MS, points }
}

function getPeriodDates(period: TrafficStatsPeriod): string[] {
  const now = dayjs()
  let cursor = now.startOf('day')
  let end = now.startOf('day')

  if (period === 'month') {
    cursor = now.startOf('month').startOf('day')
    end = now.startOf('day')
  } else if (period === 'lastMonth') {
    const previousMonth = now.subtract(1, 'month')
    cursor = previousMonth.startOf('month').startOf('day')
    end = previousMonth.endOf('month').startOf('day')
  }

  const dates: string[] = []
  while (cursor.isBefore(end) || cursor.isSame(end, 'day')) {
    dates.push(cursor.format('YYYY-MM-DD'))
    cursor = cursor.add(1, 'day')
  }
  return dates
}

function getRows(period: TrafficStatsPeriod): { rows: TrafficRow[]; dates: string[] } {
  const storeValue = loadStore()
  const dates = getPeriodDates(period)
  const rows: TrafficRow[] = []

  for (const date of dates) {
    const day = storeValue.days[date]
    if (!day?.records) continue
    for (const record of Object.values(day.records)) {
      rows.push({ ...record, date })
    }
  }

  return { rows, dates }
}

function groupByValue(row: TrafficRow, groupBy: TrafficStatsGroupBy): string {
  if (groupBy === 'host') return row.host
  if (groupBy === 'strategy') return row.strategy
  return row.interfaceName
}

function summarize(
  rows: TrafficRow[]
): Pick<TrafficStatsResult, 'upload' | 'download' | 'total' | 'requests'> {
  const upload = rows.reduce((sum, row) => sum + row.upload, 0)
  const download = rows.reduce((sum, row) => sum + row.download, 0)
  const requests = rows.reduce((sum, row) => sum + row.requests, 0)
  return { upload, download, total: upload + download, requests }
}

function buildGroups(rows: TrafficRow[], groupBy: TrafficStatsGroupBy): TrafficStatsGroup[] {
  const groups = new Map<string, TrafficStatsGroup>()

  for (const row of rows) {
    const key = groupByValue(row, groupBy)
    const group = groups.get(key) || { key, upload: 0, download: 0, total: 0, requests: 0 }
    group.upload += row.upload
    group.download += row.download
    group.total += row.upload + row.download
    group.requests += row.requests
    groups.set(key, group)
  }

  return [...groups.values()].sort((left, right) => {
    if (right.total !== left.total) return right.total - left.total
    return left.key.localeCompare(right.key)
  })
}

function buildDaily(rows: TrafficRow[], dates: string[]): TrafficStatsDay[] {
  const totals = new Map<string, TrafficStatsDay>()
  for (const date of dates) totals.set(date, { date, upload: 0, download: 0, total: 0 })

  for (const row of rows) {
    const day = totals.get(row.date)
    if (!day) continue
    day.upload += row.upload
    day.download += row.download
    day.total += row.upload + row.download
  }

  return [...totals.values()]
}

function emptySummary(
  period: TrafficStatsPeriod,
  groupBy: TrafficStatsGroupBy,
  rows: TrafficRow[],
  dates: string[]
): TrafficStatsResult {
  return {
    period,
    groupBy,
    ...summarize(rows),
    daily: buildDaily(rows, dates),
    groups: buildGroups(rows, groupBy),
    updatedAt: new Date().toISOString()
  }
}

export function getTrafficStats(
  period: TrafficStatsPeriod = 'today',
  groupBy: TrafficStatsGroupBy = 'host'
): TrafficStatsResult {
  const { rows, dates } = getRows(period)
  return emptySummary(period, groupBy, rows, dates)
}

export function getTrafficStatsDetail(
  period: TrafficStatsPeriod,
  groupBy: TrafficStatsGroupBy,
  key: string
): TrafficStatsDetailResult {
  const { rows, dates } = getRows(period)
  const selectedRows = rows.filter((row) => groupByValue(row, groupBy) === key)
  const summary = emptySummary(period, groupBy, selectedRows, dates)

  return {
    ...summary,
    key,
    breakdowns: {
      host: buildGroups(selectedRows, 'host'),
      strategy: buildGroups(selectedRows, 'strategy'),
      interface: buildGroups(selectedRows, 'interface')
    }
  }
}

export async function clearTrafficStats(): Promise<void> {
  if (trafficChanges.hasSubscribers) trafficChanges.publish(null)
  store = createStore()
  // Keep live counters as baselines for the next snapshot.
  await Promise.all([persistTrafficStats(), clearTrafficHistory()])
}
