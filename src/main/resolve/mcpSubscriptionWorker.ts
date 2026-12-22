import { parentPort, workerData } from 'node:worker_threads'
import { parseYaml } from '../utils/yaml'
import { safeName, counts } from './mcpLabels'

function region(name: string) {
  const flag = name.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u)?.[0]
  return flag
    ? Array.from(flag, (char) => String.fromCharCode(char.codePointAt(0)! - 0x1f1e6 + 65)).join('')
    : 'unknown'
}

export function analyzeSource(source: string) {
  const config = parseYaml<Record<string, unknown>>(source)
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error('配置格式无效')
  const list = Array.isArray(config.proxies) ? config.proxies : []
  const providers = config['proxy-providers']
  const providerCount =
    providers && typeof providers === 'object' ? Object.keys(providers).length : 0
  const names = new Map<string, string>()
  const duplicateNames = new Set<string>()
  const endpoints = new Map<string, number[]>()
  let invalid = 0
  const regions: string[] = [],
    protocols: string[] = []
  for (const [index, item] of list.entries()) {
    const { name, type, server, port } = item ?? {}
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      typeof type !== 'string' ||
      !/^[a-z0-9-]{1,32}$/i.test(type)
    ) {
      invalid++
      continue
    }
    const protocol = type.toLowerCase()
    const endpoint = JSON.stringify([
      protocol,
      typeof server === 'string' ? server.toLowerCase() : null,
      typeof port === 'number' || typeof port === 'string' ? String(port) : null
    ])
    if (names.has(name)) duplicateNames.add(name)
    names.set(name, endpoint)
    protocols.push(protocol)
    regions.push(region(name))
    if (typeof server === 'string' && server) {
      const positions = endpoints.get(endpoint) ?? []
      positions.push(index)
      endpoints.set(endpoint, positions)
    } else if (!['direct', 'reject', 'dns', 'wireguard'].includes(protocol)) invalid++
  }
  const shared = [...endpoints.values()].filter((rows) => rows.length > 1)
  const groupList = Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : []
  const groupNames = new Set(groupList.map((row) => row?.name))
  const missing = new Set<string>()
  for (const group of groupList) {
    if (!Array.isArray(group?.proxies)) continue
    for (const member of group.proxies) {
      if (
        typeof member === 'string' &&
        !names.has(member) &&
        !groupNames.has(member) &&
        !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL'].includes(member)
      )
        missing.add(member)
    }
  }
  return {
    names,
    summary: {
      staticNodes: list.length,
      providerCount,
      groups: groupList.length,
      invalid,
      duplicateNameCount: duplicateNames.size,
      duplicateNames: [...duplicateNames].slice(0, 50).map(safeName),
      sharedEndpointCount: shared.length,
      sharedEndpointIndexes: shared.slice(0, 50).map((rows) => rows.slice(0, 50)),
      unresolvedMembers: [...missing].slice(0, 50).map(safeName),
      unresolvedCount: missing.size,
      protocols: counts(protocols),
      regionsByFlag: counts(regions),
      scope:
        '源配置静态节点，地区来自名称旗帜。相同协议和地址端口可能属于不同账户。当前配置仅按同名运行节点关联健康状态。动态提供者或覆写可补充引用。'
    }
  }
}

parentPort?.postMessage(analyzeSource(workerData))
