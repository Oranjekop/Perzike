import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
import { showNotification } from '../utils/notification'
import { monitorTool, nextRun, plan, summarize } from './mcpAutomationPlan'
import { tasks, replace, transaction, type Run, type Task } from './mcpAutomationStore'
import { withBaseline } from './mcpAutomationBaseline'

export interface AutomationRuntime {
  allowed: (clientId: string, remote: boolean, tool: string) => boolean
  invoke: (
    clientId: string,
    remote: boolean,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ) => Promise<Record<string, unknown>>
}
let runtime: AutomationRuntime | undefined
const active = new Map<string, AbortController>()
const concurrency = 4
const queued = new Map<string, Task>()
const journal = channel('perzike:mcp:events')
let timer: NodeJS.Timeout | undefined
let nextPoll = 0

export function authorized(
  task: Pick<Task, 'owner' | 'remote' | 'definition'>,
  allowed = runtime?.allowed
) {
  const { owner, remote, definition } = task
  const { tool, monitor } = plan(definition)
  return !!allowed?.(owner, remote, tool) && (!monitor || allowed(owner, remote, monitor))
}
export function busy(task: Task) {
  return active.has(task.taskId)
}

async function invoke(
  task: Task,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal
) {
  const deadline = AbortSignal.timeout(task.definition.timeoutMs)
  const combined = AbortSignal.any([signal, deadline])
  combined.throwIfAborted()
  if (!runtime || !authorized(task)) throw new Error()
  const call = runtime.invoke(task.owner, task.remote, tool, args, combined)
  return Promise.race([
    call,
    new Promise<never>((_, reject) => {
      combined.addEventListener('abort', () => reject(combined.reason), { once: true })
    })
  ])
}

export async function execute(task: Task, manual: boolean, failure?: string) {
  const { taskId, definition } = task
  const startedAt = Date.now()
  if (
    !task.enabled ||
    busy(task) ||
    active.size >= concurrency ||
    !authorized(task) ||
    (task.lastStartedAt !== null &&
      startedAt - task.lastStartedAt < definition.cooldownSeconds * 1000)
  )
    return
  const controller = new AbortController()
  active.set(taskId, controller)
  try {
    const reserved = {
      ...task,
      lastStartedAt: startedAt,
      lastFailure: failure ?? task.lastFailure,
      nextRunAt: manual ? task.nextRunAt : nextRun(definition.trigger, startedAt)
    }
    if (!(await replace(task, reserved))) return
    const run: Run = {
      runId: randomUUID(),
      startedAt,
      finishedAt: startedAt,
      manual,
      attempts: 0,
      status: 'interrupted'
    }
    const { tool, args } = plan(definition)
    for (let attempt = 0; attempt <= definition.retries; attempt++) {
      if (attempt) await delay(attempt * 1000, null, { signal: controller.signal }).catch(() => {})
      if (controller.signal.aborted || !authorized(task)) break
      run.attempts++
      try {
        const data =
          tool === 'verify_config_effect'
            ? await withBaseline(task, (before) =>
                invoke(task, tool, { ...args, before }, controller.signal)
              )
            : await invoke(task, tool, args, controller.signal)
        const result = summarize(definition.action, data)
        run.result =
          Buffer.byteLength(JSON.stringify(result)) <= 16384 ? result : { truncated: true }
        run.status = 'success'
        break
      } catch (error) {
        run.status = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'failed'
      }
    }
    if (controller.signal.aborted || !authorized(task)) {
      delete run.result
      run.status = controller.signal.aborted ? 'interrupted' : 'revoked'
    }
    run.finishedAt = Date.now()
    const completed = { ...reserved, history: [run, ...task.history].slice(0, 10) }
    if (run.status === 'revoked') {
      completed.enabled = false
      completed.nextRunAt = null
    }
    const usage = Number(run.result?.usageAlerts ?? 0)
    const expiry = Number(run.result?.expiryAlerts ?? 0)
    const notify =
      usage + expiry > 0 && (!task.lastAlertAt || run.finishedAt - task.lastAlertAt >= 86400000)
    if (notify) completed.lastAlertAt = run.finishedAt
    if (!(await replace(reserved, completed))) return
    if (notify && !controller.signal.aborted && authorized(task)) {
      showNotification({
        id: taskId,
        title: '订阅提醒',
        body: `达到用量阈值 ${usage} 项，即将到期或已到期 ${expiry} 项。`,
        variant: 'warning'
      })
    }
    return run
  } finally {
    active.delete(taskId)
    if (manual) drain()
  }
}

