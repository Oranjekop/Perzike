import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getRuntimeConfig } from '../core/factory'
import { mihomoGetConnections, mihomoConfig } from '../core/mihomoApi'
import type { ManagementContext } from './mcpManagement'
import { simulationHistory } from './mcpConnections'
import { failures, hypotheses } from './mcpIncidentEvidence'
import { deviceTraffic, safeTrafficLabel } from './mcpTraffic'
import { deviceTable } from './mcpDeviceTables'
import type { McpAccess } from './mcpAccess'
import { aliases, aliasSchema, deviceChanges, identities, ip, saveAlias } from './mcpDeviceIdentity'

const annotations = { readOnlyHint: true, openWorldHint: false }
const pagination = {
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(50).default(20)
}
const device = z
  .string()
  .trim()
  .max(45)
  .refine((value) => !!ip(value), '请输入来源 IP。')
  .transform((value) => ip(value))
const scope =
  '按来源 IP 区分，NAT 或本机代理可能合并多个设备。当日流量仅含授权期间采样，首次可能包含已有累计值。'
const ports = ['mixed-port', 'port', 'socks-port', 'redir-port', 'tproxy-port'] as const
const portValue = z.number().int().min(0).max(65535).nullable().catch(null)

function connection({
  id,
  metadata,
  chains,
  rule,
  upload,
  download,
  start
}: ControllerConnectionDetail) {
  const host = metadata.sniffHost || metadata.host
  return {
    id: /^[\w-]{1,128}$/.test(id) ? id : null,
    host: /^[\p{L}\p{N}._-]{1,253}$/u.test(host) ? host : null,
    destinationIP: ip(metadata.destinationIP) || null,
    destinationPort: /^\d{1,5}$/.test(metadata.destinationPort)
      ? Number(metadata.destinationPort)
      : null,
    network: ['tcp', 'udp'].includes(metadata.network) ? metadata.network : null,
    process: safeTrafficLabel(metadata.process?.split(/[\\/]/).pop() ?? ''),
    strategy: safeTrafficLabel(chains?.[0]),
    node: safeTrafficLabel(chains?.[0]) || null,
    policyGroup: chains?.length > 1 ? safeTrafficLabel(chains.at(-1) ?? '') || null : null,
    rule: safeTrafficLabel(rule),
    upload: Number.isFinite(upload) ? upload : null,
    download: Number.isFinite(download) ? download : null,
    start: typeof start === 'string' && /^[\dT:.Z+-]{1,40}$/.test(start) ? start : null
  }
}

async function activeConnections() {
  const snapshot = await mihomoGetConnections().catch(() => null)
  if (!snapshot) return null
  const entries = snapshot.connections ?? []
  const byDevice = new Map<string, ControllerConnectionDetail[]>()
  for (const item of entries.slice(0, 10000)) {
    const key = ip(item?.metadata?.sourceIP)
    if (!key) continue
    const group = byDevice.get(key) ?? []
    group.push(item)
    byDevice.set(key, group)
  }
  return { byDevice, sampledAt: Date.now(), truncated: entries.length > 10000 }
}

async function devices(owner: string | null, filter?: string) {
  const [active, names] = await Promise.all([activeConnections(), owner ? aliases(owner) : null])
  const { rows, ...sampling } = deviceTraffic()
  const totals = new Map<
    string,
    { firstSeen: number; lastUsed: number; upload: number; download: number; connections: number }
  >()
  for (const row of rows) {
    const key = ip(row.device)
    if (!key || (filter && key !== filter)) continue
    const total = totals.get(key) ?? {
      firstSeen: row.firstSeen,
      lastUsed: row.lastUsed,
      upload: 0,
      download: 0,
      connections: 0
    }
    total.firstSeen = Math.min(total.firstSeen, row.firstSeen)
    total.lastUsed = Math.max(total.lastUsed, row.lastUsed)
    total.upload += row.upload
    total.download += row.download
    total.connections += row.connections
    totals.set(key, total)
  }
  const lastSeen = new Map<string, number>()
  for (const sample of simulationHistory(2000) ?? []) {
    const key = ip(sample.sourceIP)
    if (key && !lastSeen.has(key)) lastSeen.set(key, sample.lastSeen)
  }
  const addresses = new Set([
    ...totals.keys(),
    ...lastSeen.keys(),
    ...(active?.byDevice.keys() ?? [])
  ])
  const items = [...addresses]
    .filter((key) => !filter || key === filter)
    .map((device) => ({
      device,
      alias: names?.get(device) ?? null,
      lastConnectionSample: lastSeen.get(device) ?? null,
      traffic: totals.get(device) ?? null,
      activeConnections:
        active && !active.truncated ? (active.byDevice.get(device)?.length ?? 0) : null
    }))
  items.sort(
    (a, b) =>
      (b.traffic?.lastUsed ?? 0) - (a.traffic?.lastUsed ?? 0) || a.device.localeCompare(b.device)
  )
  return {
    sampling,
    coreAvailable: !!active,
    sampledAt: active?.sampledAt ?? null,
    connectionsTruncated: active?.truncated ?? null,
    items
  }
}

