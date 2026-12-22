import { open } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mainWindow } from '..'
import { getOverride, getOverrideConfig, setOverrideConfig } from '../config/override'
import { getProfileConfig, setProfileConfig } from '../config/profile'
import { getOverrideTrace } from '../core/factory'
import { restartCoreChecked } from '../core/manager'
import { overridePath } from '../utils/dirs'
import type { ManagementContext } from './mcpManagement'
import { contentHash, profileSourceHash } from './mcpOverridesTrace'
import { safeName } from './mcpRuleSet'
import { compareOverrides, inspectOverride } from './mcpOverridePreview'
import { registerResources } from './mcpResources'
import { readHistory, writeHistory } from './mcpConfigStore'

const id = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/)
const selection = { profileId: id.optional() }
const mutation = z.object({
  ...selection,
  scope: z.enum(['global', 'profile']),
  expectedVersion: z.string().regex(/^[0-9a-f]{64}$/)
})
const read = { readOnlyHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: true }
const stale = '覆写或订阅已变更，请重新调用 list_overrides。'

function orders(items: OverrideItem[], profile?: ProfileItem) {
  const globalOrder = items.filter((item) => item.global).map((item) => item.id)
  const available = new Set(items.filter((item) => !item.global).map((item) => item.id))
  const profileOrder = [...new Set(profile?.override?.filter((key) => available.has(key)))]
  return { globalOrder, profileOrder, effectiveOrder: [...globalOrder, ...profileOrder] }
}

async function state(requested?: string) {
  const [config, profiles] = await Promise.all([getOverrideConfig(), getProfileConfig()])
  const current = profiles.current || 'default'
  const profileId = requested ?? current
  const profile = profiles.items.find((entry) => entry.id === profileId)
  if (profileId !== 'default' && !profile) throw new Error('订阅不存在')
  const items = config.items ?? []
  const metadata = (
    nextItems = config.items,
    nextOrder: string[] | null = profile?.override ?? null
  ) =>
    JSON.stringify([
      profiles.current,
      profileId,
      nextItems,
      profiles.items.map((entry) => [
        entry.id,
        profileSourceHash(entry),
        entry === profile ? nextOrder : entry.override
      ])
    ])
  const initial = metadata()
  const files = new Map<string, { hash: string; bytes: number }>()
  for (const item of items) {
    if (!id.safeParse(item.id).success || files.has(item.id) || !['js', 'yaml'].includes(item.ext))
      throw new Error('覆写标识或类型无效')
    const content = await getOverride(item.id, item.ext)
    files.set(item.id, { hash: contentHash(content), bytes: Buffer.byteLength(content) })
  }
  if (
    (await getOverrideConfig()) !== config ||
    (await getProfileConfig()) !== profiles ||
    initial !== metadata()
  )
    throw new Error(stale)
  const version = contentHash(initial + JSON.stringify([...files]))
  const versionFor = (nextItems: OverrideItem[], order: string[] | null) =>
    contentHash(
      metadata(nextItems, order) + JSON.stringify(nextItems.map(({ id }) => [id, files.get(id)]))
    )
  const order = orders(items, profile)
  const summary = { profileId, current: profileId === current, version, ...order }
  const verify = async (expectedConfig: OverrideConfig, expectedVersion: string) => {
    // Read in reverse so edits to earlier files during the first pass are seen last.
    for (const item of items.slice().reverse()) {
      if (contentHash(await getOverride(item.id, item.ext)) !== files.get(item.id)?.hash)
        throw new Error(stale)
    }
    if (
      (await getOverrideConfig()) !== expectedConfig ||
      (await getProfileConfig()) !== profiles ||
      profiles.items.find((entry) => entry.id === profileId) !== profile ||
      versionFor(expectedConfig.items, profile?.override ?? null) !== expectedVersion
    )
      throw new Error(stale)
  }
  return { config, profiles, profile, items, files, summary, versionFor, verify }
}
type State = Awaited<ReturnType<typeof state>>

