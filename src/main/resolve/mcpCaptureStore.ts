import { createHash, randomUUID } from 'node:crypto'
import {
  mkdir,
  opendir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { z } from 'zod'
import { dataDir } from '../utils/dirs'
import {
  connectionFilters,
  connectionMatches,
  observeCaptureSnapshots,
  captureSource,
  type SnapshotObserver
} from './mcpConnections'

const keywords = z.array(z.string().trim().min(1).max(64).toLowerCase()).min(1).max(12)
export const filtersSchema = z
  .object({
    ...connectionFilters,
    includeKeywords: keywords.optional(),
    excludeKeywords: keywords.optional(),
    domain: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .regex(/^[\p{L}\p{N}._*-]+$/u)
      .toLowerCase()
      .optional(),
    device: z
      .string()
      .trim()
      .max(45)
      .refine((value) => !!isIP(value))
      .optional(),
    group: connectionFilters.proxy,
    minBytes: z.number().int().nonnegative().optional(),
    minDurationMs: z.number().int().nonnegative().optional()
  })
  .strict()
export type Filters = z.infer<typeof filtersSchema>
export const rowLimit = 500
const historyLimit = 20
const storageLimit = 16 * 1024 * 1024
export const settingsSchema = z
  .object({
    durationSeconds: z.number().int().min(1).max(1800),
    maxRequests: z.number().int().min(1).max(rowLimit),
    maxSessions: z.number().int().min(1).max(historyLimit),
    maxStorageBytes: z
      .number()
      .int()
      .min(1024 * 1024)
      .max(storageLimit),
    retentionDays: z.number().int().min(0).max(365).describe('0 表示仅按数量和容量保留')
  })
  .strict()
const defaults = {
  durationSeconds: 60,
  maxRequests: rowLimit,
  maxSessions: 5,
  maxStorageBytes: storageLimit,
  retentionDays: 0
}
export const presetName = z.string().trim().min(1).max(48)
export const presetsSchema = z
  .array(z.object({ name: presetName, filters: filtersSchema }).strict())
  .max(12)
  .refine((items) => new Set(items.map((item) => item.name)).size === items.length, '预设名称重复')
const ownerLimit = 64
const maxActive = 4

const rowSchema = z.object({
  firstSeen: z.number(),
  lastSeen: z.number(),
  host: z.string().max(253),
  process: z.string().max(128),
  network: z.enum(['tcp', 'udp', '']),
  destinationPort: z.string().regex(/^\d{0,5}$/),
  rule: z.string().max(128),
  proxy: z.string().max(128),
  groups: z.array(z.string().max(128)).max(16).optional(),
  device: z.string().max(45).optional(),
  rulePayload: z.string().max(256).optional(),
  upload: z.number().nonnegative(),
  download: z.number().nonnegative()
})
export type Row = z.infer<typeof rowSchema>
const bucketSchema = z.object({
  start: z.number(),
  connections: z.number(),
  upload: z.number(),
  download: z.number()
})
const sessionSchema = z.object({
  sessionId: z.string().uuid(),
  startedAt: z.number(),
  endsAt: z.number(),
  stoppedAt: z.number().nullable(),
  reason: z.enum(['manual', 'timeout', 'authorization', 'shutdown']).nullable(),
  filters: filtersSchema,
  truncated: z.boolean(),
  samples: z.number(),
  timeline: z.array(bucketSchema).max(360).optional(),
  maxRequests: z.number().int().min(1).max(rowLimit).optional(),
  requests: z.array(rowSchema).max(rowLimit)
})
export type Session = z.infer<typeof sessionSchema>
const archiveSchema = z.object({
  settings: settingsSchema.default(defaults),
  presets: presetsSchema.default([]),
  filters: filtersSchema,
  sessions: z.array(sessionSchema).max(historyLimit)
})
type Archive = z.infer<typeof archiveSchema>
type Running = {
  session: Session
  archive: Archive
  authorized: () => boolean
  timer: NodeJS.Timeout
  rowBytes: number
  counters: Map<
    string,
    { row: Row; upload: number; download: number; admitted: boolean; size?: number }
  >
}
const running = new Map<string, Running>()
const cache = new Map<string, Archive>()
// Resolve portable mode once, outside subsequent snapshot and shutdown work.
let captureDirectory: string | undefined
function directory() {
  captureDirectory ??= join(dataDir(), 'mcp-captures')
  return captureDirectory
}
const filename = (owner: string) =>
  join(directory(), createHash('sha256').update(owner).digest('hex') + '.json')

const queues = new Map<string, Promise<void>>()
const dirty = new Map<string, Archive>()
let generation = 0
let pruning = Promise.resolve()

function enqueue<T>(file: string, task: () => Promise<T>): Promise<T> {
  const result = (queues.get(file) ?? Promise.resolve()).then(task)
  const done = () => {
    if (queues.get(file) === tail) queues.delete(file)
  }
  const tail = result.then(done, done)
  queues.set(file, tail)
  return result
}

function remember(file: string, archive: Archive) {
  cache.delete(file)
  cache.set(file, archive)
  if (cache.size > maxActive) cache.delete(cache.keys().next().value!)
}

async function readArchive(file: string, owner?: string): Promise<Archive> {
  const live = owner === undefined ? undefined : (running.get(owner)?.archive ?? dirty.get(owner))
  const cached = live ?? cache.get(file)
  if (cached) return cached
  try {
    if ((await stat(file)).size > storageLimit) throw new Error('采集历史过大')
    const archive = archiveSchema.parse(JSON.parse(await readFile(file, 'utf8')))
    if (owner !== undefined) remember(file, archive)
    return archive
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return archiveSchema.parse({ filters: {}, sessions: [] })
    throw error
  }
}

async function loadFile(file: string, owner?: string) {
  const archive = await readArchive(file, owner)
  const { retentionDays } = archive.settings
  if (
    retentionDays &&
    archive.sessions.some(
      (item) => (item.stoppedAt ?? item.endsAt) < Date.now() - retentionDays * 86400000
    )
  ) {
    await save(file, owner, archive)
  }
  return archive
}

function load(owner: string) {
  return loadFile(filename(owner), owner)
}

export function archiveFor(owner: string) {
  return enqueue(filename(owner), () => load(owner))
}

let maintenanceTimer: NodeJS.Timeout | undefined
let maintenance: Promise<void> | undefined
const archiveName = /^[a-f0-9]{64}\.json$/

function liveOwner(file: string) {
  for (const owner of running.keys()) if (filename(owner) === file) return owner
  for (const owner of dirty.keys()) if (filename(owner) === file) return owner
  return undefined
}

async function cleanExpired() {
  const dir = directory()
  const entries = await opendir(dir)
  for await (const entry of entries) {
    if (!maintenanceTimer) break
    if (!entry.isFile() || !archiveName.test(entry.name)) continue
    const file = join(dir, entry.name)
    // Resolve the live archive inside its queue, even if the owner left during the scan.
    await enqueue(file, () => loadFile(file, liveOwner(file))).catch(() => {
      console.error('MCP 采集归档过期清理失败。')
    })
  }
}

function runMaintenance() {
  if (maintenance) return
  maintenance = cleanExpired()
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') console.error('MCP 采集归档目录读取失败。')
    })
    .finally(() => {
      maintenance = undefined
    })
}