function tunInfo(tun?: MihomoTunConfig) {
  if (!tun) return null
  const flag = (value?: boolean) => (typeof value === 'boolean' ? value : null)
  return {
    enabled: flag(tun.enable),
    device: safeTrafficLabel(tun.device ?? '') || null,
    stack: safeTrafficLabel(tun.stack ?? '') || null,
    mtu: Number.isInteger(tun.mtu) ? tun.mtu : null,
    autoRoute: flag(tun['auto-route']),
    autoRedirect: flag(tun['auto-redirect']),
    strictRoute: flag(tun['strict-route']),
    autoDetectInterface: flag(tun['auto-detect-interface']),
    dnsHijackCount: Array.isArray(tun['dns-hijack']) ? tun['dns-hijack'].length : null
  }
}

async function tunStatus() {
  const [config, core] = await Promise.all([
    getRuntimeConfig().catch(() => null),
    mihomoConfig().catch(() => null)
  ])
  const runtime = tunInfo(core?.tun)
  const name = runtime?.device
  const interfaces = name ? networkInterfaces() : null
  const addresses = interfaces && name && Object.hasOwn(interfaces, name) ? interfaces[name] : null
  return {
    configured: tunInfo(config?.tun),
    runtime,
    coreAvailable: !!core,
    interfaceAddresses: name ? (addresses ?? []).slice(0, 16).map((item) => item.address) : null
  }
}

async function portStatus(port?: number) {
  const [config, core, { rows, sampledAt }] = await Promise.all([
    getRuntimeConfig().catch(() => null),
    mihomoConfig().catch(() => null),
    deviceTable('ports')
  ])
  const configured = ports.map((name) => ({
    name,
    configured: portValue.parse(config?.[name] ?? null),
    runtime: portValue.parse(core?.[name] ?? null)
  }))
  const targets = port
    ? [port]
    : [
        ...new Set(
          configured
            .flatMap((item) => [item.configured, item.runtime])
            .filter((n): n is number => !!n)
        )
      ]
  return {
    configured,
    coreAvailable: !!core,
    sampledAt,
    available: !!rows,
    ports: targets.map((port) => ({
      port,
      tcpListening: rows?.some((row) => row.port === port && row.protocol === 'tcp') ?? null,
      udpBound: rows?.some((row) => row.port === port && row.protocol === 'udp') ?? null
    }))
  }
}

function deviceDiagnosis(address: string) {
  const evidence = failures({ limit: 20 }, (payload) => {
    // Mihomo 在箭头左侧记录来源端点，右侧或错误详情中的 IP 不能用于归属。
    const text = payload.slice(0, 2048)
    const source =
      /(?:^|\s)(?:\[([\da-f:.]+)\]|([\d.]+))(?::\d{1,5})?(?:\([^)]*\))?\s+(?:--?>|→)\s/i.exec(
        text
      ) ??
      /(?:^|\s)(?:source(?:IP)?|src(?:IP)?)\s*[:=]\s*(?:\[([\da-f:.]+)\](?::\d{1,5})?|([\d.]+)(?::\d{1,5})?|([\da-f:.]+))(?=$|[\s,;])/i.exec(
        text
      )
    return !!source && ip(source[1] ?? source[2] ?? source[3]) === address
  })
  const candidates = hypotheses(evidence)
  return {
    status: candidates.length ? 'hypotheses' : 'insufficient_evidence',
    failures: evidence,
    candidates,
    limitation: !evidence.total
      ? '缓存中缺少可精确归属此来源 IP 的失败记录，无法判断连通性。'
      : !candidates.length
        ? '失败记录不足以判断原因。'
        : '仅反映已记录的失败，无法证明当前端到端可达。'
  }
}

