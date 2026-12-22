import { getAppConfig } from '../config'
import { providerPayload } from './mcpProbePolicy'
import { getCurrentProfileItem } from '../config/profile'
import { getOverrideTrace, getRuntimeConfig } from '../core/factory'
import { profileSourceHash, contentHash } from './mcpOverridesTrace'
import {
  identity,
  proxyId,
  SelectionError,
  type Directory,
  type Entry
} from './mcpExternalIdentity'
import { safeTrafficLabel as label } from './mcpTraffic'
import { nodeHealth } from './mcpInsights'

type Page = { offset: number; limit: number }

function providerOf(index: Directory, name: string) {
  const provider = index.providers.get(name)
  if (!provider?.proxies) throw new SelectionError('找不到提供者或节点列表不可用。')
  return provider
}

export function providerHealth(index: Directory, name: string) {
  const provider = providerOf(index, name)
  const nodes = provider.proxies!
  const types = new Map<string, number>()
  let alive = 0,
    failed = 0,
    sampled = 0,
    sum = 0,
    successful = 0,
    samples = 0
  for (const node of nodes) {
    types.set(node.type, (types.get(node.type) ?? 0) + 1)
    const health = nodeHealth(node)
    if (health.alive === true) alive++
    if (health.alive === false) failed++
    if (health.averageMs !== null) {
      sampled++
      sum += health.averageMs
    }
    samples += health.samples
    successful += health.history.filter((row) => row.delayMs !== null).length
  }
  const expire = provider.subscriptionInfo?.Expire
  const updated = Date.parse(provider.updatedAt ?? '')
  return {
    provider: label(name),
    total: nodes.length,
    alive,
    failed,
    unknown: nodes.length - alive - failed,
    protocols: Object.fromEntries(types),
    sampled,
    averageMs: sampled ? Math.round(sum / sampled) : null,
    samples,
    successRate: samples ? successful / samples : null,
    updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
    expired: expire && expire > 0 ? Date.now() >= expire * 1000 : null
  }
}

export function compareProviders(index: Directory, names: string[]) {
  if (new Set(names).size !== names.length) throw new SelectionError('请指定不同的提供者。')
  const providers = names.map((name) => providerHealth(index, name))
  const sets = names.map((name) => new Set(providerOf(index, name).proxies!.map((p) => p.name)))
  const pairs: {
    left: string
    right: string
    commonNames: number
    leftOnly: number
    rightOnly: number
  }[] = []
  for (const [i, left] of sets.entries()) {
    for (let j = i + 1; j < sets.length; j++) {
      const right = sets[j]
      let common = 0
      for (const name of left) if (right.has(name)) common++
      pairs.push({
        left: providers[i].provider,
        right: providers[j].provider,
        commonNames: common,
        leftOnly: left.size - common,
        rightOnly: right.size - common
      })
    }
  }
  return { providers, pairs }
}

