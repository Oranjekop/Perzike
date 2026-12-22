import { mihomoProxies, mihomoProxyProviders } from '../core/mihomoApi'

// Provider-only members may be absent from the controller's /proxies response.
export async function runtimeProxies() {
  const { proxies } = await proxyInventory()
  return { proxies }
}

export async function proxyInventory() {
  const [core, providers] = await Promise.all([
    mihomoProxies(),
    mihomoProxyProviders().catch(() => null)
  ])
  const proxies = Object.assign(Object.create(null), core.proxies) as ControllerProxies['proxies']
  const unique = new Map<string, ControllerProxiesDetail | null>()
  for (const entry of Object.values(providers?.providers ?? {})) {
    if (entry.vehicleType === 'Compatible') continue
    for (const node of entry.proxies ?? []) {
      if (!node.name || Object.hasOwn(proxies, node.name)) continue
      unique.set(node.name, unique.has(node.name) ? null : node)
    }
  }
  for (const [name, node] of unique) if (node) proxies[name] = node
  return { proxies, providers: providers?.providers ?? null, unique }
}
