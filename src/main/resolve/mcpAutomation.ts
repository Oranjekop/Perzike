import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import { captureBaseline } from './mcpIncidents'
import { definition, nextRun, plan } from './mcpAutomationPlan'
import { authorized, busy, execute } from './mcpAutomationScheduler'
import { transaction, tasks, replace, type Task } from './mcpAutomationStore'

export {
  startAutomation,
  stopAutomation,
  pruneAutomation,
  disableRevokedAutomation,
  type AutomationRuntime
} from './mcpAutomationScheduler'

const taskId = z.string().uuid()
const read = { readOnlyHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
function detail(task: Task) {
  const { taskId, definition, enabled, createdAt, updatedAt, nextRunAt, lastStartedAt } = task
  return {
    taskId,
    definition,
    enabled,
    createdAt,
    updatedAt,
    nextRunAt,
    lastStartedAt,
    running: busy(task),
    authorized: authorized(task),
    lastStatus: task.history[0]?.status ?? null
  }
}

export function registerAutomation(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess
): void {
  if (!access.permissions.allowAutomation) return
  const { id: owner, remote } = access
  const owns = (task: Task) => task.owner === owner && task.remote === remote
  const find = async (id: string) => (await tasks()).find((row) => owns(row) && row.taskId === id)
  const missing = () => ctx.fail('任务不存在。')
  const denied = () => ctx.fail('任务所需权限不可用。')
  const conflict = () => ctx.fail('任务正在执行或已变更，请稍后重试。')
  const invalidSnapshot = () => ctx.fail('请使用当前客户端和接入方式下有效的诊断快照。')
  async function query(run: () => Promise<Record<string, unknown> | undefined>) {
    if (!ctx.isAuthorized()) return denied()
    try {
      const value = await run()
      if (!ctx.isAuthorized()) return denied()
      return value ? ctx.result(value) : missing()
    } catch {
      return ctx.fail('无法读取自动化任务。')
    }
  }
  mcp.registerTool(
    'list_automation_tasks',
    { description: '列出本客户端的自动化任务和下次触发时间（Unix 毫秒）。', annotations: read },
    async () => query(async () => ({ tasks: (await tasks()).filter(owns).map(detail) }))
  )
  mcp.registerTool(
    'get_automation_task',
    { description: '查看任务定义、授权和运行状态。', inputSchema: { taskId }, annotations: read },
    async (input) =>
      query(async () => {
        const task = await find(input.taskId)
        return task && detail(task)
      })
  )
  mcp.registerTool(
    'preview_automation_task',
    {
      description: '预览新任务的受控工具、权限及下次触发时间，不调用目标工具。',
      inputSchema: { definition },
      annotations: read
    },
    async (input) =>
      query(async () => ({
        ...plan(input.definition),
        authorized: authorized({ owner, remote, ...input }),
        nextRunAt: nextRun(input.definition.trigger, Date.now())
      }))
  )
  mcp.registerTool(
    'create_automation_task',
    {
      description:
        '创建任务。周报用 weekly 和 get_traffic_trend；test_group_delay 需指定组，每次最多五个节点。get_subscription_usage 每页 30 项，达到用量或到期阈值时每天最多提醒一次。节点失败按分钟检查。',
      inputSchema: { definition, enabled: z.boolean().default(true) },
      annotations: write
    },
    async (input) =>
      ctx.mutate('create_automation_task', 'automation', async () => {
        if (!ctx.isAuthorized() || !authorized({ owner, remote, definition: input.definition }))
          return denied()
        const baseline = captureBaseline(input.definition.action, owner, remote)
        if (input.definition.action.tool === 'verify_config_effect' && !baseline)
          return invalidSnapshot()
        const now = Date.now()
        const task: Task = {
          ...input,
          baseline,
          owner,
          remote,
          taskId: randomUUID(),
          createdAt: now,
          updatedAt: now,
          nextRunAt: input.enabled ? nextRun(input.definition.trigger, now) : null,
          lastStartedAt: null,
          lastFailure: null,
          history: []
        }
        const response = await transaction<string | null>((rows) => {
          if (!ctx.isAuthorized() || !authorized(task)) return { value: '任务所需权限不可用。' }
          const mine = rows.filter(owns)
          if (mine.some((row) => row.definition.name === task.definition.name))
            return { value: '已存在同名任务。' }
          if (rows.length >= 128 || mine.length >= 16) return { value: '已达到任务上限。' }
          return { value: null, next: [...rows, task] }
        })
        return response ? ctx.fail(response) : ctx.result(detail(task))
      })
  )
  mcp.registerTool(
    'update_automation_task',
    {
      description: '替换任务定义，重新计算计划并清除旧定义的运行记录。',
      inputSchema: { taskId, definition },
      annotations: { ...write, destructiveHint: true }
    },
    async (input) =>
      ctx.mutate('update_automation_task', input.taskId, async () => {
        const task = await find(input.taskId)
        if (!task) return missing()
        if (busy(task)) return conflict()
        const now = Date.now()
        const next = {
          ...task,
          definition: input.definition,
          baseline: captureBaseline(input.definition.action, owner, remote, task),
          updatedAt: now,
          nextRunAt: task.enabled ? nextRun(input.definition.trigger, now) : null,
          lastFailure: null,
          history: []
        }
        if (!authorized(next)) return denied()
        if (input.definition.action.tool === 'verify_config_effect' && !next.baseline)
          return invalidSnapshot()
        const saved = await transaction((rows) => {
          if (
            !ctx.isAuthorized() ||
            !authorized(next) ||
            !rows.includes(task) ||
            rows.some(
              (row) => owns(row) && row !== task && row.definition.name === next.definition.name
            )
          )
            return { value: false }
          return { value: true, next: rows.map((row) => (row === task ? next : row)) }
        })
        return saved ? ctx.result(detail(next)) : ctx.fail('任务已变更或名称重复。')
      })
  )
  mcp.registerTool(
    'set_automation_enabled',
    {
      description: '启用或停用任务，启用时重新核验权限。',
      inputSchema: { taskId, enabled: z.boolean() },
      annotations: write
    },
    async (input) =>
      ctx.mutate('set_automation_enabled', input.taskId, async () => {
        const task = await find(input.taskId)
        if (!task) return missing()
        if (!ctx.isAuthorized() || (input.enabled && !authorized(task))) return denied()
        if (busy(task)) return conflict()
        if (task.enabled === input.enabled) return ctx.result(detail(task))
        const now = Date.now()
        const next = {
          ...task,
          enabled: input.enabled,
          updatedAt: now,
          nextRunAt: input.enabled ? nextRun(task.definition.trigger, now) : null
        }
        return (await replace(task, next)) ? ctx.result(detail(next)) : conflict()
      })
  )
  mcp.registerTool(
    'delete_automation_task',
    {
      description: '删除任务及其运行记录。',
      inputSchema: { taskId },
      annotations: { ...write, destructiveHint: true }
    },
    async (input) =>
      ctx.mutate('delete_automation_task', input.taskId, async () => {
        const task = await find(input.taskId)
        if (!task) return missing()
        const deleted = await transaction((rows) =>
          ctx.isAuthorized() && rows.includes(task) && !busy(task)
            ? { value: true, next: rows.filter((row) => row !== task) }
            : { value: false }
        )
        return deleted ? ctx.result({ taskId: task.taskId, deleted: true }) : conflict()
      })
  )
  mcp.registerTool(
    'run_automation_task',
    {
      description: '立即执行已启用任务，遵守并发、冷却、超时和重试限制。',
      inputSchema: { taskId },
      annotations: { ...write, openWorldHint: true, idempotentHint: false }
    },
    async (input) =>
      ctx.mutate('run_automation_task', input.taskId, async () => {
        const task = await find(input.taskId)
        if (!task) return missing()
        if (!ctx.isAuthorized() || !authorized(task)) return denied()
        const run = await execute(task, true)
        if (!ctx.isAuthorized() || !authorized(task)) return denied()
        if (!run) return ctx.fail('任务已停用、正在运行、处于冷却期或并发已满。')
        return run.status === 'success'
          ? ctx.result({ taskId: task.taskId, run })
          : ctx.fail('任务执行失败，请查看任务日志。')
      })
  )
  for (const tool of ['get_automation_history', 'get_automation_logs'] as const) {
    const logs = tool === 'get_automation_logs'
    mcp.registerTool(
      tool,
      {
        description: logs
          ? '查看任务执行时间、尝试次数与状态。'
          : '查看任务最近十次执行结果，当前权限不足时隐藏结果。',
        annotations: read,
        inputSchema: { taskId, limit: z.number().int().min(1).max(10).default(10) }
      },
      async (input) =>
        query(async () => {
          const task = await find(input.taskId)
          if (!task) return
          const history = task.history.slice(0, input.limit)
          const records = history.map(({ result, ...entry }) =>
            logs || !authorized(task) ? entry : { ...entry, result }
          )
          return logs ? { logs: records } : { history: records }
        })
    )
  }
}
