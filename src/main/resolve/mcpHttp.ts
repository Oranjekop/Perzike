import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { once } from 'node:events'
import http2 from 'node:http2'
import { isIP } from 'node:net'
import tls from 'node:tls'
import { z } from 'zod'
import type { McpAccess } from './mcpAccess'
import { bounded, domainInput, normalizeDomain, publicAddress } from './mcpDns'
import type { ManagementContext } from './mcpManagement'
import {
  parseTarget,
  ProbeTimer,
  proxyPort,
  requestPinned,
  resolveAddress,
  runProbe
} from './mcpProbe'
import { handshake } from './mcpProbeAdvanced'
import { predictRule } from './mcpRules'

type Authorized = ManagementContext['isAuthorized']
type Mode = 'current' | 'direct'

function target(raw: string) {
  const url = raw.length <= 2048 && parseTarget(raw)
  if (!url) return
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!(isIP(host) ? publicAddress(host) : normalizeDomain(host))) return
  return { url, host }
}

type Destination = NonNullable<ReturnType<typeof target>> & { address: string }

function check(timer: ProbeTimer, authorized: Authorized) {
  timer.signal.throwIfAborted()
  if (!authorized()) throw new Error()
}

async function pin(raw: string, timer: ProbeTimer, authorized: Authorized) {
  check(timer, authorized)
  const parsed = target(raw)
  if (!parsed) return
  const address = await bounded(timer.signal, resolveAddress(parsed.host, timer, authorized))
  check(timer, authorized)
  return address ? { ...parsed, address } : undefined
}

async function get(
  destination: Destination,
  mode: Mode,
  timer: ProbeTimer,
  authorized: Authorized,
  observeRoute = false
) {
  check(timer, authorized)
  if (mode === 'current') timer.enter('config')
  const endpoint = mode === 'current' ? await bounded(timer.signal, proxyPort()) : undefined
  check(timer, authorized)
  return requestPinned(destination.url, destination.address, timer, endpoint, undefined, {
    getHeaders: true,
    observeRoute
  })
}

function failure(timer: ProbeTimer, cause: unknown) {
  const timing = timer.report(true)
  const code = (cause as NodeJS.ErrnoException | null)?.code
  const known = [
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'ENETUNREACH',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT'
  ]
  const reasons = {
    config: '检查内核和本地代理端口',
    dns: '检查域名解析和公网地址',
    tcp: '检查 TCP 连通性',
    connect: '检查代理 CONNECT 隧道与分流策略',
    tls: '检查证书、系统时间和 TLS 协商',
    firstByte: '等待服务器首字节失败',
    headers: '响应头异常或超限',
    body: '响应中断'
  }
  return {
    ...timing,
    error: timing.timedOut ? '探测超时' : '请求失败',
    code: code && known.includes(code) ? code : undefined,
    hint: timing.failedStage && reasons[timing.failedStage]
  }
}

