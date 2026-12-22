import { createHash } from 'node:crypto'
import { z } from 'zod'
import { getRuntimeConfig } from '../core/factory'
import { safeTrafficLabel as label } from './mcpTraffic'
import { proxyInventory } from './mcpProxySnapshot'

export const proxyName = z.string().min(1).max(512)
export const selector = {
  proxyId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  provider: proxyName.optional()
}
export const namedSelector = { name: proxyName.optional(), ...selector }
export type Selection = { name?: string; provider?: string; proxyId?: string }
export type Entry = {
  provider: string | null
  node: ControllerProxiesDetail | ControllerGroupDetail
}

export function proxyId(provider: string | null, name: string) {
  return createHash('sha256')
    .update(JSON.stringify([provider, name]))
    .digest('hex')
}

export function identity({ provider, node }: Entry) {
  return {
    name: label(node.name),
    provider: provider === null ? null : label(provider),
    proxyId: proxyId(provider, node.name)
  }
}

export class SelectionError extends Error {}

export async function directory() {
  const runtime = await getRuntimeConfig()
  const inventory = await proxyInventory()
  if (runtime !== (await getRuntimeConfig())) throw new SelectionError('配置已切换，请重新查询。')
  const byName = new Map<string, Entry[]>()
  const entries: Entry[] = []
  function add(entry: Entry) {
    const name = entry.node.name
    if (!name) return
    entries.push(entry)
    const list = byName.get(name)
    if (list) list.push(entry)
    else byName.set(name, [entry])
  }
  for (const node of Object.values(inventory.proxies)) {
    if (!inventory.unique.has(node.name)) add({ provider: null, node })
  }
  const providers = new Map(
    Object.entries(inventory.providers ?? {}).filter(([, p]) => p.vehicleType !== 'Compatible')
  )
  for (const [provider, detail] of providers)
    for (const node of detail.proxies ?? []) add({ provider, node })

  let ids: Map<string, Entry[]> | undefined
  function matches(input: Selection) {
    if (!input.name && !input.proxyId) throw new SelectionError('请指定节点名称或 proxyId。')
    if (input.proxyId && !ids) {
      ids = new Map()
      for (const entry of entries) {
        const key = proxyId(entry.provider, entry.node.name)
        const list = ids.get(key)
        if (list) list.push(entry)
        else ids.set(key, [entry])
      }
    }
    const rows = input.proxyId ? ids!.get(input.proxyId) : byName.get(input.name!)
    return (rows ?? []).filter(
      (entry) =>
        (!input.name || input.name === entry.node.name) &&
        (!input.provider || input.provider === entry.provider)
    )
  }
  function resolve(input: Selection) {
    const found = matches(input)
    if (!found.length)
      throw new SelectionError('未找到匹配的节点，请核对名称、provider 和 proxyId。')
    if (found.length > 1)
      throw new SelectionError(
        '节点重名，请提供 provider 或 proxyId。同一提供者内重名时控制器无法区分。'
      )
    return found[0]
  }
  return {
    runtime,
    entries,
    providers,
    byName,
    matches,
    resolve,
    complete: inventory.providers !== null
  }
}

export type Directory = Awaited<ReturnType<typeof directory>>

// The controller lists group members by name only. Check the runtime sources
// before attributing a repeated name to any particular provider.
export function groupMembers(index: Directory, group: ControllerGroupDetail) {
  const names = new Map<string, number>()
  for (const name of group.all) names.set(name, (names.get(name) ?? 0) + 1)
  const runtime = index.runtime
  const groups = (runtime?.['proxy-groups'] ?? []) as {
    name: string
    use?: string[]
    proxies?: string[]
    'include-all'?: boolean
    'include-all-providers'?: boolean
    'include-all-proxies'?: boolean
  }[]
  const config = groups.find((item) => item.name === group.name)
  const used = new Set(config?.use)
  const direct = new Set(config?.proxies)
  const selected = index.entries.filter(({ node, provider }) => {
    if (!names.has(node.name)) return false
    if ((index.byName.get(node.name)?.length ?? 0) === 1) return true
    if (!config) return false
    if (config['include-all']) return true
    if (provider === null) return config['include-all-proxies'] || direct.has(node.name)
    return config['include-all-providers'] || used.has(provider)
  })
  const counts = new Map<string, number>()
  const sources = new Map<string, number>()
  for (const entry of selected) {
    sources.set(entry.node.name, (sources.get(entry.node.name) ?? 0) + 1)
    const id = JSON.stringify([entry.provider, entry.node.name])
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return selected.filter(
    (entry) =>
      sources.get(entry.node.name)! <= names.get(entry.node.name)! &&
      counts.get(JSON.stringify([entry.provider, entry.node.name])) === 1
  )
}