export async function duplicates(index: Directory, page: Page) {
  const runtime = index.runtime
  const app = await getAppConfig()
  const byEndpoint = new Map<string, Entry[]>()
  function inspect(entry: Entry, config?: Record<string, unknown> | null) {
    if (!config || typeof config.server !== 'string' || !config.port) return
    const key = JSON.stringify([config.type, config.server.toLowerCase(), String(config.port)])
    const group = byEndpoint.get(key)
    if (group) group.push(entry)
    else byEndpoint.set(key, [entry])
  }
  const direct = new Map<string, Record<string, unknown>>()
  for (const config of (runtime.proxies ?? []) as Record<string, unknown>[])
    direct.set(String(config.name), config)
  for (const entry of index.entries)
    if (entry.provider === null) inspect(entry, direct.get(entry.node.name))
  let incompleteProviders = 0
  let examined = 0
  for (const [provider, detail] of index.providers) {
    if (++examined > 16) {
      incompleteProviders++
      continue
    }
    const rows = await providerPayload(provider, runtime, app.diffWorkDir).catch(() => null)
    if (!rows) {
      incompleteProviders++
      continue
    }
    for (const node of detail.proxies ?? []) inspect({ node, provider }, rows.get(node.name))
  }
  const byId = new Map<string, Entry[]>()
  for (const entry of index.entries) {
    if (
      'all' in entry.node ||
      !entry.node.id ||
      ['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'Dns'].includes(entry.node.type)
    )
      continue
    const key = entry.node.id
    const items = byId.get(key)
    if (items) items.push(entry)
    else byId.set(key, [entry])
  }
  const items: (ReturnType<typeof identity> & {
    reason: string
    groupId: string
    count: number
  })[] = []
  let total = 0
  for (const [reason, groups] of [
    ['name', index.byName],
    ['controllerId', byId],
    ['endpoint', byEndpoint]
  ] as const) {
    for (const group of groups.values()) {
      if (group.length < 2) continue
      for (const entry of group) {
        if (total++ < page.offset || items.length >= page.limit) continue
        items.push({
          reason,
          ...identity(entry),
          groupId: identity(group[0]).proxyId,
          count: group.length
        })
      }
    }
  }
  return { total, items, incompleteProviders }
}

type NodeSnapshot = { name: string; signature: string; endpoint?: string }
type Snapshot = { nodes: Map<string, NodeSnapshot>; at: number }
function sameNode(before?: NodeSnapshot, after?: NodeSnapshot) {
  return (
    before &&
    after &&
    before.signature === after.signature &&
    (!before.endpoint || !after.endpoint || before.endpoint === after.endpoint)
  )
}
const snapshots = new Map<string, { current: Snapshot; previous?: Snapshot }>()

export async function providerChanges(
  index: Directory,
  input: Page & { provider: string },
  client: string,
  authorized: () => boolean
) {
  const { provider, offset, limit } = input
  const source = providerOf(index, provider)
  if (source.proxies!.length > 10000)
    throw new SelectionError('提供者超过 10000 个节点，无法建立内存快照。')
  const profile = await getCurrentProfileItem()
  const runtime = index.runtime
  const key = JSON.stringify([client, profile.id, profileSourceHash(profile), provider])
  const saved = snapshots.get(key)
  const payload = await providerPayload(
    provider,
    runtime,
    (await getAppConfig()).diffWorkDir
  ).catch(() => null)
  const nodes: Snapshot['nodes'] = new Map()
  for (const node of source.proxies!) {
    const id = proxyId(provider, node.name)
    if (nodes.has(id)) throw new SelectionError('提供者内重名，无法逐项比较。')
    const config = payload?.get(node.name)
    const signature = contentHash(
      JSON.stringify([
        node.type,
        node.udp,
        node.xudp,
        node.tfo,
        node.mptcp,
        node.smux,
        node.uot,
        node['dialer-proxy']
      ])
    )
    const endpoint =
      config?.server && config.port
        ? contentHash(JSON.stringify([config.server, config.port]))
        : undefined
    nodes.set(id, { name: label(node.name), signature, endpoint })
  }
  if (runtime !== (await getRuntimeConfig()) || profile.id !== (await getCurrentProfileItem()).id)
    throw new SelectionError('配置已切换，请重新查询。')
  if (!authorized()) throw new Error()
  if (saved !== snapshots.get(key)) throw new SelectionError('节点快照已更新，请重新查询。')
  const changed =
    !saved ||
    saved.current.nodes.size !== nodes.size ||
    Array.from(nodes).some(([id, value]) => !sameNode(saved.current.nodes.get(id), value))
  const state = changed ? { current: { at: Date.now(), nodes }, previous: saved?.current } : saved
  snapshots.delete(key)
  snapshots.set(key, state)
  if (snapshots.size > 16) snapshots.delete(snapshots.keys().next().value!)
  const { current, previous } = state
  const items: { change: string; proxyId: string; name?: string }[] = []
  const counts = { added: 0, removed: 0, changed: 0 }
  let total = 0
  if (previous) {
    for (const id of new Set([...previous.nodes.keys(), ...current.nodes.keys()])) {
      const before = previous.nodes.get(id),
        after = current.nodes.get(id)
      if (sameNode(before, after)) continue
      const change = !before ? 'added' : !after ? 'removed' : 'changed'
      counts[change]++
      if (total++ >= offset && items.length < limit)
        items.push({ change, proxyId: id, name: after?.name ?? before?.name })
    }
  }
  return {
    provider: label(provider),
    baselineOnly: !previous,
    endpointDataAvailable: !!payload,
    from: previous?.at ?? null,
    to: current.at,
    ...counts,
    total,
    items
  }
}

export async function origin(entry: Entry) {
  const profile = await getCurrentProfileItem()
  const trace = getOverrideTrace()
  const available = trace?.profileId === profile.id
  const section = entry.provider === null ? 'proxies' : 'proxy-providers'
  const candidates = available
    ? trace.stages
        .filter(({ impact }) =>
          entry.provider === null
            ? impact.nodes.added || impact.nodes.removed || impact.nodes.reordered
            : impact.proxyProvidersChanged
        )
        .map((stage) => label(stage.id))
    : null
  return {
    ...identity(entry),
    profileId: label(profile.id),
    profileName: label(profile.name),
    profileType: profile.type,
    section,
    possibleOverrides: candidates?.slice(0, 100) ?? null,
    scope: '按运行配置段追踪，无法确认单个节点的覆写归属。'
  }
}
