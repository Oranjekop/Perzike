import { opendir, lstat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { session } from 'electron'
import { dataDir } from '../utils/dirs'
import { getCachedMihomoLogs } from '../utils/log'
import { readPerformance } from './mcpTraffic'

export const intervalMs = 120000
const day = 86400000

async function collect() {
  const renderer = { processes: 0, cpuPercent: 0, workingSetBytes: 0 }
  const { timestamp, app, core } = await readPerformance((metrics) => {
    for (const item of metrics) {
      if (item.type !== 'Tab') continue
      renderer.processes++
      renderer.cpuPercent += item.cpu.percentCPUUsage
      renderer.workingSetBytes += item.memory.workingSetSize * 1024
    }
  })
  return {
    timestamp,
    app,
    renderer,
    core: {
      cpuPercent: core.cpuPercent,
      memoryBytes: core.memoryBytes,
      residentBytes: core.residentBytes
    },
    network: {
      timestamp: core.traffic?.time ?? null,
      uploadBytesPerSecond: core.traffic?.up ?? null,
      downloadBytesPerSecond: core.traffic?.down ?? null
    }
  }
}

export type Sample = Awaited<ReturnType<typeof collect>>
const history: Sample[] = []
let retentionDays = 7
let timer: NodeJS.Timeout | undefined
let latest: Sample | undefined
let pending: Promise<Sample> | undefined

function prune() {
  const cutoff = Date.now() - retentionDays * day
  let count = Math.max(0, history.length - (retentionDays * day) / intervalMs)
  while (count < history.length && history[count].timestamp < cutoff) count++
  if (count) history.splice(0, count)
}

export function current() {
  if (!timer) throw new Error('Disabled')
  if (pending) return pending
  if (latest && latest.timestamp <= Date.now() && Date.now() - latest.timestamp < 10000)
    return Promise.resolve(latest)
  const generation = timer
  pending = collect()
    .then((sample) => {
      if (generation === timer) latest = sample
      return sample
    })
    .finally(() => {
      if (generation === timer) pending = undefined
    })
  return pending
}

async function record() {
  const generation = timer
  prune()
  const sample = await current().catch(() => null)
  if (!sample || timer !== generation || history.at(-1) === sample) return
  history.push(sample)
  prune()
}

export function configurePerformance(enabled: boolean, days: number = 7) {
  retentionDays = Number.isInteger(days) ? Math.min(30, Math.max(1, days)) : 7
  if (!enabled) {
    clearInterval(timer)
    timer = undefined
    pending = undefined
    latest = undefined
    history.length = 0
    storage = undefined
    cache = undefined
    return
  }
  prune()
  if (timer) return
  timer = setInterval(record, intervalMs)
  timer.unref()
  void record()
}

export function generation() {
  return timer
}

export async function windowSamples(hours: number) {
  if (!history.length) await record()
  prune()
  const cutoff = Date.now() - hours * 3600000
  return history.filter((item) => item.timestamp >= cutoff)
}

async function scanStorage() {
  const root = dataDir()
  const volume = await statfs(root).catch(() => null)
  const directories = [root]
  let files = 0
  let bytes = 0
  let entries = 0
  let partial = false
  const deadline = performance.now() + 2000
  const owner = timer
  scan: while (directories.length) {
    if (owner !== timer || performance.now() >= deadline) {
      partial = true
      break
    }
    const directory = directories.pop()!
    try {
      const handle = await opendir(directory)
      for await (const item of handle) {
        if (++entries > 5000 || owner !== timer || performance.now() >= deadline) {
          partial = true
          break scan
        }
        const path = join(directory, item.name)
        if (item.isDirectory()) directories.push(path)
        if (item.isFile()) {
          const info = await lstat(path).catch(() => null)
          if (!info?.isFile()) {
            partial = true
            continue
          }
          files++
          bytes += info.size
        }
      }
    } catch {
      partial = true
    }
  }
  return {
    timestamp: Date.now(),
    files,
    dataBytes: bytes,
    partial,
    volumeBytes: volume ? volume.blocks * volume.bsize : null,
    availableBytes: volume ? volume.bavail * volume.bsize : null
  }
}

let storage: { time: number; value: ReturnType<typeof scanStorage> } | undefined
export function storageUsage() {
  if (!storage || Date.now() - storage.time >= 60000)
    storage = { time: Date.now(), value: scanStorage() }
  return storage.value
}

let cache: { time: number; value: Promise<number | null> } | undefined
export async function cacheStatistics() {
  if (!cache || Date.now() - cache.time >= 60000)
    cache = { time: Date.now(), value: session.defaultSession.getCacheSize().catch(() => null) }
  prune()
  return {
    httpCacheTimestamp: cache.time,
    httpCacheBytes: await cache.value,
    cachedLogs: getCachedMihomoLogs().length,
    performanceSamples: history.length,
    retentionDays,
    intervalMs
  }
}