export function setCaptureMaintenance(enabled: boolean) {
  if (!enabled) {
    clearInterval(maintenanceTimer)
    maintenanceTimer = undefined
  } else if (!maintenanceTimer) {
    maintenanceTimer = setInterval(runMaintenance, 60 * 60 * 1000).unref()
    runMaintenance()
  }
}

async function prune(committed: string) {
  const dir = directory()
  const files = (await readdir(dir)).filter((name) => archiveName.test(name))
  if (files.length <= ownerLimit) return
  const candidates = await Promise.all(
    files.map(async (name) => {
      const file = join(dir, name)
      return { file, time: (await stat(file)).mtimeMs }
    })
  )
  let excess = files.length - ownerLimit
  for (const { file, time } of candidates.sort((a, b) => a.time - b.time)) {
    if (!excess) break
    if (file === committed) continue
    await enqueue(file, async () => {
      if (liveOwner(file) !== undefined || (await stat(file)).mtimeMs !== time) return
      await unlink(file)
      cache.delete(file)
      excess--
    })
  }
}

const sizes = new WeakMap<Session, number>()
function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value))
}
export function sessionBytes(item: Session) {
  const size = sizes.get(item) ?? bytes(item)
  if (item.stoppedAt !== null) sizes.set(item, size)
  return size
}

