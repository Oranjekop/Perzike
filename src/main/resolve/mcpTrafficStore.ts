import { randomUUID } from 'node:crypto'
import { clearResultPages } from './mcpDiscovery'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import createWorker from './mcpTrafficWorker?nodeWorker'
import { dataDir } from '../utils/dirs'
import type { Sample, HistoryQuery, TrafficJob } from './mcpTrafficHistory'

const path = () => join(dataDir(), 'mcp-traffic', 'history.sqlite')
const pending = new Map<string, Sample>()
let days = 62
let lost = 0
let generation = 0
let active = false
let timer: NodeJS.Timeout | undefined
let worker: ReturnType<typeof createWorker> | undefined
let queue = Promise.resolve()
let queued = 0
let clients = new Set<string>()
let configured = false
let boundary = 0
let flushing = false
let reading = false
let dirty = false
const backlog: TrafficJob[] = []
let clearing = false

export function isCollectingHistory() {
  return active && clients.size > 0
}

export function collectSample(
  sample: Sample,
  started = Date.now(),
  connection?: Pick<ControllerConnectionDetail, 'start' | 'download'>
) {
  if (!isCollectingHistory() || !Number.isFinite(started) || started < boundary) return
  const key = [
    sample.hour,
    sample.process,
    sample.device,
    sample.host,
    sample.ip,
    sample.node,
    sample.policyGroup,
    sample.interface,
    sample.subscription,
    sample.provider,
    sample.route,
    sample.network
  ].join('\u001f')
  const row = pending.get(key)
  if (row) {
    row.upload += sample.upload
    row.download += sample.download
    row.connections += sample.connections
    row.firstSeen = Math.min(row.firstSeen, sample.firstSeen)
    row.lastUsed = Math.max(row.lastUsed, sample.lastUsed)
  } else if (pending.size < 10000) pending.set(key, sample)
  else {
    lost = sample.hour
    return
  }
  const interval = sample.lastUsed - started
  if (sample.download <= 0 || interval <= 0) return
  const target = row ?? sample
  const metrics = (target.site ??= {
    timedBytes: 0,
    transferMs: 0,
    firstMs: 0,
    firstCount: 0,
    mbMs: 0,
    mbCount: 0
  })
  metrics.timedBytes += sample.download
  metrics.transferMs += interval
  // A cumulative counter crossing is evidence even when the connection spans hours.
  if (!connection) return
  const downloaded = connection.download
  const previous = downloaded - sample.download
  const crossedMB = previous >= 0 && previous < 1000000 && downloaded >= 1000000
  if (previous !== 0 && !crossedMB) return
  const start = Date.parse(connection.start)
  if (!Number.isFinite(start) || start < boundary || start > started) return
  if (previous === 0) {
    metrics.firstMs += sample.lastUsed - start
    metrics.firstCount++
  }
  if (crossedMB) {
    metrics.mbMs += sample.lastUsed - start
    metrics.mbCount++
  }
}

function startWorker() {
  const current = createWorker({ workerData: path() })
  const detach = () => {
    if (worker === current) worker = undefined
  }
  current.once('error', detach)
  current.once('exit', detach)
  current.unref()
  return current
}

function dispatch(job: TrafficJob) {
  const current = (worker ??= startWorker())
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timeout = setTimeout(() => {
      void current.terminate()
      failed()
    }, 15000)
    function cleanup() {
      clearTimeout(timeout)
      current.off('message', reply)
      current.off('error', failed)
      current.off('exit', failed)
    }
    function failed() {
      cleanup()
      worker = undefined
      reject(new Error('流量存储不可用'))
    }
    function reply(message: {
      id: string
      error?: boolean
      committed?: boolean
      data: Record<string, unknown>
    }) {
      if (message.id !== job.id) return
      cleanup()
      if (message.error && !message.committed) reject(new Error('流量写入失败'))
      else if (message.error) reject(new Error('流量查询失败'))
      else resolve(message.data)
    }
    current.once('error', failed)
    current.once('exit', failed)
    current.on('message', reply)
    try {
      current.postMessage(job)
    } catch {
      failed()
    }
  })
}

