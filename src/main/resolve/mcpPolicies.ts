import { setTimeout as delay } from 'node:timers/promises'
import { domainToASCII } from 'node:url'
import { isIP } from 'node:net'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mainWindow } from '..'
import { getProfileConfig } from '../config/profile'
import { dataDir } from '../utils/dirs'
import { getRuntimeConfig } from '../core/factory'
import {
  getAxios,
  mihomoConfig,
  mihomoProxies,
  mihomoProxyProviders,
  mihomoRules,
  mihomoRulesDisable
} from '../core/mihomoApi'
import { stringifyYaml } from '../utils/yaml'
import type { ManagementContext } from './mcpManagement'

const ruleType = z.enum([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'IP-CIDR',
  'IP-CIDR6',
  'PROCESS-NAME',
  'DST-PORT'
])
const label = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^,\p{C}]+$/u)
const annotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
const ttlSeconds = z.number().int().min(1).max(2592000).describe('有效秒数，最长 30 天')
type Lifetime = { expiresAt?: number }
const ruleId = Symbol()
type Rule = Lifetime & {
  [ruleId]: symbol
  type: z.infer<typeof ruleType>
  value: string
  proxy: string
}
type Avoidance = Lifetime & { group: string; node: string; mode: 'hard' }
type Policies = { rules: Rule[]; avoided: Avoidance[] }
type Group = { name: string; type: string; proxies?: string[]; 'exclude-filter'?: string }
let policies: Policies = { rules: [], avoided: [] }

export function clearTemporaryPolicies(): void {
  policies = { rules: [], avoided: [] }
  clearTimeout(expiryTimer)
  resetSoftPolicies()
  selectionsReadyAt = performance.now() + 1000
  retryCleanup()
}

function retryCleanup(): void {
  clearTimeout(recoveryTimer)
  // The controller can answer before cache.db selections have been restored.
  recoveryTimer = setTimeout(() => {
    void recoverPolicyAvoidance().catch(() => {
      // A stopped core will run this cleanup again on the next start.
    })
  }, 1000)
  recoveryTimer.unref()
}

type SoftPolicy = {
  nodes: string[]
  deadlines: Map<string, number>
  pin?: string
  authorized: () => boolean
  base: MihomoConfig
  profile: string
}
const soft = new Map<string, SoftPolicy>()
let timer: NodeJS.Timeout | undefined
let recoveryTimer: NodeJS.Timeout | undefined
let selectionsReadyAt = 0
let generation = 0
let queue = Promise.resolve()

// Management requests already serialize with each other. Include the monitor and cleanup too.
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run)
  queue = result.then(
    () => {},
    () => {}
  )
  return result
}

function avoidedNodes() {
  return [
    ...policies.avoided,
    ...Array.from(soft, ([group, state]) =>
      state.nodes.map((node) => ({
        group,
        node,
        mode: 'soft' as const,
        expiresAt: state.deadlines.get(node),
        fixed: state.pin ?? null
      }))
    ).flat()
  ]
}

export function getAvoidanceSnapshot(): { group: string; node: string; mode: string }[] {
  return avoidedNodes().map(({ group, node, mode }) => ({ group, node, mode }))
}

function resetSoftPolicies(): void {
  generation++
  clearTimeout(timer)
  clearTimeout(recoveryTimer)
  soft.clear()
}

// Mihomo can persist fixed selections in cache.db. Journal only our own selections,
// before PUT, so a crash or a lost controller response can be recovered on startup.
const pinRecord = z.object({ profile: z.string(), group: label, node: z.string().min(1) })
type Pin = z.infer<typeof pinRecord>

