import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Task } from './mcpAutomationStore'

export const baselineSchema = z.object({
  time: z.number(),
  mode: z.string().max(64).nullable().optional(),
  coreReachable: z.boolean().nullable().optional(),
  tunEnabled: z.boolean().nullable().optional(),
  dnsEnabled: z.boolean().nullable().optional(),
  systemProxyConfigured: z.boolean().nullable().optional(),
  rules: z.number().nullable().optional(),
  unhealthy: z.number().nullable().optional()
})

// A private, per-attempt handle keeps the public MCP input schema unchanged.
const attempts = new Map<string, Task>()

export async function withBaseline<T>(task: Task, run: (before: string) => Promise<T>) {
  const before = randomUUID()
  attempts.set(before, task)
  try {
    return await run(before)
  } finally {
    attempts.delete(before)
  }
}

export function automationBaseline(before: string, id: string, remote: boolean) {
  const attempt = attempts.get(before)
  if (attempt?.owner === id && attempt.remote === remote) return attempt
  return undefined
}