function usage(address: string, dimension: 'host' | 'strategy', offset: number, limit: number) {
  const { rows, ...sampling } = deviceTraffic()
  const groups = new Map<
    string,
    {
      host?: string | null
      strategy?: string | null
      node?: string | null
      policyGroup?: string | null
      upload: number
      download: number
      connections: number
      firstSeen: number
      lastUsed: number
    }
  >()
  for (const row of rows) {
    if (ip(row.device) !== address) continue
    const policyGroup = row.policyGroup || null
    const key = dimension === 'host' ? row.host : JSON.stringify([row.strategy, policyGroup])
    const group = groups.get(key) ?? {
      ...(dimension === 'host'
        ? { host: row.host || null }
        : {
            strategy: row.strategy || null,
            node: row.strategy || null,
            policyGroup
          }),
      upload: 0,
      download: 0,
      connections: 0,
      firstSeen: row.firstSeen,
      lastUsed: row.lastUsed
    }
    group.upload += row.upload
    group.download += row.download
    group.connections += row.connections
    group.firstSeen = Math.min(group.firstSeen, row.firstSeen)
    group.lastUsed = Math.max(group.lastUsed, row.lastUsed)
    groups.set(key, group)
  }
  const items = [...groups.values()].sort((a, b) => b.download + b.upload - a.download - a.upload)
  return {
    device: address,
    sampling,
    total: items.length,
    [dimension === 'host' ? 'destinations' : 'policies']: items.slice(offset, offset + limit)
  }
}