export function archiveBytes(archive: Archive) {
  return (
    bytes({ ...archive, sessions: [] }) +
    archive.sessions.reduce((sum, item, index) => sum + sessionBytes(item) + (index ? 1 : 0), 0)
  )
}

function retained(archive: Archive) {
  const { maxSessions, maxStorageBytes, retentionDays } = archive.settings
  const cutoff = retentionDays ? Date.now() - retentionDays * 86400000 : 0
  let used = bytes({ ...archive, sessions: [] })
  const sessions: Session[] = []
  for (const item of archive.sessions) {
    if ((item.stoppedAt ?? item.endsAt) < cutoff) continue
    if (sessions.length >= maxSessions) break
    const additional = sessionBytes(item) + (sessions.length ? 1 : 0)
    if (used + additional > maxStorageBytes) continue
    used += additional
    sessions.push(item)
  }
  return sessions
}

async function save(
  file: string,
  owner: string | undefined,
  archive: Archive,
  changes: Partial<Archive> = {},
  authorized?: () => boolean
) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  const sessions = archive.sessions
  const next = { ...archive, ...changes }
  next.sessions = retained(next)
  await mkdir(directory(), { recursive: true, mode: 0o700 })
  try {
    await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    if (authorized && !authorized()) throw new Error('授权已变更')
    await rename(temporary, file)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  // A timer can finish during the atomic write. Its queued save must include this edit.
  if (archive.sessions === sessions) {
    if (owner !== undefined) dirty.delete(owner)
  } else {
    next.sessions = [archive.sessions[0], ...next.sessions]
    next.sessions = retained(next)
  }
  Object.assign(archive, next)
  if (owner === undefined) return
  remember(file, archive)
  // Pruning can queue work for another owner. Await it only outside owner queues.
  pruning = pruning
    .then(() => prune(file))
    .catch(() => {
      console.error('MCP 采集历史清理失败。')
    })
}

export function updateArchive(
  owner: string,
  authorized: () => boolean,
  edit: (archive: Archive, active: boolean) => Partial<Archive>
) {
  return enqueue(filename(owner), async () => {
    const archive = await load(owner)
    if (!authorized()) throw new Error('授权已变更')
    const changes = edit(archive, running.has(owner))
    if (Object.keys(changes).length)
      await save(filename(owner), owner, archive, changes, authorized)
    return archive
  })
}

export function setFilters(owner: string, filters: Filters, authorized: () => boolean) {
  return updateArchive(owner, authorized, () => ({ filters }))
}

function persist(owner: string) {
  return enqueue(filename(owner), async () => {
    const archive = dirty.get(owner)
    if (archive) await save(filename(owner), owner, archive)
  })
}

function finish(owner: string, reason: NonNullable<Session['reason']>) {
  const current = running.get(owner)
  if (!current) return
  running.delete(owner)
  clearTimeout(current.timer)
  if (!running.size) observeCaptureSnapshots()
  const { session } = current
  session.reason = reason
  session.stoppedAt = Math.min(Date.now(), session.endsAt)
  const { archive } = current
  archive.sessions = [session, ...archive.sessions].slice(0, archive.settings.maxSessions)
  dirty.set(owner, archive)
  return session
}

function finishAutomatically(owner: string, reason: NonNullable<Session['reason']>) {
  if (!finish(owner, reason)) return
  void persist(owner).catch(() => {
    console.error('MCP 连接采集已停止，历史保存失败。')
  })
}

export function pruneCaptures(): void {
  for (const owner of running.keys()) checkActive(owner, Date.now())
}