function checkpoint() {
  if (!dirty && !clearing && !pending.size && !lost) return
  backlog.push({
    id: randomUUID(),
    days,
    clients: [...clients],
    clear: clearing,
    rows: [...pending.values()],
    lost
  })
  pending.clear()
  lost = 0
  clearing = false
  dirty = false
}

function submit(query?: HistoryQuery, clientId?: string) {
  const epoch = generation
  if (query && (flushing || queued >= 8)) return Promise.reject(new Error('流量查询繁忙'))
  queued++
  const operation = queue.then(async () => {
    if (query && (flushing || !active || generation !== epoch)) throw new Error('授权已变更')
    // Keep a failed batch at the head. The worker commits its ID with the counters.
    async function drain() {
      while (backlog.length) {
        const job = backlog[0]
        await dispatch(job)
        if (backlog[0] === job) backlog.shift()
      }
    }
    await drain()
    checkpoint()
    await drain()
    if (!query || flushing || generation !== epoch) return {}
    reading = true
    try {
      return await dispatch({
        id: randomUUID(),
        clients: [...clients],
        days,
        clear: false,
        rows: [],
        lost: 0,
        query,
        clientId
      })
    } finally {
      reading = false
    }
  })
  queue = operation
    .then(
      () => {},
      () => {}
    )
    .finally(() => {
      queued--
      if (!isCollectingHistory() && !queued && worker) {
        void worker.terminate()
        worker = undefined
      }
    })
  return operation
}

function save() {
  void submit().catch(() => console.error('流量历史写入失败，保留待写批次'))
}

export async function queryHistory(
  query: HistoryQuery,
  isAuthorized: () => boolean,
  clientId: string
): Promise<Record<string, unknown>> {
  const epoch = generation
  if (!active || !clients.has(clientId) || !isAuthorized()) throw new Error('授权已变更')
  const data = await submit(query, clientId)
  if (flushing || epoch !== generation || !active || !isAuthorized()) throw new Error('授权已变更')
  return { ...data, retentionDays: days }
}

function schedule() {
  clearInterval(timer)
  if (!isCollectingHistory()) return
  let date = new Date().toDateString()
  timer = setInterval(() => {
    const today = new Date().toDateString()
    if (date !== today) {
      date = today
      dirty = true
    }
    if (!queued && (dirty || backlog.length || pending.size || clearing || lost)) save()
  }, 15000)
  timer.unref()
}

export function setStoreEnabled(enabled: boolean) {
  if (enabled === active) return
  active = enabled
  generation++
  schedule()
  if (!enabled) save()
}

export async function flushTrafficHistory() {
  flushing = true
  if (reading && worker) void worker.terminate()
  try {
    await submit().catch(() => submit())
  } finally {
    flushing = false
  }
}

export async function clearTrafficHistory() {
  boundary = Date.now()
  generation++
  clearResultPages()
  pending.clear()
  backlog.length = 0
  lost = 0
  if (!worker && !queued && !existsSync(path())) return
  clearing = true
  await submit()
}

export function configureTrafficHistory(next: ReadonlySet<string>, retentionDays = 62) {
  const retention = Number.isInteger(retentionDays) ? Math.min(90, Math.max(1, retentionDays)) : 62
  const added = [...next].some((id) => !clients.has(id))
  if (configured && !added && clients.size === next.size && days === retention) return
  configured = true
  generation++
  clearResultPages()
  checkpoint()
  clients = new Set(next)
  days = retention
  if (added) boundary = Date.now()
  schedule()
  if (!clients.size) {
    void clearTrafficHistory().catch(() => console.error('流量历史清除失败'))
    return
  }
  dirty = true
  save()
}
