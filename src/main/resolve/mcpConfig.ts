import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getProfileConfig } from '../config/profile'
import {
  getCurrentProfileStr,
  getOverrideTrace,
  getOverrideProfileStr,
  getRawProfileStr,
  getRuntimeConfig
} from '../core/factory'
import { profilePath } from '../utils/dirs'
import { mihomoConfig, mihomoRules } from '../core/mihomoApi'
import { parseYaml } from '../utils/yaml'
import { entryChanges, sectionName } from './mcpSections'

const profileId = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/)
const section = z.enum(['general', 'dns', 'tun', 'sniffer', 'profile', 'routing'])
type Section = z.infer<typeof section>
type Config = Record<string, unknown>
type Scalar = boolean | number | string | null
type Field = 'boolean' | 'number' | 'count' | string[]

// Runtime summaries only expose these fixed keys and enum literals.
export const fields: Record<Section, Record<string, Field>> = {
  general: {
    mode: ['rule', 'global', 'direct'],
    'log-level': ['info', 'debug', 'warning', 'error', 'silent'],
    'find-process-mode': ['off', 'strict', 'always'],
    ipv6: 'boolean',
    'allow-lan': 'boolean',
    'unified-delay': 'boolean',
    'tcp-concurrent': 'boolean',
    port: 'number',
    'mixed-port': 'number',
    'socks-port': 'number',
    'redir-port': 'number',
    'tproxy-port': 'number'
  },
  dns: {
    enable: 'boolean',
    ipv6: 'boolean',
    'enhanced-mode': ['normal', 'fake-ip', 'redir-host'],
    'respect-rules': 'boolean',
    'prefer-h3': 'boolean',
    'use-hosts': 'boolean',
    'use-system-hosts': 'boolean',
    'fake-ip-filter-mode': ['blacklist', 'whitelist', 'rule'],
    'fake-ip-filter': 'count',
    nameserver: 'count',
    'default-nameserver': 'count',
    'proxy-server-nameserver': 'count',
    'direct-nameserver': 'count',
    'nameserver-policy': 'count',
    fallback: 'count'
  },
  tun: {
    enable: 'boolean',
    stack: ['gvisor', 'mixed', 'system', 'mips'],
    mtu: 'number',
    'auto-route': 'boolean',
    'auto-redirect': 'boolean',
    'strict-route': 'boolean',
    'auto-detect-interface': 'boolean',
    'dns-hijack': 'count',
    'route-address': 'count',
    'route-exclude-address': 'count'
  },
  sniffer: {
    enable: 'boolean',
    'parse-pure-ip': 'boolean',
    'override-destination': 'boolean',
    'force-dns-mapping': 'boolean',
    'force-domain': 'count',
    'skip-domain': 'count',
    sniff: 'count'
  },
  profile: { 'store-selected': 'boolean', 'store-fake-ip': 'boolean' },
  routing: {
    proxies: 'count',
    'proxy-groups': 'count',
    'proxy-providers': 'count',
    rules: 'count',
    'rule-providers': 'count',
    'sub-rules': 'count',
    hosts: 'count',
    listeners: 'count',
    'geox-url': 'count'
  }
}

