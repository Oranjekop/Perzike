import { SelectionError } from './mcpExternalIdentity'
import { policySelector, probeSelected } from './mcpProbePolicy'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { getRuntimeConfig } from '../core/factory'
import { mihomoConfig } from '../core/mihomoApi'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import { deviceTable } from './mcpDeviceTables'
import { domainInput } from './mcpDns'
import { getLinks } from './mcpNetwork'
import { bandwidthProbe, runProbe, type ProbeTimer } from './mcpProbe'
import { benchmark, connectivity, handshake, jitter } from './mcpProbeAdvanced'

async function mtu() {
  const [{ egress, interfaces }, core] = await Promise.all([
    getLinks(),
    mihomoConfig().catch(() => null)
  ])
  const tun = core?.tun.enable ? core.tun.mtu : null
  const links = Array.from(
    new Map(interfaces.map((link) => [link.family + ':' + link.name, link])).values(),
    ({ name, family, mtu }) => ({
      name,
      family,
      mtu,
      belowMinimum: mtu === null ? null : mtu < (family === 'IPv6' ? 1280 : 68),
      tunExceedsLink: tun && mtu && name !== core?.tun.device ? tun > mtu : null
    })
  )
  return {
    tunEnabled: core?.tun.enable ?? null,
    tunMtu: tun,
    links,
    egress: { ipv4: egress.ipv4?.mtu ?? null, ipv6: egress.ipv6?.mtu ?? null }
  }
}

async function routes(family: 4 | 6) {
  const { rows, sampledAt } = await deviceTable('routes', family)
  if (!rows) return { family, sampledAt, available: false }
  const groups = new Map<string, Map<string, (typeof rows)[number]>>()
  for (const row of rows) {
    if (!row.destination || (row.type && row.type !== 'unicast')) continue
    const key = JSON.stringify([row.table, row.destination, row.metric])
    let paths = groups.get(key)
    if (!paths) {
      paths = new Map()
      groups.set(key, paths)
    }
    const path = JSON.stringify([row.interface, row.gateway])
    paths.set(path, row)
  }
  const matches = Array.from(groups.values()).filter((paths) => paths.size > 1)
  return {
    family,
    sampledAt,
    available: true,
    total: matches.length,
    candidates: matches.slice(0, 32).map((paths) => Array.from(paths.values()).slice(0, 8))
  }
}

async function ports() {
  const [config, core, { rows, sampledAt }] = await Promise.all([
    getRuntimeConfig().catch(() => null),
    mihomoConfig().catch(() => null),
    deviceTable('ports')
  ])
  const names = ['mixed-port', 'port', 'socks-port', 'redir-port', 'tproxy-port'] as const
  const targets = new Set<number>()
  for (const name of names) {
    for (const port of [config?.[name], core?.[name]]) {
      if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535)
        targets.add(port)
    }
  }
  return {
    sampledAt,
    configAvailable: !!config,
    coreAvailable: !!core,
    listenersAvailable: !!rows,
    ports: Array.from(targets, (port) => {
      const configured = names.filter((name) => config?.[name] === port)
      const runtime = names.filter((name) => core?.[name] === port)
      const tcpListening = rows?.some((row) => row.protocol === 'tcp' && row.port === port) ?? null
      const udpBound = rows?.some((row) => row.protocol === 'udp' && row.port === port) ?? null
      return {
        port,
        configured,
        runtime,
        tcpListening,
        udpBound,
        duplicate: configured.length > 1 || runtime.length > 1,
        possibleOccupation:
          rows && core
            ? configured.length > 0 &&
              !runtime.length &&
              (tcpListening || (configured.some((name) => name !== 'port') && udpBound))
            : null,
        missingTcpListener: rows && core ? runtime.length > 0 && !tcpListening : null
      }
    })
  }
}