async function redirects(
  raw: string,
  mode: Mode,
  limit: number,
  parent: ProbeTimer,
  authorized: Authorized
) {
  const seen = new Set<string>()
  const hops: Record<string, unknown>[] = []
  const signal = parent.partialSignal()
  while (true) {
    const timer = new ProbeTimer(parent.timeoutMs, signal)
    try {
      const parsed = target(raw)
      if (!parsed) return { hops, stop: 'blocked' }
      const { url, host } = parsed
      if (seen.has(url.href)) return { hops, stop: 'loop' }
      seen.add(url.href)
      const destination = await pin(raw, timer, authorized)
      if (!destination) return { hops, stop: 'blocked' }
      const { status, location } = await get(destination, mode, timer, authorized)
      hops.push({ host, protocol: url.protocol, status, ...timer.report() })
      if (![301, 302, 303, 307, 308].includes(status)) return { hops, stop: 'complete' }
      if (!location) return { hops, stop: 'missing_location' }
      if (hops.length > limit) return { hops, stop: 'limit' }
      if (/[\s\\?#\p{Cc}]/u.test(location) || location.length > 2048)
        return { hops, stop: 'blocked' }
      const next = URL.parse(location, url)
      if (!next || (url.protocol === 'https:' && next.protocol !== 'https:'))
        return { hops, stop: 'blocked' }
      raw = next.href
    } catch (error) {
      return { hops, stop: 'failed', ...failure(timer, error) }
    }
  }
}

async function getH2(
  { url, host, address }: Destination,
  timer: ProbeTimer,
  authorized: Authorized
) {
  check(timer, authorized)
  timer.enter('tcp')
  const socket = tls.connect({
    host: address,
    port: 443,
    servername: isIP(host) ? '' : host,
    checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
    rejectUnauthorized: true,
    ALPNProtocols: ['h2']
  })
  socket.once('connect', () => timer.enter('tls'))
  let session: http2.ClientHttp2Session | undefined
  try {
    await once(socket, 'secureConnect', { signal: timer.signal })
    if (socket.alpnProtocol !== 'h2') return { negotiated: false, ...timer.report() }
    check(timer, authorized)
    session = http2.connect(url.origin, {
      createConnection: () => socket,
      maxHeaderListPairs: 64,
      settings: { enablePush: false, maxHeaderListSize: 16384 }
    })
    session.on('error', () => session?.destroy())
    const stream = session.request(
      {
        ':method': 'GET',
        ':authority': url.host,
        ':path': url.pathname,
        'accept-encoding': 'identity'
      },
      { endStream: true }
    )
    timer.enter('firstByte')
    const [headers] = await once(stream, 'response', { signal: timer.signal })
    return { negotiated: true, status: headers[':status'], ...timer.report() }
  } finally {
    session?.destroy()
    socket.destroy()
  }
}

async function compare(
  destination: Destination,
  protocols: boolean,
  parent: ProbeTimer,
  authorized: Authorized
) {
  const preparation = parent.report()
  const signal = parent.partialSignal()
  async function sample(mode: Mode | 'h2') {
    const timer = new ProbeTimer(parent.timeoutMs, signal)
    try {
      if (mode === 'h2') return await getH2(destination, timer, authorized)
      const { status, headers, httpVersion } = await get(destination, mode, timer, authorized)
      return { status, headers, httpVersion, ...timer.report() }
    } catch (error) {
      return failure(timer, error)
    }
  }
  const [direct, other] = await Promise.all([
    sample('direct'),
    sample(protocols ? 'h2' : 'current')
  ])
  const common = { host: destination.host, address: destination.address, preparation }
  if (protocols) return { ...common, http1: direct, http2: other }
  const differences =
    'headers' in direct && 'headers' in other
      ? {
          statusChanged: direct.status !== other.status,
          changedHeaders: ['content-type', 'content-length', 'content-encoding'].filter(
            (key) => direct.headers?.[key] !== other.headers?.[key]
          )
        }
      : null
  return { ...common, direct, current: other, differences }
}

async function prediction(destination: Destination, timer: ProbeTimer, authorized: Authorized) {
  const { host, address, url } = destination
  check(timer, authorized)
  const predicted = bounded(
    timer.signal,
    predictRule({
      domain: isIP(host) ? undefined : host,
      ip: address,
      port: url.protocol === 'https:' ? 443 : 80,
      protocol: 'tcp'
    })
  ).catch(() => ({ status: 'unknown', chain: undefined }))
  const response = await get(destination, 'current', timer, authorized, true)
  const timing = timer.report()
  const [rule, observed] = await Promise.all([
    predicted,
    response.route && bounded(timer.signal, response.route).catch(() => undefined)
  ])
  const chain = rule.status === 'matched' && Array.isArray(rule.chain) ? rule.chain : undefined
  const actual = observed?.chain
  return {
    host,
    address,
    status: response.status,
    prediction: rule,
    observed: observed ?? { source: 'unobserved' },
    sameChain:
      chain?.length && actual?.length
        ? chain.length === actual.length && chain.every((name, i) => name === actual[i])
        : null,
    ...timing
  }
}

function diagnosis(status: number) {
  if (status >= 500) return '服务器或上游网关错误'
  if (status === 429) return '服务器限流'
  if (status === 401 || status === 403) return '访问需要认证或被拒绝'
  if (status >= 400) return '检查请求路径和访问权限'
  if (status >= 300) return '检查重定向目标'
  return '请求成功'
}

export function registerHttp(mcp: McpServer, ctx: ManagementContext, access: McpAccess): void {
  if (!access.permissions.allowNetworkTest) return
  const { isAuthorized, result, fail } = ctx
  const timeoutMs = z.number().int().min(1000).max(15000).default(8000)
  const url = z
    .string()
    .max(2048)
    .refine((raw) => !!target(raw), '仅支持无凭据、查询串或片段的公网 HTTP(S) 默认端口 URL。')
  const mode = z.enum(['current', 'direct']).default('current')
  const annotations = { readOnlyHint: true, openWorldHint: true }
  function run(timeout: number, task: (timer: ProbeTimer) => Promise<Record<string, unknown>>) {
    return runProbe<ReturnType<typeof result> | ReturnType<typeof fail>>(
      timeout,
      isAuthorized,
      async (parent) => {
        const timer = new ProbeTimer(timeout, parent.partialSignal())
        try {
          const data = await task(timer)
          return 'error' in data ? { ...result(data), isError: true } : result(data)
        } catch (error) {
          return { ...result(failure(timer, error)), isError: true }
        }
      },
      (error, timing) => (timing ? { ...result({ error, ...timing }), isError: true } : fail(error))
    )
  }
  mcp.registerTool(
    'get_certificate_chain',
    {
      description: '直连公网域名 443，验证 TLS 并返回可见证书链、指纹及有效期，最多 12 张。',
      annotations,
      inputSchema: { domain: domainInput, timeoutMs }
    },
    (args) => run(args.timeoutMs, (timer) => handshake(args.domain, timer, isAuthorized, 'chain'))
  )
  mcp.registerTool(
    'test_http_redirects',
    {
      description:
        'GET 仅读响应头，每跳校验并固定公网地址，拒绝凭据、查询串、片段及 HTTPS 降级。返回每跳耗时。',
      annotations,
      inputSchema: { url, mode, timeoutMs, maxRedirects: z.number().int().min(0).max(5).default(3) }
    },
    (args) =>
      run(args.timeoutMs, (timer) =>
        redirects(args.url, args.mode, args.maxRedirects, timer, isAuthorized)
      )
  )
  for (const [name, description] of [
    ['compare_http_responses', '比较直连与当前内核按同一公网 IP 请求的状态码及安全响应头。'],
    [
      'compare_http_protocols',
      '直连同一公网 IP，比较 HTTPS 的 HTTP/1.1 与 HTTP/2 实际请求耗时（至响应头）。'
    ],
    [
      'compare_route_predictions',
      '比较域名和 IP 规则预测与当前内核按固定 IP 建连的实际策略链，短连接可能无法观测。'
    ]
  ] as const) {
    mcp.registerTool(
      name,
      {
        description: description + ' GET 仅读响应头。',
        annotations,
        inputSchema: { url, timeoutMs }
      },
      (args) =>
        run(args.timeoutMs, async (timer) => {
          const destination = await pin(args.url, timer, isAuthorized)
          if (!destination) return { error: '目标未通过公网地址校验' }
          if (name === 'compare_route_predictions')
            return prediction(destination, timer, isAuthorized)
          const protocols = name === 'compare_http_protocols'
          if (protocols && destination.url.protocol !== 'https:')
            return { error: '请指定 HTTPS URL。' }
          return compare(destination, protocols, timer, isAuthorized)
        })
    )
  }
  for (const [name, description] of [
    ['test_http_availability', '按预期状态码检查可用性，默认接受 200–399。'],
    ['get_http_timing_breakdown', '返回解析、连接、TLS、首字节及响应头各阶段耗时。'],
    ['diagnose_http_failure', '根据失败阶段、安全错误码和 HTTP 状态码分析原因。']
  ] as const) {
    const expectedStatuses = z.array(z.number().int().min(200).max(599)).min(1).max(16).optional()
    mcp.registerTool(
      name,
      {
        description: description + ' GET 仅读响应头，不跟随重定向。',
        annotations,
        inputSchema: {
          url,
          mode,
          timeoutMs,
          ...(name === 'test_http_availability' ? { expectedStatuses } : {})
        }
      },
      (args) =>
        run(args.timeoutMs, async (timer) => {
          const destination = await pin(args.url, timer, isAuthorized)
          if (!destination) return { error: '目标未通过公网地址校验' }
          const { status, headers } = await get(destination, args.mode, timer, isAuthorized)
          const data = {
            mode: args.mode,
            host: destination.host,
            address: destination.address,
            status,
            headers,
            ...timer.report()
          }
          if (name === 'test_http_availability')
            return {
              ...data,
              available: args.expectedStatuses?.includes(status) ?? (status >= 200 && status < 400)
            }
          if (name === 'diagnose_http_failure') return { ...data, diagnosis: diagnosis(status) }
          return data
        })
    )
  }
}