function isConfig(value: unknown): value is Config {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function nonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function sanitize(value: unknown, field: Field): Scalar {
  if (field === 'boolean') return typeof value === 'boolean' ? value : null
  if (field === 'number') return nonnegative(value)
  if (field === 'count') {
    if (Array.isArray(value)) return value.length
    return isConfig(value) ? Object.keys(value).length : null
  }
  return typeof value === 'string' && field.includes(value) ? value : null
}

export function summarize(config: unknown, sections: Section[]) {
  if (!isConfig(config)) throw new Error('配置不可用')
  const summary: Record<string, Record<string, Scalar>> = {}
  const collections = new Map<string, unknown>()
  for (const name of sections) {
    const source = name === 'general' || name === 'routing' ? config : config[name]
    const values: Record<string, Scalar> = {}
    summary[name] = values
    if (!isConfig(source)) continue
    for (const [key, field] of Object.entries(fields[name])) {
      if (!Object.hasOwn(source, key)) continue
      const value = sanitize(source[key], field)
      if (value === null) continue
      if (field === 'count') {
        values[key + 'Count'] = value
        collections.set(name + '.' + key + 'Count', source[key])
      } else {
        values[key] = value
      }
    }
  }
  return { summary, collections }
}

type Snapshot = ReturnType<typeof summarize>

function differences(before: Snapshot, after: Snapshot) {
  const changes: { field: string; before: Scalar; after: Scalar; contentChanged?: boolean }[] = []
  for (const [name, left] of Object.entries(before.summary)) {
    const right = after.summary[name]
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const field = name + '.' + key
      const previous = left[key] ?? null
      const next = right[key] ?? null
      const oldValue = before.collections.get(field)
      const newValue = after.collections.get(field)
      if (previous !== next || !isDeepStrictEqual(oldValue, newValue)) {
        changes.push({
          field,
          before: previous,
          after: next,
          ...(previous === next ? { contentChanged: true } : {}),
          ...entryChanges(field, oldValue, newValue)
        })
      }
    }
  }
  return changes
}

export function profileChanges(before: unknown, after: unknown) {
  return differences(summarize(before, section.options), summarize(after, section.options))
}

export const originSection = z.enum(['general', ...sectionName.options])

export async function configOrigin(selected: typeof originSection._type, field?: string) {
  const trace = getOverrideTrace()
  const [raw, current, override, runtime] = await Promise.all([
    getRawProfileStr(),
    getCurrentProfileStr(),
    getOverrideProfileStr(),
    getRuntimeConfig()
  ])
  if (!trace || trace !== getOverrideTrace() || !profileId.safeParse(trace.profileId).success)
    throw new Error('生成记录不可用')
  const group = Object.hasOwn(fields, selected) ? (selected as Section) : 'routing'
  const keys = group === 'routing' ? [selected] : Object.keys(fields[group])
  if (field && !keys.includes(field)) throw new Error('字段不可用')
  const stages = [
    snapshot(raw),
    snapshot(current),
    snapshot(override),
    summarize(runtime, section.options)
  ]
  const sources = ['profile', 'parsed', 'override', 'controlled']
  const entries = (field ? [field] : keys).map((key) => {
    const name = fields[group][key] === 'count' ? key + 'Count' : key
    const values = stages.map((stage) => stage.summary[group][name] ?? null)
    const collection = stages.map((stage) => stage.collections.get(group + '.' + name))
    const changes = sources.flatMap((source, index) => {
      if (
        !index ||
        (values[index] === values[index - 1] &&
          isDeepStrictEqual(collection[index], collection[index - 1]))
      )
        return []
      return [{ source, before: values[index - 1], after: values[index] }]
    })
    const value = values.at(-1)
    return {
      field: key,
      value,
      origin: changes.at(-1)?.source ?? (value === null ? null : 'profile'),
      changes
    }
  })
  return {
    profileId: trace.profileId,
    generatedAt: trace.generatedAt,
    section: selected,
    entries: entries.filter((entry) => entry.origin || field)
  }
}

function snapshot(source: string) {
  if (!source?.trim()) throw new Error('缺少配置快照')
  return summarize(parseYaml(source), section.options)
}

export async function compareProfiles(leftId?: string, rightId?: string) {
  if (leftId || rightId) {
    if (!leftId || !rightId) throw new Error('需要两个配置 ID')
    const { items } = await getProfileConfig()
    const ids = new Set(items.map((item) => item.id))
    if (!ids.has(leftId) || !ids.has(rightId)) throw new Error('配置不存在')
    // getProfileStr falls back to an empty default when a saved file is missing.
    const [left, right] = await Promise.all([
      readFile(profilePath(leftId), 'utf8'),
      readFile(profilePath(rightId), 'utf8')
    ])
    return { leftId, rightId, changes: differences(snapshot(left), snapshot(right)) }
  }

  const [raw, current, override, runtime] = await Promise.all([
    getRawProfileStr(),
    getCurrentProfileStr(),
    getOverrideProfileStr(),
    getRuntimeConfig()
  ])
  const original = snapshot(raw)
  const parsed = snapshot(current)
  const overridden = snapshot(override)
  const generated = summarize(runtime, section.options)
  return {
    rawToCurrent: differences(original, parsed),
    currentToOverride: differences(parsed, overridden),
    overrideToRuntime: differences(overridden, generated),
    rawToRuntime: differences(original, generated)
  }
}