async function readPins(): Promise<Pin[]> {
  try {
    const raw = await readFile(join(dataDir(), 'mcp-policy-pins.json'), 'utf8')
    return z.array(pinRecord).parse(JSON.parse(raw))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function savePins(pins: Pin[]): Promise<void> {
  const file = join(dataDir(), 'mcp-policy-pins.json')
  if (!pins.length) return rm(file, { force: true })
  await writeFile(file + '.tmp', JSON.stringify(pins), { mode: 0o600 })
  await rename(file + '.tmp', file)
}

function automatic(
  target?: ControllerGroupDetail | ControllerProxiesDetail
): target is ControllerGroupDetail {
  return !!target && 'all' in target && ['URLTest', 'Fallback'].includes(target.type)
}

async function currentGroup(controller: Awaited<ReturnType<typeof getAxios>>, group: string) {
  const value: ControllerGroupDetail = await controller.get('/proxies/' + encodeURIComponent(group))
  return value
}

async function cleanupPins(epoch: number): Promise<void> {
  const pins = await readPins()
  if (!pins.length) return
  // Explicit recovery may run before the scheduled cleanup and cache.db restore.
  const remaining = selectionsReadyAt - performance.now()
  if (remaining > 0) await delay(remaining)
  if (epoch !== generation) return
  const { current } = await getProfileConfig()
  const pending = pins.filter(
    ({ profile, group, node }) => profile === current && soft.get(group)?.pin !== node
  )
  if (!pending.length) return
  const controller = await getAxios()
  const { proxies } = await mihomoProxies()
  for (const record of pending) {
    const { group, node } = record
    if ((await getProfileConfig()).current !== current || epoch !== generation) return
    if (automatic(proxies[group])) {
      const target = await currentGroup(controller, group)
      if ((await getProfileConfig()).current !== current || epoch !== generation) return
      if (automatic(target) && target.fixed === node) {
        await controller.delete('/proxies/' + encodeURIComponent(group))
        if ((await currentGroup(controller, group)).fixed === node) throw new Error()
        notifyPolicyChange()
      }
    }
    pins.splice(pins.indexOf(record), 1)
    await savePins(pins)
  }
}

// Call after the controller is ready, including after a profile reload.
export function recoverPolicyAvoidance(): Promise<void> {
  const epoch = generation
  return serialized(() => cleanupPins(epoch))
}

export function stopPolicyAvoidance(): Promise<void> {
  resetSoftPolicies()
  const epoch = generation
  return recoverPolicyAvoidance().catch((error) => {
    if (epoch === generation) retryCleanup()
    throw error
  })
}

async function candidates(proxies: ControllerProxies['proxies'], groups: string[]) {
  if (!groups.length) return new Map<string, ControllerGroupDetail | ControllerProxiesDetail>()
  const details = new Map(Object.entries(proxies))
  if (
    groups.some((group) => {
      const target = proxies[group]
      return automatic(target) && target.all.some((name) => !details.has(name))
    })
  ) {
    const { providers } = await mihomoProxyProviders()
    for (const provider of Object.values(providers)) {
      for (const node of provider.proxies ?? []) {
        if (!details.has(node.name)) details.set(node.name, node)
      }
    }
  }
  return details
}

function choose(
  target: ControllerGroupDetail,
  state: SoftPolicy,
  details: Map<string, ControllerGroupDetail | ControllerProxiesDetail>
) {
  if (!state.nodes.some((name) => target.all.includes(name))) return
  if (!state.pin && !state.nodes.includes(target.now)) return
  const health = (name: string) => {
    const node = details.get(name)
    return target.extra?.[name] ?? node?.extra?.[target.testUrl ?? ''] ?? node
  }
  const healthy = (name: string) => !state.nodes.includes(name) && health(name)?.alive === true
  if (state.pin && target.all.includes(state.pin) && healthy(state.pin)) return state.pin
  const available = target.all.filter(healthy)
  if (target.type === 'Fallback') return available[0]
  const delay = (name: string) => health(name)?.history?.at(-1)?.delay || Infinity
  return available.reduce((best, name) => (delay(name) < delay(best) ? name : best), available[0])
}

async function reconcile(
  group: string,
  state: SoftPolicy,
  epoch: number,
  details: Awaited<ReturnType<typeof candidates>>,
  restore?: string | null
) {
  const valid = async () => {
    return (
      (await getRuntimeConfig()) === state.base &&
      (await getProfileConfig()).current === state.profile &&
      epoch === generation &&
      state.authorized()
    )
  }
  if (!(await valid())) throw new Error()
  const target = details.get(group)
  if (!automatic(target) || (target.fixed || undefined) !== state.pin) {
    // A manual pin or an explicit return to automatic mode supersedes this policy.
    return false
  }
  const next = restore === undefined ? choose(target, state, details) : (restore ?? undefined)
  if (next !== state.pin) {
    const controller = await getAxios()
    const path = '/proxies/' + encodeURIComponent(group)
    const original = await readPins()
    const pins = original.filter((pin) => pin.profile !== state.profile || pin.group !== group)
    if (next) {
      await savePins([...original, { profile: state.profile, group, node: next }])
    }
    try {
      const latest = await currentGroup(controller, group)
      if (
        !automatic(latest) ||
        (latest.fixed || undefined) !== state.pin ||
        (restore === undefined
          ? choose(latest, state, details) !== next
          : restore && !latest.all.includes(restore)) ||
        !(await valid())
      )
        throw new Error()
    } catch (error) {
      if (next) await savePins(original)
      throw error
    }
    if (next) await controller.put(path, { name: next })
    else await controller.delete(path)
    const after = await currentGroup(controller, group)
    if ((after.fixed || undefined) !== next || !(await valid())) throw new Error()
    if (!next) await savePins(pins)
    else if (state.pin) await savePins([...pins, { profile: state.profile, group, node: next }])
    notifyPolicyChange()
  }
  if (!(await valid())) throw new Error()
  return { ...state, pin: next }
}

function schedule(): void {
  clearTimeout(timer)
  if (!soft.size) return
  const epoch = generation
  timer = setTimeout(() => {
    void serialized(async () => {
      if (epoch !== generation) return
      for (const [group, state] of soft) {
        if (!state.authorized()) soft.delete(group)
      }
      if (!soft.size) return cleanupPins(epoch)
      const { proxies } = await mihomoProxies()
      const details = await candidates(proxies, [...soft.keys()])
      for (const [group, state] of soft) {
        if (epoch !== generation) return
        try {
          const updated = await reconcile(group, state, epoch, details)
          if (updated) soft.set(group, updated)
          else soft.delete(group)
        } catch {
          soft.delete(group)
        }
      }
      await cleanupPins(epoch)
    })
      .catch(() => {
        if (!soft.size && epoch === generation) retryCleanup()
      })
      .finally(() => {
        if (epoch === generation) schedule()
      })
  }, 15000)
  timer.unref()
}

type Change = {
  group: string
  node: string
  enabled: boolean
  mode?: 'soft' | 'hard'
  ttlSeconds?: number
}

// Only restore selections we actually changed. A different fixed node belongs to the user.
async function rollbackSoft(attempted: Map<string, SoftPolicy>, epoch: number) {
  if (epoch !== generation) return
  const { proxies } = await mihomoProxies()
  const details = await candidates(proxies, [...attempted.keys()])
  const pins = await readPins()
  for (const [group, state] of attempted) {
    if (epoch !== generation) return
    const prior = soft.get(group)
    const target = proxies[group]
    if (!prior || !automatic(target) || prior.pin === (target.fixed || undefined)) continue
    if (
      target.fixed &&
      !pins.some(
        (pin) => pin.profile === state.profile && pin.group === group && pin.node === target.fixed
      )
    ) {
      soft.delete(group)
      continue
    }
    const restored = await reconcile(
      group,
      { ...prior, pin: target.fixed || undefined },
      epoch,
      details,
      prior.pin ?? null
    )
    if (restored) soft.set(group, restored)
  }
  await cleanupPins(epoch)
}

async function changeAvoidance(authorized: () => boolean, changes: Change[], epoch: number) {
  const previous = policies
  const valid = () => epoch === generation && authorized()
  if (!valid()) return '配置或授权已变更。'
  await cleanupPins(epoch)
  const { current } = await getProfileConfig()
  const base = await getRuntimeConfig()
  if (!current || !base) return '当前配置不可用。'
  const { proxies } = await mihomoProxies()
  if (!valid() || policies !== previous) return '配置或授权已变更。'
  const entries = avoidedNodes()
  const avoided = [...previous.avoided]
  const staged = new Map<string, SoftPolicy>()
  const seen = new Set<string>()
  const now = Date.now()
  for (const { group, node, enabled, mode = 'soft', ttlSeconds } of changes) {
    const key = JSON.stringify([group, node])
    if (seen.has(key)) return '批量操作中组和节点不能重复。'
    seen.add(key)
    const existing = entries.find((item) => item.group === group && item.node === node)
    if (!enabled && !existing) continue
    if (enabled && entries.some((item) => item.group === group && item.mode !== mode))
      return '同组请先撤销已有避让，再切换模式。'
    const expiresAt = ttlSeconds ? now + ttlSeconds * 1000 : existing?.expiresAt
    const target = proxies[group]
    if (enabled && !existing && (!target || !('all' in target) || !target.all.includes(node)))
      return '请指定组中已有的节点。'
    if (existing?.mode === 'hard' || (enabled && mode === 'hard')) {
      if (enabled && existing && expiresAt === existing.expiresAt) continue
      if (existing)
        avoided.splice(
          avoided.findIndex((item) => item.group === group && item.node === node),
          1
        )
      if (enabled) {
        if (node.includes(String.fromCharCode(96))) return '硬排除不支持包含反引号的节点。'
        if (
          !target ||
          !('all' in target) ||
          !['URLTest', 'Fallback', 'LoadBalance'].includes(target.type)
        )
          return '请指定自动策略组中已有的节点。'
        if (target.fixed === node) return '该节点已手动固定，请先恢复自动选择。'
        avoided.push({ group, node, mode: 'hard', expiresAt })
      }
      continue
    }
    const prior = soft.get(group)
    if (prior && (prior.base !== base || prior.profile !== current))
      return '配置已变更，请重新查询。'
    if (enabled && !automatic(target))
      return '软避让仅支持 URLTest 和 Fallback，负载均衡组可指定 hard。'
    if (!automatic(target) || (target.fixed || undefined) !== prior?.pin) {
      soft.delete(group)
      await cleanupPins(epoch)
      if (enabled) return '策略组或手动选择已变化，已停止该组软避让。'
      continue
    }
    const state = staged.get(group) ?? {
      nodes: [...(prior?.nodes ?? [])],
      deadlines: new Map(prior?.deadlines),
      pin: prior?.pin,
      profile: current,
      base,
      authorized: prior?.authorized ?? authorized
    }
    if (!enabled) state.nodes = state.nodes.filter((name) => name !== node)
    else if (!existing) state.nodes.push(node)
    if (enabled && expiresAt) state.deadlines.set(node, expiresAt)
    else state.deadlines.delete(node)
    staged.set(group, state)
  }
  const planned = new Map(soft)
  for (const [group, state] of staged) planned.set(group, state)
  if (
    avoided.length + [...planned.values()].reduce((sum, state) => sum + state.nodes.length, 0) >
    50
  )
    return '最多同时避让 50 个节点。'
  for (const group of new Set(changes.filter((item) => item.enabled).map((item) => item.group))) {
    const target = proxies[group]
    const excluded =
      planned.get(group)?.nodes ??
      avoided.filter((item) => item.group === group).map((item) => item.node)
    if (!target || !('all' in target) || !target.all.some((name) => !excluded.includes(name)))
      return '至少保留一个候选节点。'
  }
  const attempted = new Map<string, SoftPolicy>()
  let failure: string | undefined
  try {
    const details = await candidates(proxies, [...staged.keys()])
    for (const [group, state] of staged) {
      attempted.set(group, state)
      const updated = await reconcile(group, state, epoch, details)
      if (!updated) throw new Error()
      staged.set(group, updated)
    }
    if (base !== (await getRuntimeConfig()) || !valid() || previous !== policies) throw new Error()
    if (
      avoided.length !== previous.avoided.length ||
      avoided.some((entry, index) => entry !== previous.avoided[index])
    ) {
      failure = await apply(valid, previous, { ...previous, avoided })
      if (failure) throw new Error()
    }
    if (!valid()) throw new Error()
    for (const [group, state] of staged) {
      if (state.nodes.length) soft.set(group, state)
      else soft.delete(group)
    }
  } catch {
    if (attempted.size) {
      try {
        await rollbackSoft(attempted, epoch)
      } catch {
        retryCleanup()
        return '无法确认软避让已恢复，请核对策略组固定选择。'
      }
    }
    return failure ?? '组状态、配置或授权已变更，请重新查询。'
  } finally {
    if (staged.size) schedule()
  }
  return
}

let expiryTimer: NodeJS.Timeout | undefined

function scheduleExpiry(retry = false): void {
  clearTimeout(expiryTimer)
  const deadline = Math.min(
    ...[...policies.rules, ...avoidedNodes()].map((item) => item.expiresAt ?? Infinity)
  )
  if (!Number.isFinite(deadline)) return
  const delay = Math.min(2147483647, Math.max(retry ? 5000 : 1, deadline - Date.now()))
  expiryTimer = setTimeout(() => {
    void serialized(async () => {
      const now = Date.now()
      const previous = policies
      const rules = previous.rules.filter((rule) => !rule.expiresAt || rule.expiresAt > now)
      const avoided = previous.avoided.filter((item) => !item.expiresAt || item.expiresAt > now)
      const expired = avoidedNodes().filter(
        (item) => item.mode === 'soft' && item.expiresAt && item.expiresAt <= now
      )
      if (expired.length) {
        const error = await changeAvoidance(
          () => true,
          expired.map(({ group, node }) => ({ group, node, enabled: false })),
          generation
        )
        if (error) throw new Error(error)
      }
      if (rules.length !== previous.rules.length || avoided.length !== previous.avoided.length) {
        const error = await apply(() => policies === previous, previous, { rules, avoided })
        if (error) throw new Error(error)
      }
    }).then(
      () => scheduleExpiry(),
      () => scheduleExpiry(true)
    )
  }, delay)
  expiryTimer.unref()
}

function normalizeValue(type: Rule['type'], value: string): string | undefined {
  if (type === 'IP-CIDR' || type === 'IP-CIDR6') {
    const [address, bits, ...rest] = value.split('/')
    const ipv4 = type === 'IP-CIDR'
    if (
      rest.length ||
      !/^\d{1,3}$/.test(bits) ||
      Number(bits) > (ipv4 ? 32 : 128) ||
      isIP(address) !== (ipv4 ? 4 : 6) ||
      address.includes('%')
    )
      return
    return address + '/' + Number(bits)
  }
  if (type === 'DST-PORT')
    return /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535
      ? String(Number(value))
      : undefined
  if (type === 'PROCESS-NAME') return /^[\p{L}\p{N} ._()+-]+$/u.test(value) ? value : undefined
  if (type === 'DOMAIN-KEYWORD')
    return /^[\p{L}\p{N}._-]+$/u.test(value) ? value.toLowerCase() : undefined
  if (!/^[\p{L}\p{N}._-]+$/u.test(value)) return
  const domain = domainToASCII(value).replace(/\.$/, '')
  return domain &&
    domain.length <= 253 &&
    !isIP(domain) &&
    domain.split('.').every((part) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(part))
    ? domain
    : undefined
}

function overlay(base: MihomoConfig, state: Policies) {
  const groups: Group[] = base['proxy-groups'] ?? []
  const rules = state.rules.map(({ type, value, proxy }) => [type, value, proxy].join(','))
  return {
    ...base,
    rules: [...rules, ...(base.rules ?? [])],
    'proxy-groups': groups.map((group) => {
      const nodes = state.avoided
        .filter((entry) => entry.group === group.name)
        .map((entry) => entry.node)
      if (!nodes.length) return group
      const excluded = nodes.map((node) => node.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'))
      const pattern = '^(?:' + excluded.join('|') + ')$'
      return {
        ...group,
        proxies: group.proxies?.filter((name) => !nodes.includes(name)),
        'exclude-filter': [group['exclude-filter'], pattern]
          .filter(Boolean)
          .join(String.fromCharCode(96))
      }
    })
  }
}

export function notifyPolicyChange(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rulesUpdated')
    mainWindow.webContents.send('groupsUpdated')
  }
  ipcMain.emit('updateTrayMenu')
}

// A hot reload resets disabled flags. Translate original indices across prepended rules.
function disabledRules(rules: ControllerRulesDetail[], previous: Policies, next: Policies) {
  const flags: Record<string, boolean> = {}
  for (const rule of rules) {
    if (!rule.extra?.disabled) continue
    const temporary = previous.rules[rule.index]
    const index = temporary
      ? next.rules.findIndex((item) => item[ruleId] === temporary[ruleId])
      : rule.index - previous.rules.length + next.rules.length
    if (index >= 0) flags[index] = true
  }
  return flags
}

async function apply(authorized: () => boolean, previous: Policies, next: Policies) {
  const base = await getRuntimeConfig()
  const [controller, core, { rules }, { proxies }] = await Promise.all([
    getAxios(),
    mihomoConfig(),
    mihomoRules(),
    mihomoProxies()
  ])
  if (
    !base ||
    (base.mode ?? 'rule') !== core.mode ||
    (base.rules?.length ?? 0) + previous.rules.length !== rules.length
  )
    return '当前生成配置与内核状态不一致，请先重载配置。'
  for (const target of Object.values(proxies)) {
    if (!automatic(target) || !target.fixed) continue
    if (!base.profile?.['store-selected']) return '当前配置重载会丢失固定选择，请先解除固定。'
    if (next.avoided.some(({ group, node }) => group === target.name && node === target.fixed))
      return '无法排除手动固定的节点。'
  }
  if (base !== (await getRuntimeConfig()) || !authorized() || policies !== previous)
    return '配置或授权已变更。'
  async function load(state: Policies) {
    const config = overlay(base, state)
    config['log-level'] = core['log-level']
    await controller.put('/configs', { payload: stringifyYaml(config) })
    const disabled = disabledRules(rules, previous, state)
    if (Object.keys(disabled).length) await mihomoRulesDisable(disabled)
  }
  try {
    await load(next)
    const refreshed = await mihomoRules()
    if (refreshed.rules.length !== rules.length + next.rules.length - previous.rules.length)
      throw new Error()
    if (next.avoided.length) {
      const { proxies } = await mihomoProxies()
      for (const { group, node } of next.avoided) {
        const active = proxies[group]
        if (
          !active ||
          !('all' in active) ||
          !active.all.length ||
          active.all.includes(node) ||
          active.now === node
        )
          throw new Error()
      }
    }
    if (base !== (await getRuntimeConfig()) || !authorized() || policies !== previous)
      throw new Error()
  } catch {
    if (base !== (await getRuntimeConfig()) || policies !== previous)
      return '配置已变化，请重新查询当前规则和策略组。'
    try {
      await load(previous)
    } catch {
      return '无法确认临时设置已恢复，请重载配置并核对规则。'
    }
    return '临时设置未生效，已恢复此前配置。'
  }
  policies = next
  notifyPolicyChange()
  scheduleExpiry()
  return
}

const ruleInput = z
  .object({ type: ruleType, value: label, proxy: label, ttlSeconds: ttlSeconds.optional() })
  .strict()
const ruleSchema = {
  action: z.enum(['list', 'add', 'batch_add', 'update', 'remove', 'move', 'clear']),
  type: ruleType.optional(),
  value: label.optional(),
  proxy: label.optional(),
  newType: ruleType.optional(),
  newValue: label.optional(),
  rules: z.array(ruleInput).min(1).max(50).optional(),
  priority: z.number().int().min(1).max(50).describe('从 1 开始，1 最优先').optional(),
  ttlSeconds: ttlSeconds.optional()
}
type RuleRequest = z.infer<z.ZodObject<typeof ruleSchema>>

async function changeRules(ctx: ManagementContext, input: RuleRequest) {
  const { action, type, value, proxy, priority, ttlSeconds } = input
  const previous = policies
  if ((input.newType || input.newValue) && action !== 'update')
    return ctx.fail('仅 update 支持修改匹配条件。')
  let rules = [...previous.rules]
  if (action === 'clear') {
    if (Object.keys(input).some((key) => key !== 'action')) return ctx.fail('清空时仅传 action。')
    rules = []
  } else if (action === 'batch_add' || (action === 'add' && input.rules)) {
    if (!input.rules || type || value || proxy || priority)
      return ctx.fail('请用 rules 提供批量规则，按数组顺序置顶。')
    const { proxies } = await mihomoProxies()
    const added: Rule[] = []
    const now = Date.now()
    for (const item of input.rules) {
      const normalized = normalizeValue(item.type, item.value)
      if (!normalized || !Object.hasOwn(proxies, item.proxy))
        return ctx.fail('规则匹配值或目标策略无效。')
      const matches = (rule: Rule) => rule.type === item.type && rule.value === normalized
      if (added.some(matches)) return ctx.fail('批量规则的类型和匹配值不能重复。')
      const ttl = item.ttlSeconds ?? ttlSeconds
      const existing = rules.find(matches)
      added.push({
        [ruleId]: existing?.[ruleId] ?? Symbol(),
        type: item.type,
        value: normalized,
        proxy: item.proxy,
        expiresAt: ttl ? now + ttl * 1000 : existing?.expiresAt
      })
      rules = rules.filter((rule) => !matches(rule))
    }
    rules.unshift(...added)
  } else {
    if (!type || !value || input.rules) return ctx.fail('请提供规则类型和匹配值。')
    const normalized = normalizeValue(type, value)
    if (!normalized) return ctx.fail('规则匹配值无效。')
    const index = rules.findIndex((rule) => rule.type === type && rule.value === normalized)
    const existing = rules[index]
    if (action === 'remove') {
      if (existing) rules.splice(index, 1)
    } else {
      if (action !== 'add' && !existing) return ctx.fail('未找到临时规则。')
      if (action === 'move' && (!priority || ttlSeconds || proxy))
        return ctx.fail('移动规则请指定 priority。')
      if (action === 'add' && !proxy) return ctx.fail('请指定目标策略。')
      if (proxy && !Object.hasOwn((await mihomoProxies()).proxies, proxy))
        return ctx.fail('找不到目标策略。')
      const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : existing?.expiresAt
      const nextType = input.newType ?? type
      const nextValue = normalizeValue(nextType, input.newValue ?? normalized)
      if (!nextValue) return ctx.fail('规则匹配值无效。')
      if (
        rules.some(
          (item) => item !== existing && item.type === nextType && item.value === nextValue
        )
      )
        return ctx.fail('该匹配条件已存在。')
      const rule = {
        [ruleId]: existing?.[ruleId] ?? Symbol(),
        type: nextType,
        value: nextValue,
        proxy: proxy ?? existing.proxy,
        expiresAt
      }
      const position = priority
        ? priority - 1
        : action === 'add' && existing?.proxy !== proxy
          ? 0
          : index
      if (existing) rules.splice(index, 1)
      if (position > rules.length) return ctx.fail('优先级超出规则数量。')
      rules.splice(position, 0, rule)
    }
  }
  if (rules.length > 50) return ctx.fail('最多同时设置 50 条临时规则。')
  if (JSON.stringify(rules) === JSON.stringify(previous.rules))
    return ctx.result({ changed: false, rules })
  const error = await apply(ctx.isAuthorized, previous, { ...previous, rules })
  return error ? ctx.fail(error) : ctx.result({ changed: true, rules, avoided: avoidedNodes() })
}

const mode = z.enum(['soft', 'hard'])
const pair = z.object({ group: label, node: label }).strict()

export function registerPolicies(mcp: McpServer, ctx: ManagementContext): void {
  if (ctx.enabled('manage_temporary_rule')) {
    mcp.registerTool(
      'manage_temporary_rule',
      {
        description:
          '按 type 和 value 定位临时规则。list 按优先级列出，add 置顶，batch_add 按 rules 顺序置顶，update 可用 newType、newValue、proxy 或 ttlSeconds 修改规则，move 调整 priority，remove 删除，clear 清空。ttlSeconds 到期自动删除，expiresAt 为毫秒时间戳。变更热重载，重启或重载后清除。',
        inputSchema: ruleSchema,
        annotations
      },
      async (input) => {
        if (!ctx.isAuthorized()) return ctx.fail('授权已变更。')
        if (input.action === 'list') return ctx.result({ rules: policies.rules })
        const epoch = generation
        return ctx.mutate('manage_temporary_rule', input.action, () =>
          serialized(async () => {
            if (epoch !== generation || !ctx.isAuthorized()) return ctx.fail('配置或授权已变更。')
            return changeRules(ctx, input)
          })
        )
      }
    )
  }
  if (ctx.enabled('set_policy_avoidance')) {
    mcp.registerTool(
      'set_policy_avoidance',
      {
        description:
          '空参数查询。指定 group 和 node，或 groups 和 node 跨组，或 items 批量指定组和节点。enabled=true 启用，false 撤销。clear=true 清空，可限定 group。默认 soft 在 URLTest/Fallback 优先使用其他健康节点，手动选择优先。hard 热重载排除，也支持 LoadBalance。ttlSeconds 到期撤销，expiresAt 为毫秒时间戳。重启或重载清除。',
        inputSchema: {
          group: label.optional(),
          node: label.optional(),
          groups: z.array(label).min(1).max(50).optional(),
          items: z.array(pair).min(1).max(50).optional(),
          enabled: z.boolean().optional(),
          clear: z.boolean().optional(),
          mode: mode.optional(),
          ttlSeconds: ttlSeconds.optional()
        },
        annotations
      },
      async (input) => {
        if (!ctx.isAuthorized()) return ctx.fail('授权已变更。')
        if (!Object.keys(input).length) return ctx.result({ avoided: avoidedNodes() })
        const { group, node, groups, items, enabled, clear, mode, ttlSeconds } = input
        if (clear && (groups || items || node || enabled !== undefined || mode || ttlSeconds))
          return ctx.fail('清空时仅可指定 group。')
        if (
          !clear &&
          (enabled === undefined ||
            (!enabled && ttlSeconds) ||
            (items ? group || groups || node : !node || Boolean(group) === Boolean(groups)))
        )
          return ctx.fail('请指定一组有效的目标和避让状态。')
        const epoch = generation
        return ctx.mutate(
          'set_policy_avoidance',
          clear ? 'clear' : enabled ? 'enable' : 'disable',
          () =>
            serialized(async () => {
              const before = avoidedNodes()
              const targets = clear
                ? before.filter((item) => !group || item.group === group)
                : (items ?? (groups ?? [group!]).map((group) => ({ group, node: node! })))
              const changes = targets.map(({ group, node }) => ({
                group,
                node,
                enabled: enabled ?? false,
                mode,
                ttlSeconds
              }))
              const error = await changeAvoidance(ctx.isAuthorized, changes, epoch)
              scheduleExpiry()
              if (error) return ctx.fail(error)
              const avoided = avoidedNodes()
              return ctx.result({
                changed: JSON.stringify(before) !== JSON.stringify(avoided),
                avoided
              })
            })
        )
      }
    )
  }
}