export function registerNetworkAdvanced(
  mcp: McpServer,
  ctx: ManagementContext,
  access: McpAccess
): void {
  const { allowBandwidth, allowNetworkTest, allowDiagnostics } = access.permissions
  const { isAuthorized, result, fail } = ctx
  const timeoutMs = z.number().int().min(1000).max(15000).default(8000)
  const bytes = z.number().int().min(65536).max(4194304).default(1048576)
  const policy = z.string().min(1).max(512)
  const domain = domainInput.default('www.cloudflare.com')
  const annotations = { readOnlyHint: true, openWorldHint: true }
  function probe(timeout: number, task: (timer: ProbeTimer) => Promise<Record<string, unknown>>) {
    return runProbe<ReturnType<typeof result> | ReturnType<typeof fail>>(
      timeout,
      isAuthorized,
      async (timer) => {
        try {
          return result(await task(timer))
        } catch (error) {
          if (error instanceof SelectionError) return fail(error.message)
          throw error
        }
      },
      (error, timing) => (timing ? { ...result({ error, ...timing }), isError: true } : fail(error))
    )
  }
  if (allowBandwidth) {
    mcp.registerTool(
      'test_policy_upload',
      {
        description:
          '按策略当前节点向 speed.cloudflare.com 上传最多 4 MiB 零填充数据，计入响应等待时间。',
        annotations,
        inputSchema: { ...policySelector, bytes, timeoutMs }
      },
      (args) =>
        probe(args.timeoutMs, (timer) =>
          probeSelected(args, (policy) =>
            bandwidthProbe(policy, args.bytes, timer, isAuthorized, true)
          )
        )
    )
    mcp.registerTool(
      'benchmark_network_performance',
      {
        description:
          '按当前内核转发、本机直连顺序，从 speed.cloudflare.com 同一地址各下载最多 4 MiB，按含建连的总耗时计算速率。直连可能受 TUN 影响。',
        annotations,
        inputSchema: { bytes, timeoutMs }
      },
      (args) => probe(args.timeoutMs, (timer) => benchmark(args.bytes, timer, isAuthorized))
    )
  }
  if (allowNetworkTest) {
    mcp.registerTool(
      'test_policy_jitter',
      {
        description:
          '按策略快照串行新建 HTTPS HEAD 连接，返回各次耗时及相邻成功样本的平均绝对差，失败记为 null。',
        annotations,
        inputSchema: { policy, domain, count: z.number().int().min(2).max(8).default(5), timeoutMs }
      },
      (args) =>
        probe(args.timeoutMs, (timer) =>
          jitter(args.policy, args.domain, args.count, timer, isAuthorized)
        )
    )
    for (const [name, description] of [
      ['test_ipv6_connectivity', '本机直连公网域名的 IPv6 地址，验证 HTTPS HEAD 可达性。'],
      [
        'test_dual_stack',
        '分别直连同一公网域名的 IPv4 和 IPv6 地址，比较 HTTPS HEAD 可达性和耗时。'
      ],
      [
        'test_tls_handshake',
        '本机直连公网域名 443 端口，验证证书并返回 TLS 协商耗时、协议和证书摘要。'
      ],
      [
        'test_http_protocol',
        '本机直连公网域名 443 端口，通过 TLS ALPN 协商 h2 或 http/1.1，null 表示未协商。'
      ]
    ] as const) {
      mcp.registerTool(
        name,
        { description, annotations, inputSchema: { domain, timeoutMs } },
        (args) =>
          probe(args.timeoutMs, (timer) =>
            name === 'test_tls_handshake' || name === 'test_http_protocol'
              ? handshake(args.domain, timer, isAuthorized, name === 'test_http_protocol')
              : connectivity(args.domain, name === 'test_dual_stack', timer, isAuthorized)
          )
      )
    }
  }
  if (allowDiagnostics) {
    for (const [name, description, task] of [
      [
        'diagnose_mtu',
        '比较本机接口、默认出口和 TUN 的 MTU，标出低于协议最小值及 TUN 大于接口的情况，仅检查本机配置。',
        mtu
      ],
      [
        'diagnose_route_conflicts',
        '查找同表、同目标前缀、同路由度量或度量未知的多条路径，可能包含正常多路径路由。',
        async () => ({ ipv4: await routes(4), ipv6: await routes(6) })
      ],
      [
        'diagnose_port_conflicts',
        '比对代理配置、运行端口和本机 TCP/UDP 监听，标出重复、疑似占用和缺失监听。监听表无法确定进程归属。',
        ports
      ]
    ] as const) {
      mcp.registerTool(
        name,
        { description, annotations: { ...annotations, openWorldHint: false }, inputSchema: {} },
        async () => {
          if (!isAuthorized()) return fail('授权已失效，请重新连接。')
          try {
            const data = await task()
            return isAuthorized() ? result(data) : fail('授权已失效，请重新连接。')
          } catch {
            return fail('本机网络信息不可用。')
          }
        }
      )
    }
  }
}