function usage(item: ProfileItem, active: boolean) {
  const upload = nonnegative(item.extra?.upload)
  const download = nonnegative(item.extra?.download)
  const total = nonnegative(item.extra?.total)
  const expire = nonnegative(item.extra?.expire)
  const used = upload !== null && download !== null ? nonnegative(upload + download) : null
  return {
    id: profileId.safeParse(item.id).success ? item.id : null,
    active,
    updatedAt: nonnegative(item.updated),
    uploadBytes: upload,
    downloadBytes: download,
    usedBytes: used,
    totalBytes: total,
    remainingBytes: total && used !== null ? Math.max(total - used, 0) : null,
    expiresAt: expire ? nonnegative(expire * 1000) : null
  }
}

export function registerConfig(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean
): void {
  const annotations = { readOnlyHint: true, openWorldHint: false }
  const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
  const expired = () => fail('授权已变更，请重新连接。')
  async function read(load: () => Promise<Record<string, unknown>>) {
    if (!isAuthorized()) return expired()
    try {
      const data = await load()
      return isAuthorized() ? result(data) : expired()
    } catch {
      return fail('配置不可用，请检查配置 ID、文件或运行快照。')
    }
  }

  mcp.registerTool(
    'get_runtime_config',
    {
      description:
        '分段查看最近生成的运行配置。live 单列内核当前通用设置、TUN 或规则计数。仅显示白名单字段，集合仅显示数量。',
      inputSchema: { section: z.enum(['all', ...section.options]).default('all') },
      annotations
    },
    async ({ section: selected }) =>
      read(async () => {
        const sections = selected === 'all' ? section.options : [selected]
        const summary = summarize(await getRuntimeConfig(), sections).summary
        const liveSections = sections.filter((name) => name === 'general' || name === 'tun')
        const [core, routing] = await Promise.all([
          liveSections.length ? mihomoConfig().catch(() => null) : null,
          sections.includes('routing') ? mihomoRules().catch(() => null) : null
        ])
        const live = core ? summarize(core, liveSections).summary : {}
        if (routing)
          live.routing = {
            rulesCount: routing.rules.length,
            disabledCount: routing.rules.filter((rule) => rule.extra?.disabled).length
          }
        return { ...summary, live: Object.keys(live).length ? live : null }
      })
  )
  mcp.registerTool(
    'compare_profiles',
    {
      description:
        '默认比较原始、当前、覆写、运行快照。也可传 leftId 和 rightId 比较源配置。规则、组、节点和 hosts 按位置列出前 20 处脱敏差异，truncated 表示还有差异。',
      inputSchema: { leftId: profileId.optional(), rightId: profileId.optional() },
      annotations
    },
    async ({ leftId, rightId }) => read(() => compareProfiles(leftId, rightId))
  )
  mcp.registerTool(
    'get_subscription_usage',
    {
      description: '分页查看远程订阅上次上报的流量（字节）与时间（Unix 毫秒），可按 ID 筛选。',
      inputSchema: {
        id: profileId.optional(),
        offset: z.number().int().min(0).max(100_000).default(0)
      },
      annotations
    },
    async ({ id, offset }) =>
      read(async () => {
        const { current, items } = await getProfileConfig()
        const profiles = items.filter((item) => item.type === 'remote' && (!id || item.id === id))
        return {
          total: profiles.length,
          profiles: profiles
            .slice(offset, offset + 30)
            .map((item) => usage(item, item.id === current))
        }
      })
  )
}