export function registerDevices(mcp: McpServer, ctx: ManagementContext, access: McpAccess): void {
  async function read(run: () => Promise<Record<string, unknown>>) {
    if (!ctx.isAuthorized()) return ctx.fail('授权已变更。')
    try {
      const data = await run()
      return ctx.isAuthorized() ? ctx.result(data) : ctx.fail('授权已变更。')
    } catch {
      return ctx.fail('无法读取本机诊断数据。')
    }
  }
  if (ctx.enabled('set_device_alias'))
    mcp.registerTool(
      'set_device_alias',
      {
        description: '按来源 IP 持久保存当前客户端的设备备注，空字符串清除，最多 1000 条。',
        inputSchema: { device, alias: aliasSchema },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async ({ device, alias }) =>
        ctx.mutate('set_device_alias', device, async () => {
          if (!ctx.isAuthorized()) return ctx.fail('授权已变更。')
          try {
            await saveAlias(access.id, device, alias, ctx.isAuthorized)
            return ctx.isAuthorized()
              ? ctx.result({ device, alias: alias || null })
              : ctx.fail('授权已变更。')
          } catch {
            return ctx.fail('无法保存设备备注，请检查授权、存储空间和备注数量。')
          }
        })
    )
  if (ctx.enabled('get_device_identity'))
    mcp.registerTool(
      'get_device_identity',
      {
        description:
          '读取来源 IP、本机接口或邻居缓存 MAC、本机名或 hosts 映射及当前客户端备注，未知为 null。',
        inputSchema: { device },
        annotations
      },
      async ({ device }) =>
        read(async () => {
          const [info, names] = await Promise.all([
            identities(new Set([isIP(device)])),
            aliases(access.id)
          ])
          return {
            device,
            ip: device,
            mac: info.lookup(device),
            hostname: await info.name(device),
            alias: names.get(device) ?? null,
            neighborsAvailable: info.available
          }
        })
    )
  for (const [tool, dimension, title] of [
    ['get_device_policy_usage', 'strategy', '实际节点与策略组组合'],
    ['get_device_destinations', 'host', '目标主机或 IP']
  ] as const) {
    if (ctx.enabled(tool))
      mcp.registerTool(
        tool,
        {
          description: '按' + title + '汇总设备当日流量与连接次数，按总字节降序。' + scope,
          inputSchema: { device, ...pagination },
          annotations
        },
        async ({ device, offset, limit }) =>
          read(async () => usage(device, dimension, offset, limit))
      )
  }
  if (ctx.enabled('get_device_network_path'))
    mcp.registerTool(
      'get_device_network_path',
      {
        description:
          '查看设备当前连接的入口、规则、策略链和目标，链顺序与内核一致。最多检查 10000 条连接。',
        inputSchema: { device, ...pagination },
        annotations
      },
      async ({ device, offset, limit }) =>
        read(async () => {
          const active = await activeConnections()
          const entries = active?.byDevice.get(device) ?? []
          return {
            device,
            available: !!active,
            truncated: active?.truncated ?? null,
            total: active ? entries.length : null,
            paths: active
              ? entries.slice(offset, offset + limit).map((item) => {
                  const { id, host, destinationIP, destinationPort, network, rule } =
                    connection(item)
                  return {
                    id,
                    host,
                    destinationIP,
                    destinationPort,
                    network,
                    rule,
                    inbound: safeTrafficLabel(item.metadata.inboundName) || null,
                    inboundIP: ip(item.metadata.inboundIP) || null,
                    chains: (item.chains ?? []).slice(0, 32).map(safeTrafficLabel)
                  }
                })
              : null
          }
        })
    )
  for (const tool of ['get_device_activity', 'diagnose_device_connectivity'] as const) {
    const diagnose = tool === 'diagnose_device_connectivity'
    if (ctx.enabled(tool))
      mcp.registerTool(
        tool,
        {
          description:
            (diagnose
              ? '按来源 IP 关联缓存失败日志并分类，结合连接、邻居缓存与采样查看活动迹象。'
              : '查看当日首次、末次流量采样及近期连接活动时间，单位毫秒。') + scope,
          inputSchema: { device },
          annotations
        },
        async ({ device }) =>
          read(async () => {
            const [{ items, ...info }, identity] = await Promise.all([
              devices(null, device),
              diagnose ? identities(new Set([isIP(device)])) : null
            ])
            const item = items[0]
            const activeConnections =
              item?.activeConnections ??
              (info.coreAvailable && !info.connectionsTruncated ? 0 : null)
            const lastSeen =
              Math.max(
                activeConnections ? (info.sampledAt ?? 0) : 0,
                item?.lastConnectionSample ?? 0,
                item?.traffic?.lastUsed ?? 0
              ) || null
            const activity = {
              device,
              ...info,
              activeConnections,
              firstTrafficAt: item?.traffic?.firstSeen ?? null,
              lastTrafficAt: item?.traffic?.lastUsed ?? null,
              lastConnectionSample: item?.lastConnectionSample ?? null,
              lastSeen
            }
            if (!identity) return activity
            const mac = identity.lookup(device)
            const status =
              activeConnections === null
                ? 'unknown'
                : activeConnections
                  ? 'active'
                  : lastSeen
                    ? 'previously_observed'
                    : 'no_active_connections'
            return {
              ...activity,
              status,
              diagnosis: deviceDiagnosis(device),
              mac,
              neighborsAvailable: identity.available,
              passive: true
            }
          })
      )
  }
  if (ctx.enabled('detect_device_changes'))
    mcp.registerTool(
      'detect_device_changes',
      {
        description:
          '比较当前客户端两次完整活动连接快照，首次或间隔超过 30 分钟建立基线。唯一 MAC 推断换址，离线仅表示连接消失。offset 大于 0 翻阅上次结果。',
        inputSchema: pagination,
        annotations
      },
      async ({ offset, limit }) =>
        read(async () => {
          if (offset) return deviceChanges(access.id, null, offset, limit)
          const active = await activeConnections()
          if (!active || active.truncated)
            return { available: false, truncated: active?.truncated ?? null, changes: null }
          const addresses = [...active.byDevice.keys()]
          const info = await identities(new Set(addresses.map((address) => isIP(address))))
          if (!ctx.isAuthorized()) throw new Error('授权已变更')
          const snapshot = new Map(addresses.map((address) => [address, info.lookup(address)]))
          return {
            available: true,
            neighborsAvailable: info.available,
            ...deviceChanges(access.id, snapshot, offset, limit)
          }
        })
    )
  if (ctx.enabled('list_devices'))
    mcp.registerTool(
      'list_devices',
      {
        description: '列出当天流量、最近连接采样及当前连接中已观察到的设备。' + scope,
        inputSchema: pagination,
        annotations
      },
      async ({ offset, limit }) =>
        read(async () => {
          const { items, ...info } = await devices(access.id)
          return { ...info, total: items.length, devices: items.slice(offset, offset + limit) }
        })
    )
  if (ctx.enabled('get_device_detail'))
    mcp.registerTool(
      'get_device_detail',
      {
        description:
          '按 device 精确查看设备采样范围、字节数及活动连接数，未观察到返回 null。' + scope,
        inputSchema: { device },
        annotations
      },
      async ({ device }) =>
        read(async () => {
          const { items, ...info } = await devices(access.id, device)
          return { ...info, device: items[0] ?? null }
        })
    )
  if (ctx.enabled('get_device_connections'))
    mcp.registerTool(
      'get_device_connections',
      {
        description: '按来源 IP 精确筛选内核当前活动连接，最多检查前 10000 条。',
        inputSchema: { device, ...pagination },
        annotations
      },
      async ({ device, offset, limit }) =>
        read(async () => {
          const active = await activeConnections()
          const entries = active?.byDevice.get(device) ?? []
          return {
            device,
            available: !!active,
            truncated: active?.truncated ?? null,
            total: active ? entries.length : null,
            connections: active ? entries.slice(offset, offset + limit).map(connection) : null
          }
        })
    )
  if (ctx.enabled('get_device_history'))
    mcp.registerTool(
      'get_device_history',
      {
        description:
          '默认查看最近 30 分钟内的连接采样（全局最多 2000 条），状态以最后快照为准。traffic 按进程、主机、策略、接口组合查看当日活动，时间为毫秒。' +
          scope,
        inputSchema: {
          device,
          view: z.enum(['connections', 'traffic']).default('connections'),
          ...pagination
        },
        annotations
      },
      async ({ device, view, offset, limit }) =>
        read(async () => {
          if (view === 'connections') {
            const samples = simulationHistory(2000)?.filter((item) => ip(item.sourceIP) === device)
            return {
              device,
              view,
              available: !!samples,
              total: samples?.length ?? null,
              history:
                samples?.slice(offset, offset + limit).map((item) => ({
                  id: item.id,
                  status: item.status,
                  lastSeen: item.lastSeen,
                  start: item.start,
                  host: item.host,
                  destinationIP: item.destinationIP,
                  destinationPort: item.destinationPort,
                  process: item.process,
                  network: item.network,
                  rule: item.rule,
                  strategy: item.chains.at(-1) ?? null,
                  node: item.chains.at(-1) ?? null,
                  policyGroup: item.chains.length > 1 ? item.chains[0] : null,
                  upload: item.upload,
                  download: item.download
                })) ?? null
            }
          }
          const { rows, ...sampling } = deviceTraffic()
          const history = rows
            .filter((row) => ip(row.device) === device)
            .sort((a, b) => b.lastUsed - a.lastUsed)
          return {
            device,
            view,
            sampling,
            total: history.length,
            history: history.slice(offset, offset + limit).map((row) => ({
              ...row,
              node: row.strategy || null,
              policyGroup: row.policyGroup || null
            }))
          }
        })
    )
  if (ctx.enabled('get_tun_status'))
    mcp.registerTool(
      'get_tun_status',
      {
        description: '查看生成配置、内核运行中的 TUN 参数及同名本机接口地址，未知为 null。',
        inputSchema: {},
        annotations
      },
      async () => read(tunStatus)
    )
  if (ctx.enabled('get_port_status'))
    mcp.registerTool(
      'get_port_status',
      {
        description:
          '检查本机指定端口或代理配置端口的 TCP 监听和 UDP 绑定，含其他进程，系统快照复用 5 秒。',
        inputSchema: { port: z.number().int().min(1).max(65535).optional() },
        annotations
      },
      async ({ port }) => read(() => portStatus(port))
    )
  for (const [tool, table, title] of [
    ['get_route_table', 'routes', '路由表'],
    ['get_neighbor_table', 'neighbors', 'ARP/NDP 邻居缓存']
  ] as const) {
    if (ctx.enabled(tool))
      mcp.registerTool(
        tool,
        {
          description: '分页查看本机' + title + '，family 为 4 或 6，默认 IPv4，快照复用 5 秒。',
          inputSchema: { family: z.union([z.literal(4), z.literal(6)]).default(4), ...pagination },
          annotations
        },
        async ({ family, offset, limit }) =>
          read(async () => {
            const { rows, sampledAt } = await deviceTable(table, family)
            return {
              family,
              sampledAt,
              available: !!rows,
              total: rows?.length ?? null,
              [table]: rows?.slice(offset, offset + limit) ?? null
            }
          })
      )
  }
}