function describe(data: State, item: OverrideItem) {
  const { id, name, ext, type, updated, global = false } = item
  return {
    id,
    name: safeName(name),
    ext,
    type,
    updated,
    global,
    bytes: data.files.get(id)?.bytes,
    profileEnabled: data.summary.profileOrder.includes(id),
    enabled: data.summary.effectiveOrder.includes(id)
  }
}

// Script output is arbitrary text, including multiline credentials. Only report
// known lifecycle markers and levels. Bound reads even for runaway script logs.
async function logTail(key: string, limit: number) {
  const file = await open(overridePath(key, 'log'), 'r').catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!file) return { entries: [], truncated: false }
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - 65536)
    const { buffer, bytesRead } = await file.read(
      Buffer.alloc(size - start),
      0,
      size - start,
      start
    )
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    if (start) lines.shift()
    const entries = lines.flatMap((line) => {
      const level = /^\[(info|error|log|debug|exception)\] /.exec(line)?.[1]
      if (!level) return []
      const event =
        line === '[info] 开始执行脚本'
          ? 'started'
          : line === '[info] 脚本执行成功'
            ? 'succeeded'
            : level === 'exception'
              ? 'failed'
              : 'redacted'
      return [{ level, event }]
    })
    return { entries: entries.slice(-limit), truncated: start > 0 || entries.length > limit }
  } finally {
    await file.close()
  }
}

function impact(data: State, key: string) {
  const trace = getOverrideTrace()
  const stage = trace?.stages.find((entry) => entry.id === key)
  const current =
    trace?.profileId === data.summary.profileId &&
    isDeepStrictEqual(
      trace.stages.map((entry) => entry.id),
      data.summary.effectiveOrder
    ) &&
    trace.stages.every((entry) => data.files.get(entry.id)?.hash === entry.hash)
  if (!data.summary.current || !current || !stage)
    return { id: key, available: false, reason: '当前生成记录中没有匹配的覆写阶段。' }
  return {
    id: key,
    available: true,
    generatedAt: trace.generatedAt,
    failed: stage.failed,
    impact: stage.impact,
    controlled: trace.controlled
  }
}

function source(data: State, key: string) {
  const item = data.items.find((entry) => entry.id === key)
  const file = data.files.get(key)
  if (!item || !file) throw new Error()
  return { id: key, ext: item.ext, hash: file.hash }
}

type Undo = {
  profileId: string
  scope: 'global' | 'profile'
  flags: Pick<OverrideItem, 'id' | 'global'>[]
  order?: string[]
  version: string
}
// Store only order and flags. A different file, subscription link or active profile invalidates undo.
const history: Undo[] = []
const historyFile = '.mcp-override-undo'
let loading: Promise<void> | undefined
function loadUndo() {
  return (loading ??= readHistory<Undo[]>(historyFile).then((entries) => {
    if (Array.isArray(entries)) history.push(...entries.slice(-50))
  }))
}
function undoFor(data: State) {
  return history.findLast((entry) => entry.version === data.summary.version)
}

const toggle = z.object({ id, enabled: z.boolean() }).strict()
export const batchOverridesSchema = { ...mutation.shape, changes: z.array(toggle).min(1).max(100) }
type Change = z.infer<typeof mutation> &
  (
    | z.infer<typeof toggle>
    | { changes: z.infer<typeof toggle>[] }
    | { order: string[] }
    | { undo: Undo }
  )

