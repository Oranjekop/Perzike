import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { dataDir } from '../utils/dirs'
import { severities } from './mcpEvents'

const events = channel('perzike:mcp:events')
const capacity = 4000
const retention = 7 * 86400000
const lifecycle = z.object({
  kind: z.enum(['core', 'network', 'profile']),
  action: z.enum([
    'starting',
    'started',
    'stopping',
    'stopped',
    'exited',
    'restarting',
    'restart_failed',
    'takeover',
    'ready',
    'failed',
    'initialized',
    'restart_requested',
    'online',
    'offline',
    'update_success',
    'update_failed'
  ]),
  severity: z.enum(severities),
  timestamp: z.number().int().positive()
})
const audit = z.object({
  clientId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  operation: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/),
  outcome: z.enum(['success', 'error']),
  remote: z.boolean()
})
const entry = z.intersection(
  z.object({ id: z.string().uuid() }),
  z.discriminatedUnion('kind', [
    lifecycle,
    audit.extend({
      kind: z.literal('operation'),
      timestamp: z.number().int().positive(),
      severity: z.enum(['info', 'error'])
    })
  ])
)
type Entry = z.infer<typeof entry>
let rows: Entry[] = []
let active = false
let io = Promise.resolve()
let dirty = false
let scheduled = false
let unavailable = false
let cleanup: NodeJS.Timeout | undefined

function prune(): void {
  const now = Date.now()
  const kept = rows
    .filter((row) => row.timestamp > now - retention && row.timestamp <= now)
    .slice(-capacity)
  if (kept.length !== rows.length) dirty = true
  rows = kept
}

async function load(): Promise<void> {
  const path = join(dataDir(), 'mcp-logbook', 'entries.json')
  try {
    const info = await stat(path)
    if (info.size > 2 * 1024 * 1024) throw new Error('Invalid logbook size')
    const stored: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!Array.isArray(stored)) throw new Error('Invalid logbook')
    const valid = stored.flatMap((value) => {
      const parsed = entry.safeParse(value)
      return parsed.success ? [parsed.data] : []
    })
    if (valid.length !== stored.length) dirty = true
    rows = valid.concat(rows)
    prune()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function persist(): Promise<void> {
  scheduled = false
  if (!dirty || unavailable) return
  dirty = false
  const dir = join(dataDir(), 'mcp-logbook')
  const path = join(dir, 'entries.json')
  const temp = join(dir, randomUUID() + '.tmp')
  const body = JSON.stringify(rows)
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(temp, body, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } catch {
    dirty = true
    await unlink(temp).catch(() => {})
  }
}

function flush(): void {
  if (scheduled) return
  scheduled = true
  io = io.then(persist)
}

function append(item: Entry): void {
  rows.push(item)
  if (rows.length > capacity) rows.shift()
  dirty = true
  flush()
}

function recordLifecycle(value: unknown): void {
  // Management outcomes are stored only as client-scoped audit records.
  const parsed = lifecycle.safeParse(value)
  if (parsed.success) append({ id: randomUUID(), ...parsed.data })
}

export function recordOperation(value: object): void {
  if (!active) return
  const parsed = audit.safeParse(value)
  if (!parsed.success) return
  append({
    id: randomUUID(),
    kind: 'operation',
    ...parsed.data,
    timestamp: Date.now(),
    severity: parsed.data.outcome === 'error' ? 'error' : 'info'
  })
}

let initialized = false
export function setLogbookEnabled(enabled: boolean): void {
  if (active === enabled) return
  active = enabled
  if (!enabled) {
    events.unsubscribe(recordLifecycle)
    clearInterval(cleanup)
    return
  }
  if (!initialized || unavailable) {
    initialized = true
    unavailable = false
    io = io.then(load).catch(() => {
      unavailable = true
    })
  }
  events.subscribe(recordLifecycle)
  const maintain = () => {
    prune()
    flush()
  }
  maintain()
  cleanup = setInterval(maintain, 60000).unref()
}

export async function closeLogbook(): Promise<void> {
  setLogbookEnabled(false)
  await io
  if (dirty) {
    flush()
    await io
  }
  if (dirty) throw new Error('日志簿写入失败')
}

export async function readLogbook(clientId: string) {
  await io
  if (!active || unavailable) return null
  prune()
  const pending = dirty
  if (pending) flush()
  return {
    pending,
    entries: rows
      .filter(
        (item) => item.kind !== 'operation' || clientId === 'local' || item.clientId === clientId
      )
      .reverse()
  }
}