async function poll(task: Task) {
  const trigger = task.definition.trigger
  if (trigger.type !== 'node_failure' || busy(task) || !authorized(task)) return
  const controller = new AbortController()
  active.set(task.taskId, controller)
  let data
  try {
    if (!(await tasks()).includes(task)) return
    data = await invoke(task, monitorTool, { name: trigger.name }, controller.signal)
  } finally {
    active.delete(task.taskId)
  }
  if (controller.signal.aborted || !Array.isArray(data.events)) return
  const latest = data.events.find((item) => item?.event === 'failure')
  if (typeof latest?.time !== 'string' || latest.time === task.lastFailure) return
  const timestamp = Date.parse(latest.time)
  if (timestamp >= task.updatedAt && timestamp <= Date.now())
    await execute(task, false, latest.time)
}

function enqueue(task: Task) {
  if (task.enabled && !busy(task)) queued.set(task.taskId, task)
}

// Map insertion order preserves FIFO across ticks and coalesces repeated events.
function drain() {
  for (const [id, task] of queued) {
    if (!runtime || active.size >= concurrency) return
    queued.delete(id)
    const work = task.definition.trigger.type === 'node_failure' ? poll(task) : execute(task, false)
    void work.catch(() => {}).finally(drain)
  }
}

function cancel(task: Task) {
  queued.delete(task.taskId)
  active.get(task.taskId)?.abort()
}

export function pruneAutomation(ids: Set<string>): Promise<void> {
  return transaction((rows) => {
    const next = rows.filter((task) => {
      if (ids.has(task.owner)) return true
      cancel(task)
      return false
    })
    return { value: undefined, next: next.length === rows.length ? undefined : next }
  })
}

export function disableRevokedAutomation(allowed: AutomationRuntime['allowed']): Promise<void> {
  return transaction((rows) => {
    let changed = false
    const next = rows.map((task) => {
      if (!task.enabled || authorized(task, allowed)) return task
      cancel(task)
      changed = true
      return { ...task, enabled: false, nextRunAt: null, updatedAt: Date.now() }
    })
    return { value: undefined, next: changed ? next : undefined }
  })
}

type Event = { kind: string; action: string; clientId?: string }
function onEvent(value: unknown) {
  const current = runtime
  const { kind, action, clientId } = value as Event
  let type: string
  if (kind === 'network' && ['online', 'offline'].includes(action)) type = 'network_change'
  else if (kind === 'profile' && ['update_success', 'update_profile_success'].includes(action))
    type = 'subscription_update'
  else if (
    /^(apply_config_transaction|patch_profile_section|replace_profile_section|rollback_profile|reload_profile|switch_profile|set_override_enabled|batch_set_overrides|reorder_overrides|rollback_override)_success$/.test(
      action
    )
  )
    type = 'config_update'
  else return
  void tasks()
    .then((rows) => {
      for (const task of rows) {
        if (runtime !== current) return
        if (clientId && clientId !== task.owner) continue
        if (task.definition.trigger.type === type) enqueue(task)
      }
      drain()
    })
    .catch(() => {})
}

let scanning = false
async function scan() {
  if (scanning || !runtime) return
  scanning = true
  const current = runtime
  try {
    const now = Date.now()
    const checkNodes = now >= nextPoll
    if (checkNodes) nextPoll = now + 60000
    for (const task of await tasks()) {
      if (current !== runtime) return
      if (!task.enabled || busy(task)) continue
      // Configuration changes revoke tasks explicitly. A listener can be temporarily offline.
      if (!authorized(task)) continue
      if (task.nextRunAt !== null && task.nextRunAt <= now) {
        enqueue(task)
      } else if (checkNodes && task.definition.trigger.type === 'node_failure') enqueue(task)
    }
    drain()
  } finally {
    scanning = false
  }
}
export function stopAutomation() {
  clearInterval(timer)
  journal.unsubscribe(onEvent)
  runtime = undefined
  queued.clear()
  for (const controller of active.values()) controller.abort()
}
export function startAutomation(next: AutomationRuntime) {
  stopAutomation()
  runtime = next
  nextPoll = 0
  journal.subscribe(onEvent)
  const tick = () => void scan().catch(() => {})
  timer = setInterval(tick, 5000)
  timer.unref()
  tick()
}