export function stopCaptures(): void {
  generation++
  for (const owner of running.keys()) finishAutomatically(owner, 'shutdown')
}

export async function flushCaptures(): Promise<void> {
  await maintenance
  await Promise.all(queues.values())
  const retries = await Promise.allSettled([...dirty.keys()].map(persist))
  await pruning
  const failure = retries.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
}

function checkActive(owner: string, now: number) {
  const current = running.get(owner)
  if (!current) return
  if (!current.authorized()) finishAutomatically(owner, 'authorization')
  else if (now >= current.session.endsAt) finishAutomatically(owner, 'timeout')
  else return current
  return
}

export function sessionsFor(owner: string) {
  return enqueue(filename(owner), async () => {
    const archive = await load(owner)
    const current = checkActive(owner, Date.now())
    return current ? [current.session, ...archive.sessions] : archive.sessions
  })
}

export function stopSession(owner: string, sessionId: string, authorized: () => boolean) {
  return enqueue(filename(owner), async () => {
    if (!authorized()) return
    const current = checkActive(owner, Date.now())
    const session =
      current?.session.sessionId === sessionId
        ? finish(owner, 'manual')
        : dirty.get(owner)?.sessions.find((item) => item.sessionId === sessionId)
    const archive = dirty.get(owner)
    if (session && archive) await save(filename(owner), owner, archive)
    return session
  })
}

export function startSession(
  owner: string,
  authorized: () => boolean,
  durationSeconds?: number,
  expiresAt?: number,
  filters?: Filters,
  preset?: string
) {
  const epoch = generation
  return enqueue(filename(owner), async () => {
    const archive = await load(owner)
    if (
      epoch !== generation ||
      !authorized() ||
      checkActive(owner, Date.now()) ||
      running.size >= maxActive
    )
      return
    const startedAt = Date.now()
    const selected = preset
      ? archive.presets.find((item) => item.name === preset)?.filters
      : archive.filters
    if (!selected) return null
    const deadline = startedAt + (durationSeconds ?? archive.settings.durationSeconds) * 1000
    const endsAt = Math.min(deadline, expiresAt ?? deadline)
    const session: Session = {
      sessionId: randomUUID(),
      startedAt,
      endsAt,
      stoppedAt: null,
      reason: null,
      filters: preset ? { ...selected, ...filters } : (filters ?? selected),
      maxRequests: archive.settings.maxRequests,
      timeline: [],
      truncated: false,
      samples: 0,
      requests: []
    }
    const timer = setTimeout(
      () => finishAutomatically(owner, endsAt < deadline ? 'authorization' : 'timeout'),
      endsAt - startedAt
    ).unref()
    running.set(owner, { session, archive, authorized, timer, counters: new Map(), rowBytes: 0 })
    observeCaptureSnapshots(sample)
    return session
  })
}

function matchesDomain(host: string, pattern: string) {
  const parts = pattern.split('*')
  if (parts.length === 1) return host === pattern
  const first = parts.shift()!
  const last = parts.pop()!
  if (!host || !host.startsWith(first) || !host.endsWith(last)) return false
  let index = first.length
  for (const part of parts) {
    const found = host.indexOf(part, index)
    if (found < 0) return false
    index = found + part.length
  }
  return index <= host.length - last.length
}

function meetsThreshold(row: Row, filters: Filters) {
  return (
    row.upload + row.download >= (filters.minBytes ?? 0) &&
    row.lastSeen - row.firstSeen >= (filters.minDurationMs ?? 0)
  )
}

function matchesExtra(row: Row, filters: Filters) {
  if (filters.device && row.device?.toLowerCase() !== filters.device.toLowerCase()) return false
  if (filters.domain && !matchesDomain(row.host.toLowerCase(), filters.domain)) return false
  if (filters.group && !row.groups?.some((name) => name.toLowerCase().includes(filters.group!)))
    return false
  if (!filters.includeKeywords && !filters.excludeKeywords) return true
  const terms = [
    row.host,
    row.process,
    row.device,
    row.rule,
    row.rulePayload,
    row.proxy,
    row.network,
    ...(row.groups ?? [])
  ]
    .join('\n')
    .toLowerCase()
  return (
    (!filters.includeKeywords || filters.includeKeywords.some((word) => terms.includes(word))) &&
    !filters.excludeKeywords?.some((word) => terms.includes(word))
  )
}