export async function change(ctx: ManagementContext, input: Change) {
  await loadUndo()
  const data = await state(input.profileId)
  const { summary, items, profile, config, profiles } = data
  if (summary.version !== input.expectedVersion) return ctx.fail(stale)
  const global = input.scope === 'global'
  if (!global && (!profile || profile.id === 'default')) return ctx.fail('请选择已有订阅。')
  const original = global ? summary.globalOrder : summary.profileOrder
  let nextItems = items
  const previous = profile?.override
  const bindings = previous ?? []
  let nextOrder = bindings
  const undo = 'undo' in input ? input.undo : undefined
  if ('undo' in input) {
    if (input.undo !== undoFor(data)) return ctx.fail(stale)
    if (global) {
      const byId = new Map(items.map((item) => [item.id, item]))
      nextItems = input.undo.flags.map(({ id, global }) => {
        const item = { ...byId.get(id)! }
        if (global === undefined) delete item.global
        else item.global = global
        return item
      })
    } else nextOrder = input.undo.order ?? []
  } else if ('order' in input) {
    if (!isDeepStrictEqual([...original].sort(), [...input.order].sort()))
      return ctx.fail('order 必须恰好包含该作用域全部已启用的覆写 ID。')
    if (global) {
      const byId = new Map(items.map((item) => [item.id, item]))
      let index = 0
      nextItems = items.map((item) => (item.global ? byId.get(input.order[index++])! : item))
    } else {
      // Global and missing overrides retain their slots until they become visible again.
      const replacements = new Map(original.map((key, index) => [key, input.order[index]]))
      nextOrder = bindings.map((key) => replacements.get(key) ?? key)
    }
  } else {
    const toggles = 'changes' in input ? input.changes : [input]
    const byId = new Map(items.map((item) => [item.id, item]))
    const selected = new Map<string, boolean>()
    for (const [index, { id, enabled }] of toggles.entries()) {
      const item = byId.get(id)
      if (selected.has(id)) return ctx.fail(`第 ${index + 1} 项覆写 ID 重复。`)
      if (!item) return ctx.fail(`第 ${index + 1} 项覆写不存在。`)
      if (!global && item.global) return ctx.fail(`第 ${index + 1} 项需在全局范围调整。`)
      if (enabled && !data.files.get(id)?.bytes)
        return ctx.fail(`第 ${index + 1} 项覆写文件为空或不存在。`)
      selected.set(id, enabled)
    }
    if (global)
      nextItems = items.map((item) =>
        selected.has(item.id) ? { ...item, global: selected.get(item.id)! } : item
      )
    else {
      nextOrder = bindings.filter((key) => selected.get(key) !== false)
      const existing = new Set(nextOrder)
      for (const [key, enabled] of selected) if (enabled && !existing.has(key)) nextOrder.push(key)
    }
  }
  if (
    global
      ? isDeepStrictEqual(orders(nextItems).globalOrder, original)
      : isDeepStrictEqual(bindings, nextOrder)
  )
    return ctx.result({ changed: false, restarted: false })
  const removeOrder = !global && !!undo && !undo.order
  const checkpoint: Undo = {
    profileId: summary.profileId,
    scope: input.scope,
    flags: global ? items.map(({ id, global }) => ({ id, global })) : [],
    order: global ? undefined : previous?.slice(),
    version: data.versionFor(
      nextItems,
      global ? (previous ?? null) : removeOrder ? null : nextOrder
    )
  }
  const current = profiles.current
  const active = profiles.items.find((entry) => entry.id === profiles.current)
  const before = orders(items, active).effectiveOrder
  const after = orders(
    nextItems,
    !global && active && profile === active ? { ...active, override: nextOrder } : active
  ).effectiveOrder
  const restart = !isDeepStrictEqual(before, after)
  if (restart && !ctx.enabled('restart_core'))
    return ctx.fail('当前覆写变更需重启内核，请先开启内核管理权限。')
  const updated = { ...config, items: structuredClone(nextItems) }
  const profileSource = profileSourceHash(profile)
  const writtenOrder = removeOrder ? undefined : nextOrder.slice()
  const ownsChange = async () => {
    if (global)
      return (await getOverrideConfig()) === updated && isDeepStrictEqual(updated.items, nextItems)
    const latest = await getProfileConfig()
    return (
      latest === profiles &&
      latest.items.find((entry) => entry.id === profile?.id) === profile &&
      profileSourceHash(profile) === profileSource &&
      profile?.override === writtenOrder &&
      (removeOrder || isDeepStrictEqual(writtenOrder, nextOrder))
    )
  }
  const save = async (rollback: boolean) => {
    if (global) {
      await setOverrideConfig(rollback ? config : updated)
    } else if (profile) {
      if (rollback ? !previous : removeOrder) delete profile.override
      else profile.override = rollback ? previous : writtenOrder
      await setProfileConfig(profiles)
    }
  }
  try {
    await data.verify(config, summary.version)
  } catch {
    return ctx.fail(stale)
  }
  if (!ctx.isAuthorized()) return ctx.fail('授权已变更，请重新连接。')
  let attempted = false
  try {
    await save(false)
    if (!ctx.isAuthorized() || profiles.current !== current || !(await ownsChange()))
      throw new Error()
    if (restart) {
      attempted = true
      if (!(await restartCoreChecked())) throw new Error()
      const trace = getOverrideTrace()
      if (
        !trace ||
        trace.profileId !== (current || 'default') ||
        !isDeepStrictEqual(
          trace.stages.map((stage) => stage.id),
          after
        ) ||
        trace.stages.some((stage) => stage.failed || stage.hash !== data.files.get(stage.id)?.hash)
      )
        throw new Error()
    }
    await data.verify(global ? updated : config, checkpoint.version)
    if (!(await ownsChange()) || !ctx.isAuthorized()) throw new Error()
    if (undo) history.splice(history.indexOf(undo), 1)
    else {
      history.push(checkpoint)
      if (history.length > 50) history.shift()
    }
    const persisted = await writeHistory(historyFile, history)
    return ctx.result({ changed: true, restarted: restart, version: checkpoint.version, persisted })
  } catch {
    try {
      if (!(await ownsChange())) return ctx.fail(stale)
      await save(true)
      if (attempted && !(await restartCoreChecked())) return ctx.fail('已还原设置，内核恢复失败。')
      return ctx.fail('覆写保存或应用失败，已还原。')
    } catch {
      return ctx.fail('覆写应用及恢复失败，请检查本机配置和内核状态。')
    }
  } finally {
    if (mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send(global ? 'overrideConfigUpdated' : 'profileConfigUpdated')
  }
}

export function registerOverrides(mcp: McpServer, ctx: ManagementContext): void {
  registerResources(mcp, ctx)
  async function query(
    profileId: string | undefined,
    run: (data: State) => Promise<Record<string, unknown>> | Record<string, unknown>
  ) {
    try {
      await loadUndo()
      const result = await run(await state(profileId))
      return ctx.isAuthorized() ? ctx.result(result) : ctx.fail('授权已变更，请重新连接。')
    } catch {
      return ctx.fail('请检查订阅、覆写 ID 和本机覆写文件。')
    }
  }
  if (ctx.enabled('list_overrides'))
    mcp.registerTool(
      'list_overrides',
      {
        description: '查看指定订阅（默认当前）的全局、订阅和实际执行顺序及写入版本。',
        inputSchema: selection,
        annotations: read
      },
      async ({ profileId }) =>
        query(profileId, (data) => ({
          ...data.summary,
          rollbackScope: undoFor(data)?.scope ?? null,
          items: data.items.map((item) => describe(data, item))
        }))
    )
  if (ctx.enabled('get_override_detail'))
    mcp.registerTool(
      'get_override_detail',
      {
        description: '查看覆写元数据和订阅关联，隐藏地址及源码。',
        inputSchema: { ...selection, id },
        annotations: read
      },
      async ({ profileId, id }) =>
        query(profileId, (data) => {
          const item = data.items.find((item) => item.id === id)
          if (!item) throw new Error()
          return {
            ...data.summary,
            item: describe(data, item),
            linkedProfiles: data.profiles.items
              .filter((profile) => profile.override?.includes(id))
              .map((profile) => profile.id)
          }
        })
    )
  if (ctx.enabled('get_override_logs'))
    mcp.registerTool(
      'get_override_logs',
      {
        description: '查看最近脚本日志级别和执行状态，隐藏自由文本。',
        inputSchema: { id, limit: z.number().int().min(1).max(200).default(50) },
        annotations: read
      },
      async ({ id, limit }) =>
        query(undefined, async (data) => {
          if (!data.items.some((item) => item.id === id && item.ext === 'js')) throw new Error()
          return { id, ...(await logTail(id, limit)) }
        })
    )
  if (ctx.enabled('get_override_impact'))
    mcp.registerTool(
      'get_override_impact',
      {
        description:
          '查看最近生成时本覆写对规则、节点、组和 DNS 的影响，controlled 为后续应用设置阶段。',
        inputSchema: { ...selection, id },
        annotations: read
      },
      async ({ profileId, id }) => query(profileId, (data) => impact(data, id))
    )
  if (ctx.enabled('validate_override'))
    mcp.registerTool(
      'validate_override',
      {
        description: '检查已有覆写的 YAML 映射或 JS 语法，不执行脚本。',
        inputSchema: { ...selection, id },
        annotations: read
      },
      async ({ profileId, id }) =>
        query(profileId, async (data) => {
          const { valid, check } = await inspectOverride(source(data, id))
          return { id, version: data.summary.version, valid, check }
        })
    )
  if (ctx.enabled('preview_override'))
    mcp.registerTool(
      'preview_override',
      {
        description: '在原始订阅副本上单独合并指定 YAML，JS 仅返回匹配的历史阶段摘要。',
        inputSchema: { ...selection, id },
        annotations: read
      },
      async ({ profileId, id }) =>
        query(profileId, async (data) => {
          const item = source(data, id)
          const result =
            item.ext === 'js'
              ? { mode: 'previousGeneration', ...impact(data, id) }
              : { mode: 'isolated', ...(await compareOverrides(data.summary.profileId, item)) }
          return { version: data.summary.version, ...result }
        })
    )
  if (ctx.enabled('compare_override_results'))
    mcp.registerTool(
      'compare_override_results',
      {
        description:
          '对比同一原始订阅分别应用两个 YAML 覆写后的变化，省略 fromId 时以原始订阅为基准。',
        inputSchema: { ...selection, fromId: id.optional(), toId: id },
        annotations: read
      },
      async ({ profileId, fromId, toId }) =>
        query(profileId, async (data) => ({
          version: data.summary.version,
          ...(await compareOverrides(
            data.summary.profileId,
            source(data, toId),
            fromId ? source(data, fromId) : undefined
          ))
        }))
    )
  if (ctx.enabled('rollback_override'))
    mcp.registerTool(
      'rollback_override',
      {
        description:
          '按 list_overrides 的版本撤销最近匹配的 MCP 启停或排序。保留最近 50 次变更，系统安全存储可用时跨重启保存。',
        inputSchema: { ...selection, expectedVersion: mutation.shape.expectedVersion },
        annotations: write
      },
      async (input) =>
        ctx.mutate('rollback_override', 'override', async () => {
          await loadUndo()
          const undo = history.findLast((entry) => entry.version === input.expectedVersion)
          if (!undo) return ctx.fail('未找到匹配版本的覆写回滚记录。')
          return change(ctx, {
            ...input,
            profileId: input.profileId ?? undo.profileId,
            scope: undo.scope,
            undo
          })
        })
    )
  if (ctx.enabled('set_override_enabled'))
    mcp.registerTool(
      'set_override_enabled',
      {
        description: '按 list_overrides 版本启停已有覆写，当前执行顺序变化时重启内核。',
        inputSchema: { ...mutation.shape, id, enabled: z.boolean() },
        annotations: write
      },
      async (input) => ctx.mutate('set_override_enabled', input.scope, () => change(ctx, input))
    )
  if (ctx.enabled('reorder_overrides'))
    mcp.registerTool(
      'reorder_overrides',
      {
        description:
          '按 list_overrides 版本对 globalOrder 或 profileOrder 全量重排，当前顺序变化时重启内核。',
        inputSchema: { ...mutation.shape, order: z.array(id) },
        annotations: write
      },
      async (input) => ctx.mutate('reorder_overrides', input.scope, () => change(ctx, input))
    )
}
