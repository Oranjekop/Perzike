import { readFile, rename, writeFile, mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { dataDir } from '../utils/dirs'
import { definition } from './mcpAutomationPlan'
import { baselineSchema } from './mcpAutomationBaseline'

const run = z.object({
  runId: z.string().uuid(),
  startedAt: z.number(),
  finishedAt: z.number(),
  manual: z.boolean(),
  attempts: z.number().int(),
  status: z.enum(['success', 'failed', 'timeout', 'revoked', 'interrupted']),
  result: z.record(z.unknown()).optional()
})
const task = z.object({
  taskId: z.string().uuid(),
  owner: z.string(),
  remote: z.boolean(),
  definition,
  baseline: baselineSchema.optional(),
  enabled: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  nextRunAt: z.number().nullable(),
  lastStartedAt: z.number().nullable(),
  lastFailure: z.string().nullable(),
  lastAlertAt: z.number().optional(),
  history: z.array(run).max(10)
})
export type Task = z.infer<typeof task>
export type Run = z.infer<typeof run>
const archive = z.array(task).max(128)
let cache: Task[] | undefined
let pending = Promise.resolve()

// Publish a replacement only after the atomic rename succeeds.
export function transaction<T>(
  operation: (rows: Task[]) => { value: T; next?: Task[] }
): Promise<T> {
  const work = pending.then(async () => {
    const path = join(dataDir(), 'mcp-automation.json')
    if (!cache) {
      try {
        cache = archive.parse(JSON.parse(await readFile(path, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        cache = []
      }
    }
    const { value, next } = operation(cache)
    if (next) {
      const temporary = path + '.tmp'
      await mkdir(dataDir(), { recursive: true })
      try {
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600 })
        await rename(temporary, path)
      } catch (error) {
        await unlink(temporary).catch(() => {})
        throw error
      }
      cache = next
    }
    return value
  })
  pending = work.then(
    () => {},
    () => {}
  )
  return work
}
export function tasks() {
  return transaction((rows) => ({ value: rows }))
}
export function replace(previous: Task, next: Task) {
  return transaction((rows) =>
    rows.includes(previous)
      ? { value: true, next: rows.map((row) => (row === previous ? next : row)) }
      : { value: false }
  )
}