export function matchesRow(row: Row, filters: Filters) {
  return (
    (!filters.host || row.host.toLowerCase().includes(filters.host)) &&
    (!filters.process || row.process.toLowerCase().includes(filters.process)) &&
    (!filters.rule ||
      [row.rule, row.rulePayload ?? ''].some((name) =>
        name.toLowerCase().includes(filters.rule!)
      )) &&
    (!filters.proxy ||
      [row.proxy, ...(row.groups ?? [])].some((name) =>
        name.toLowerCase().includes(filters.proxy!)
      )) &&
    (!filters.network || filters.network === row.network) &&
    matchesExtra(row, filters) &&
    meetsThreshold(row, filters)
  )
}

export const bucketMs = 5000
const sample: SnapshotObserver = (entries, now, truncated) => {
  const captures: Running[] = []
  for (const owner of running.keys()) {
    const current = checkActive(owner, now)
    if (!current) continue
    current.session.samples++
    current.session.truncated ||= truncated
    captures.push(current)
  }
  const active = new Set<string>()
  for (const entry of entries) {
    if (entry.status !== 'active') continue
    const key = entry.start + '/' + entry.id
    active.add(key)
    for (const capture of captures) {
      const { session, counters, archive } = capture
      let previous = counters.get(key)
      if (!previous) {
        if (!connectionMatches(entry, session.filters)) continue
        const row: Row = {
          device: captureSource(entry),
          groups: entry.chains.slice(0, -1),
          rulePayload: entry.rulePayload ?? '',
          firstSeen: now,
          lastSeen: now,
          host: entry.host,
          process: entry.process,
          network: entry.network === 'tcp' || entry.network === 'udp' ? entry.network : '',
          destinationPort: String(entry.destinationPort),
          rule: entry.rule,
          proxy: entry.chains.at(-1) ?? '',
          upload: 0,
          download: 0
        }
        if (!matchesExtra(row, session.filters)) continue
        if (session.requests.length >= session.maxRequests!) {
          session.truncated = true
          continue
        }
        // Existing connections contribute only changes observed after their first sample.
        const fresh = Date.parse(entry.start) >= session.startedAt
        previous = {
          row,
          upload: fresh ? 0 : entry.upload,
          download: fresh ? 0 : entry.download,
          admitted: false
        }
        counters.set(key, previous)
      }
      const { row, admitted } = previous
      const upload = Math.max(0, entry.upload - previous.upload)
      const download = Math.max(0, entry.download - previous.download)
      row.lastSeen = now
      row.upload += upload
      row.download += download
      previous.upload = entry.upload
      previous.download = entry.download
      if (!admitted) {
        if (!meetsThreshold(row, session.filters)) continue
        // Reserve archive metadata, presets, timeline and counter growth before admission.
        previous.size ??= bytes(row) + 48
        if (
          session.requests.length >= session.maxRequests! ||
          capture.rowBytes + previous.size > archive.settings.maxStorageBytes - 256 * 1024
        ) {
          session.truncated = true
          continue
        }
        capture.rowBytes += previous.size
        previous.admitted = true
        session.requests.push(row)
      }
      const start = session.startedAt + Math.floor((now - session.startedAt) / bucketMs) * bucketMs
      const timeline = session.timeline!
      let bucket = timeline.at(-1)
      if (!bucket || bucket.start !== start) {
        bucket = { start, connections: 0, upload: 0, download: 0 }
        timeline.push(bucket)
      }
      if (!admitted) bucket.connections++
      bucket.upload += admitted ? upload : row.upload
      bucket.download += admitted ? download : row.download
    }
  }
  for (const { counters } of captures) {
    for (const [key, value] of counters) {
      if (!value.admitted && !active.has(key)) counters.delete(key)
    }
  }
}
