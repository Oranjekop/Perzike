import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getAppConfig } from '../config'
import { getOverrideConfig } from '../config/override'
import { getProfileConfig } from '../config/profile'
import { getOverrideTrace, getRuntimeConfig } from '../core/factory'
import {
  mihomoConfig,
  mihomoProxyProviders,
  mihomoRuleProviders,
  mihomoUpdateProxyProviders,
  mihomoUpdateRuleProviders,
  mihomoUpgradeGeo
} from '../core/mihomoApi'
import { mihomoProfileWorkDir, mihomoWorkDir } from '../utils/dirs'
import type { ManagementContext } from './mcpManagement'
import { contentHash, profileSourceHash } from './mcpOverridesTrace'
import { safeName } from './mcpRuleSet'

const databases = ['country.mmdb', 'geoip.metadb', 'geoip.dat', 'geosite.dat', 'ASN.mmdb']
const read = { readOnlyHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const stale = '资源或订阅已变更，请重新调用 get_external_resources。'
type RecordEntry = {
  id: string
  kind: 'proxy' | 'rule' | 'geo'
  time: number
  durationMs: number
  success: boolean
}
const history: RecordEntry[] = []

type ProviderKind = 'proxy' | 'rule'

function providerSource(config: MihomoConfig, kind: ProviderKind, name: string) {
  const providers = config?.[kind === 'proxy' ? 'proxy-providers' : 'rule-providers']
  if (!providers || !Object.hasOwn(providers, name)) return null
  const definition = providers[name]
  if (!definition || typeof definition !== 'object') return null
  return contentHash(JSON.stringify(definition))
}

function currentSource(profiles: ProfileConfig) {
  return profileSourceHash(profiles.items.find((item) => item.id === profiles.current))
}

async function inventory() {
  const profiles = await getProfileConfig()
  const { current } = profiles
  const source = currentSource(profiles)
  const trace = getOverrideTrace()
  const [{ diffWorkDir }, config, proxies, rules, runtime, overridesConfig] = await Promise.all([
    getAppConfig(),
    mihomoConfig(),
    mihomoProxyProviders(),
    mihomoRuleProviders(),
    getRuntimeConfig(),
    getOverrideConfig()
  ])
  const directory = diffWorkDir ? mihomoProfileWorkDir(current) : mihomoWorkDir()
  const files = await Promise.all(
    databases.map(async (name) => {
      try {
        const info = await stat(path.join(directory, name))
        return { name, bytes: info.size, updatedAt: info.mtimeMs }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return { name, bytes: null, updatedAt: null }
      }
    })
  )
  const latest = await getProfileConfig()
  if (
    latest.current !== current ||
    currentSource(latest) !== source ||
    getOverrideTrace() !== trace
  )
    throw new Error(stale)
  const bound = new Set(latest.items.find((item) => item.id === current)?.override)
  const overrides = (overridesConfig.items ?? []).map((item) => ({
    id: safeName(item.id),
    name: safeName(item.name),
    type: item.type,
    ext: item.ext,
    updated: item.updated,
    global: !!item.global,
    enabled: !!item.global || bound.has(item.id),
    updatable: false
  }))
  const geo = {
    files,
    geodataMode: config['geodata-mode'],
    autoUpdate: config['geo-auto-update'],
    intervalHours: config['geo-update-interval']
  }
  const targets = new Map<string, { kind: ProviderKind; name: string }>()
  function providerId(config: MihomoConfig, kind: ProviderKind, name: string) {
    const digest = providerSource(config, kind, name)
    return digest && contentHash(JSON.stringify([current, source, kind, name, digest]))
  }
  function providers(
    kind: 'proxy' | 'rule',
    entries: Record<string, ControllerProxyProviderDetail | ControllerRuleProviderDetail>
  ) {
    return Object.keys(entries)
      .sort()
      .flatMap((name) => {
        const entry = entries[name]
        if (entry.vehicleType === 'Compatible') return []
        const resolved = providerId(runtime, kind, name)
        const id = resolved ?? contentHash(JSON.stringify([current, kind, name]))
        const updatable =
          !!resolved &&
          trace?.profileId === (current || 'default') &&
          entry.vehicleType === 'HTTP' &&
          entry.name === name &&
          !!name &&
          name !== '.' &&
          name !== '..'
        if (updatable) targets.set(id, { kind, name })
        const updated = Date.parse(entry.updatedAt ?? '')
        return [
          {
            id,
            kind,
            name: safeName(name),
            vehicle: safeName(entry.vehicleType),
            count: 'ruleCount' in entry ? entry.ruleCount : (entry.proxies?.length ?? 0),
            updatedAt: Number.isFinite(updated) ? updated : null,
            updatable
          }
        ]
      })
  }
  const items = [...providers('proxy', proxies.providers), ...providers('rule', rules.providers)]
  // Provider refreshes change counts and timestamps without changing their source.
  const version = contentHash(
    JSON.stringify([
      current,
      source,
      trace?.generation,
      trace?.generatedAt,
      directory,
      config['geox-url'],
      geo,
      items.map(({ id, vehicle, updatable }) => [id, vehicle, updatable]),
      overrides
    ])
  )
  async function matches(id: string) {
    const { kind, name } = targets.get(id)!
    const [active, generated] = await Promise.all([getProfileConfig(), getRuntimeConfig()])
    return (
      active.current === current &&
      currentSource(active) === source &&
      getOverrideTrace() === trace &&
      providerId(generated, kind, name) === id
    )
  }
  return { matches, targets, summary: { version, geo, items, overrides } }
}

async function update(id: string, kind: RecordEntry['kind'], run: () => Promise<void>) {
  const time = Date.now()
  let success = false
  try {
    await run()
    success = true
  } catch {
    // Controller errors can contain the full subscription URL.
  }
  const entry = { id, kind, time, durationMs: Date.now() - time, success }
  history.unshift(entry)
  if (history.length > 100) history.pop()
  return entry
}

export function registerResources(mcp: McpServer, ctx: ManagementContext): void {
  if (ctx.enabled('get_external_resources'))
    mcp.registerTool(
      'get_external_resources',
      {
        description:
          '查看代理、规则提供者、Geo 数据库及覆写清单。仅 updatable 为 true 的提供者支持批量更新。时间为毫秒时间戳。',
        inputSchema: {},
        annotations: read
      },
      async () => {
        try {
          const { summary } = await inventory()
          return ctx.isAuthorized() ? ctx.result(summary) : ctx.fail('授权已变更。')
        } catch {
          return ctx.fail('读取外部资源失败，请检查内核和当前订阅。')
        }
      }
    )

  if (ctx.enabled('get_resource_history'))
    mcp.registerTool(
      'get_resource_history',
      {
        description:
          '按时间倒序查看本进程通过批量资源和 Geo 工具发起的最近 100 项更新，可按资源 ID 筛选。',
        inputSchema: {
          id: z.union([hash, z.literal('geo')]).optional(),
          limit: z.number().int().min(1).max(100).default(30)
        },
        annotations: read
      },
      async ({ id, limit }) =>
        ctx.isAuthorized()
          ? ctx.result({ items: history.filter((entry) => !id || entry.id === id).slice(0, limit) })
          : ctx.fail('授权已变更。')
    )

  if (ctx.enabled('update_external_resources'))
    mcp.registerTool(
      'update_external_resources',
      {
        description:
          '按 get_external_resources 的版本和 updatable 项 ID 顺序更新 HTTP 提供者。部分失败可查 get_resource_history。',
        inputSchema: { expectedVersion: hash, ids: z.array(hash).min(1).max(20) },
        annotations: write
      },
      async ({ expectedVersion, ids }) =>
        ctx.mutate('update_external_resources', 'providers', async () => {
          const { summary, matches, targets } = await inventory()
          if (summary.version !== expectedVersion) return ctx.fail(stale)
          if (new Set(ids).size !== ids.length || ids.some((id) => !targets.has(id)))
            return ctx.fail('请选择互不重复且可更新的资源。')
          const items: RecordEntry[] = []
          for (const id of ids) {
            if (!(await matches(id)) || !ctx.isAuthorized())
              return ctx.fail('授权、订阅或资源来源已变更，已停止后续更新，请查看资源历史。')
            const { kind, name } = targets.get(id)!
            const run = kind === 'proxy' ? mihomoUpdateProxyProviders : mihomoUpdateRuleProviders
            items.push(await update(id, kind, () => run(name)))
          }
          const failed = items.filter((entry) => !entry.success)
          if (failed.length)
            return ctx.fail('更新失败的资源 ID 为 ' + failed.map((entry) => entry.id).join(', '))
          return ctx.result({ items })
        })
    )

  if (ctx.enabled('update_geo_database'))
    mcp.registerTool(
      'update_geo_database',
      {
        description:
          '按 get_external_resources 的版本，使用当前内核配置的下载地址更新 Geo 数据库。',
        inputSchema: { expectedVersion: hash },
        annotations: write
      },
      async ({ expectedVersion }) =>
        ctx.mutate('update_geo_database', 'geo', async () => {
          const { summary } = await inventory()
          if (summary.version !== expectedVersion) return ctx.fail(stale)
          if (!ctx.isAuthorized()) return ctx.fail('授权已变更。')
          const item = await update('geo', 'geo', mihomoUpgradeGeo)
          return item.success ? ctx.result(item) : ctx.fail('Geo 数据库更新失败，请检查内核状态。')
        })
    )
}
