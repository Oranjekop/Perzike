import http from 'node:http'
import https from 'node:https'
import { isIP, type Socket } from 'node:net'
import { recordExit } from './mcpDnsHistory'
import tls, { checkServerIdentity } from 'node:tls'
import {
  bounded,
  publicAddress,
  observedQuery,
  systemLookup,
  domainInput,
  normalizeDomain,
  compareDns,
  diagnoseLeak
} from './mcpDns'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mihomoConfig, mihomoGetConnections } from '../core/mihomoApi'

import { policyPath, withPolicy, type ProxyEndpoint } from './mcpProbePolicy'

let probing = false
let lastProbe = -Infinity

export function parseTarget(raw: string): URL | undefined {
  if (!/^https?:\/\/[^/\\@?#]+(?:\/|$)/i.test(raw) || /[\s\\?#\p{Cc}]/u.test(raw)) return
  const url = URL.parse(raw)
  if (!url || url.username || url.password || url.port) return
  return url
}

type Stage = 'config' | 'dns' | 'tcp' | 'connect' | 'tls' | 'firstByte' | 'headers' | 'body'

export class ProbeTimer {
  // Reserve time for returning partial results before the outer request expires.
  partialSignal() {
    const remaining = this.timeoutMs - this.report().elapsedMs - 100
    return AbortSignal.any([this.signal, AbortSignal.timeout(Math.max(1, remaining))])
  }

  readonly start = performance.now()
  readonly signal: AbortSignal
  private since = this.start
  private stage?: Stage
  private durations: Partial<Record<Stage, number>> = {}

  constructor(
    readonly timeoutMs: number,
    parent?: AbortSignal
  ) {
    const timeout = AbortSignal.timeout(timeoutMs)
    this.signal = parent ? AbortSignal.any([timeout, parent]) : timeout
  }

  enter(stage: Stage): void {
    const now = performance.now()
    if (this.stage) this.durations[this.stage] = Math.round(now - this.since)
    this.since = now
    this.stage = stage
  }

  report(failed = false) {
    const now = performance.now()
    const duration = Math.round(now - this.since)
    const timingsMs = { ...this.durations }
    if (this.stage) timingsMs[this.stage] = duration
    return {
      elapsedMs: Math.round(now - this.start),
      timingsMs,
      ...(failed && {
        failedStage: this.stage,
        failedStageMs: duration,
        timedOut: this.signal.aborted
      })
    }
  }
}

export async function resolveAddress(
  host: string,
  timer: ProbeTimer,
  isAuthorized: () => boolean,
  family?: 4 | 6
) {
  if (isIP(host))
    return publicAddress(host) && (!family || isIP(host) === family) ? host : undefined
  timer.enter('dns')
  let addresses = await systemLookup(host, timer.signal)
  // Never send a synthetic IP to the proxy. Reject mixed private/public responses.
  if (addresses.length && addresses.every((ip) => /^198\.1[89]\./.test(ip))) {
    addresses = []
    for (const type of ['A', 'AAAA']) {
      timer.signal.throwIfAborted()
      if (!isAuthorized()) throw new Error()
      const response = await observedQuery(host, type, timer.signal)
      if (response.Status || response.TC) return
      for (const record of response.Answer) {
        if (record.type === 1 || record.type === 28) addresses.push(record.data)
      }
    }
  }
  return addresses.every(publicAddress)
    ? addresses.find((ip) => !family || isIP(ip) === family)
    : undefined
}

function tunnel(
  address: string,
  port: number,
  endpoint: ProxyEndpoint,
  timer: ProbeTimer
): Promise<Socket> {
  const destination = (isIP(address) === 6 ? '[' + address + ']' : address) + ':' + port
  return new Promise((resolve, reject) => {
    const request = http.request({
      method: 'CONNECT',
      host: '127.0.0.1',
      port: endpoint.port,
      path: destination,
      headers: {
        Host: destination,
        ...(endpoint.authorization && { 'Proxy-Authorization': endpoint.authorization })
      },
      agent: false,
      maxHeaderSize: 16384,
      signal: timer.signal
    })
    request.once('socket', (socket) => socket.once('connect', () => timer.enter('connect')))
    request.once('connect', (response, socket, extra) => {
      if (response.statusCode !== 200 || extra.length || timer.signal.aborted) {
        socket.destroy()
        reject()
      } else resolve(socket)
    })
    request.once('error', reject)
    request.end()
  })
}

async function routeEvidence(sourcePort: number | undefined, address: string, port: number) {
  try {
    const { connections } = await bounded(AbortSignal.timeout(800), mihomoGetConnections())
    const match = connections?.find(
      ({ metadata: m }) =>
        m.sourceIP === '127.0.0.1' &&
        Number(m.sourcePort) === sourcePort &&
        m.destinationIP === address &&
        Number(m.destinationPort) === port
    )
    if (match)
      return {
        source: 'connections',
        rule: match.rule.slice(0, 64),
        chain: match.chains
          .slice(-16)
          .reverse()
          .filter((name) => !/[@/\\?=#]/.test(name))
      }
  } catch {
    /* A short connection may already be closed. */
  }
  return { source: 'unobserved' }
}

// Pin both the TCP and CONNECT destination. Only Host and TLS use the original name.
export async function requestPinned(
  url: URL,
  address: string,
  timer: ProbeTimer,
  endpoint?: ProxyEndpoint,
  echoFamily?: 4 | 6,
  transfer?: number | { uploadBytes: number } | { getHeaders: true; observeRoute: boolean },
  localAddress?: string
) {
  const byteLimit = typeof transfer === 'number' ? transfer : undefined
  const uploadBytes =
    typeof transfer === 'object' && 'uploadBytes' in transfer ? transfer.uploadBytes : undefined
  const getHeaders = typeof transfer === 'object' && 'getHeaders' in transfer ? transfer : undefined
  if (
    uploadBytes &&
    (url.href !== 'https://speed.cloudflare.com/__up' ||
      !Number.isInteger(uploadBytes) ||
      uploadBytes < 1 ||
      uploadBytes > 4194304)
  )
    throw new Error()
  const secure = url.protocol === 'https:'
  const port = secure ? 443 : 80
  const host = url.hostname.replace(/^\[|\]$/g, '')
  timer.enter('tcp')
  const tunnelSocket = endpoint ? await tunnel(address, port, endpoint, timer) : undefined
  if (tunnelSocket) timer.enter(secure ? 'tls' : 'firstByte')
  let evidence: ReturnType<typeof routeEvidence> | undefined
  return new Promise<{
    status: number
    ip?: string
    headers?: Record<string, string>
    redirectDomain?: string
    location?: string
    httpVersion?: string
    tls?: Record<string, unknown>
    bytes?: number
    transferMs?: number
    route?: ReturnType<typeof routeEvidence>
  }>((resolve, reject) => {
    const options: https.RequestOptions = {
      method: uploadBytes ? 'POST' : echoFamily || byteLimit || getHeaders ? 'GET' : 'HEAD',
      hostname: address,
      localAddress,
      port,
      path: url.pathname + url.search,
      headers: {
        Host: url.host,
        Connection: 'close',
        ...(getHeaders && { 'Accept-Encoding': 'identity' }),
        ...(uploadBytes && {
          'Content-Length': uploadBytes,
          'Content-Type': 'application/octet-stream'
        }),
        ...(byteLimit && { Range: 'bytes=0-' + (byteLimit - 1), 'Accept-Encoding': 'identity' })
      },
      servername: isIP(host) ? '' : host,
      ...(secure && getHeaders && { ALPNProtocols: ['http/1.1'] }),
      checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
      rejectUnauthorized: true,
      maxHeaderSize: 16384,
      signal: timer.signal,
      agent: false
    }
    if (tunnelSocket) {
      delete options.agent
      options.createConnection = () =>
        secure
          ? tls.connect({
              socket: tunnelSocket,
              servername: options.servername,
              ...(getHeaders && { ALPNProtocols: ['http/1.1'] }),
              checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
              rejectUnauthorized: true
            })
          : tunnelSocket
    }
    const client = secure ? https : http
    let uploadStart = 0
    const request = client.request(options, (response) => {
      const status = response.statusCode
      if (uploadBytes) {
        response.destroy()
        if (!status || status < 200 || status >= 300 || !uploadStart || !request.writableFinished)
          return reject()
        resolve({
          status,
          bytes: uploadBytes,
          transferMs: Math.max(1, performance.now() - uploadStart)
        })
        return
      }
      if (byteLimit && (status === 200 || status === 206)) {
        timer.enter('body')
        const start = performance.now()
        let bytes = 0
        const finish = () => {
          if (!bytes) return reject()
          resolve({ status, bytes, transferMs: Math.max(1, performance.now() - start) })
        }
        response.on('data', (chunk: Buffer) => {
          bytes += Math.min(chunk.length, byteLimit - bytes)
          if (bytes >= byteLimit) {
            finish()
            response.destroy()
          }
        })
        response.once('error', reject)
        response.once('aborted', reject)
        response.once('end', finish)
        return
      }
      if (getHeaders && status) {
        // Stop at headers even when the server would stream an unbounded body.
        response.destroy()
        const headers: Record<string, string> = {}
        const type = response.headers['content-type']?.split(';')[0].trim()
        const length = response.headers['content-length']
        const encoding = response.headers['content-encoding']
        if (type && /^[\w.+-]{1,32}\/[\w.+-]{1,64}$/.test(type)) headers['content-type'] = type
        if (length && /^\d{1,16}$/.test(length)) headers['content-length'] = length
        if (encoding && /^(?:gzip|br|deflate|identity|zstd)$/i.test(encoding))
          headers['content-encoding'] = encoding
        resolve({
          status,
          headers,
          httpVersion: response.httpVersion,
          location: response.headers.location,
          route: evidence
        })
        return
      }
      if (!echoFamily && !byteLimit && status) {
        const headers: Record<string, string> = {}
        for (const key of [
          'content-type',
          'content-length',
          'date',
          'cache-control',
          'content-encoding',
          'last-modified'
        ]) {
          const value = response.headers[key]
          if (typeof value === 'string') headers[key] = value.slice(0, 256)
        }
        const redirect =
          status >= 300 && status < 400 && response.headers.location
            ? URL.parse(response.headers.location, url)
            : null
        const redirectDomain =
          redirect && ['http:', 'https:'].includes(redirect.protocol)
            ? redirect.hostname
            : undefined
        const socket = response.socket
        const cert = socket instanceof tls.TLSSocket ? socket.getPeerCertificate() : null
        const security =
          socket instanceof tls.TLSSocket && cert
            ? {
                protocol: socket.getProtocol(),
                authorized: socket.authorized,
                subject: cert.subject?.CN,
                issuer: cert.issuer?.CN,
                validFrom: cert.valid_from,
                validTo: cert.valid_to,
                fingerprint256: cert.fingerprint256
              }
            : undefined
        response.destroy()
        resolve({ status, headers, redirectDomain, tls: security, route: evidence })
        return
      }
      if (!echoFamily || status !== 200) {
        response.destroy()
        reject()
        return
      }
      let body = ''
      response.on('data', (chunk: Buffer) => {
        if (body.length + chunk.length > 128) {
          response.destroy()
          reject()
          return
        }
        body += chunk.toString('latin1')
      })
      response.once('error', reject)
      response.once('aborted', reject)
      response.once('end', () => {
        const ip = body.trim()
        if (response.complete && isIP(ip) === echoFamily && publicAddress(ip))
          resolve({ status, ip })
        else reject()
      })
    })
    request.once('socket', (socket) => {
      if (!tunnelSocket) socket.once('connect', () => timer.enter(secure ? 'tls' : 'firstByte'))
      if (secure)
        socket.once('secureConnect', () => {
          if (uploadBytes) {
            timer.enter('body')
            uploadStart = performance.now()
            request.end(Buffer.alloc(uploadBytes))
          } else timer.enter('firstByte')
        })
      socket.prependOnceListener('data', () => timer.enter('headers'))
      if (
        !echoFamily &&
        endpoint &&
        !endpoint.authorization &&
        tunnelSocket &&
        getHeaders?.observeRoute !== false
      ) {
        // The core may defer opening the outbound connection until it has application data.
        const { localPort: sourcePort } = tunnelSocket
        request.once('finish', () => {
          evidence = routeEvidence(sourcePort, address, port)
        })
      }
    })
    request.once('error', reject)
    if (!uploadBytes) request.end()
  })
}

export async function proxyPort() {
  const config = await mihomoConfig()
  const port = config['mixed-port'] || config.port
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error()
  return { port }
}

export async function runProbe<T>(
  timeoutMs: number,
  isAuthorized: () => boolean,
  probe: (timer: ProbeTimer) => Promise<T>,
  failure: (error: string, timing?: ReturnType<ProbeTimer['report']>) => T
): Promise<T> {
  const unauthorized = () => failure('授权已失效，请重新连接。')
  if (!isAuthorized()) return unauthorized()
  if (probing || performance.now() - lastProbe < 5000) return failure('探测限频，请稍后重试。')
  probing = true
  const authorization = new AbortController()
  const timer = new ProbeTimer(timeoutMs, authorization.signal)
  const monitor = setInterval(() => {
    if (!isAuthorized()) authorization.abort()
  }, 100).unref()
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer.signal.addEventListener('abort', () => reject(), { once: true })
    })
    const response = await Promise.race([probe(timer), deadline])
    return isAuthorized() ? response : unauthorized()
  } catch {
    if (!isAuthorized()) return unauthorized()
    return failure(timer.signal.aborted ? '探测超时' : '探测失败', timer.report(true))
  } finally {
    clearInterval(monitor)
    lastProbe = performance.now()
    probing = false
  }
}

export async function diagnoseDns(
  domain: string,
  isAuthorized: () => boolean
): Promise<Record<string, unknown>> {
  const name = normalizeDomain(domain)
  if (!name) return { error: '请输入有效的公网域名。' }
  return runProbe<Record<string, unknown>>(
    8000,
    isAuthorized,
    async (timer) => {
      timer.enter('dns')
      return compareDns(name, timer.partialSignal())
    },
    (error, timing) => ({ error, ...timing })
  )
}

export async function activeSites(timer: ProbeTimer, isAuthorized: () => boolean) {
  const endpoint = await bounded(timer.signal, proxyPort()).catch(() => null)
  return Promise.all(
    [
      { host: 'www.baidu.com' },
      { host: 'www.microsoft.com' },
      { host: 'api.ipify.org', family: 4 as const },
      { host: 'api6.ipify.org', family: 6 as const }
    ].map(async ({ host, family }) => {
      const child = new ProbeTimer(timer.timeoutMs, timer.signal)
      try {
        child.signal.throwIfAborted()
        if (!isAuthorized()) throw new Error()
        const address = await bounded(
          child.signal,
          resolveAddress(host, child, isAuthorized, family)
        )
        if (!address || !isAuthorized() || (!family && !endpoint)) throw new Error()
        child.signal.throwIfAborted()
        const { status } = await requestPinned(
          new URL('https://' + host),
          address,
          child,
          family ? undefined : endpoint!,
          family
        )
        return { host, family, status, ...child.report() }
      } catch {
        return { host, family, error: '探测失败', ...child.report(true) }
      }
    })
  )
}

export async function compareRoutes(
  policies: string[],
  raw: string,
  timer: ProbeTimer,
  authorized: () => boolean,
  family?: 4 | 6,
  localAddress?: string
) {
  const target = parseTarget(raw)
  if (!target) throw new Error()
  const host = target.hostname.replace(/^\[|\]$/g, '')
  if (!isIP(host) && !normalizeDomain(host)) throw new Error()
  const address = await resolveAddress(
    host,
    timer,
    authorized,
    family ?? (localAddress ? (isIP(localAddress) as 4 | 6) : undefined)
  )
  if (!address || !authorized()) throw new Error()
  const port = target.protocol === 'https:' ? 443 : 80
  const results: Record<string, unknown>[] = []
  const signal = timer.partialSignal()
  for (const [index, policy] of policies.entries()) {
    const remaining = timer.timeoutMs - timer.report().elapsedMs - 100
    const budget = Math.max(1, Math.floor(remaining / (policies.length - index)))
    const child = new ProbeTimer(budget, signal)
    child.enter('config')
    try {
      child.signal.throwIfAborted()
      if (!authorized()) throw new Error()
      const path =
        policy === 'DIRECT'
          ? { node: policy, chain: [policy] }
          : await bounded(child.signal, policyPath(policy, true))
      if (!path || !authorized()) throw new Error()
      const response = await withPolicy(
        path.node,
        address,
        port,
        child.signal,
        async (endpoint) => {
          if (!authorized()) throw new Error()
          child.signal.throwIfAborted()
          return requestPinned(target, address, child, endpoint, family, undefined, localAddress)
        }
      )
      results.push({
        policy,
        ...path,
        reachable: true,
        status: response.status,
        ip: response.ip,
        ...child.report()
      })
    } catch {
      results.push({
        policy,
        reachable: false,
        error: child.signal.aborted ? '超时' : '策略不可用或请求失败',
        ...child.report(true)
      })
    }
  }
  return {
    host,
    address,
    results,
    scope:
      '固定公网目标地址，保留 Host 和 SNI。按当前策略快照依次测试，耗时含独立内核启动。DIRECT 可能受 TUN 影响。'
  }
}

export async function bandwidthProbe(
  policy: string,
  bytes: number,
  timer: ProbeTimer,
  isAuthorized: () => boolean,
  upload = false
) {
  const target = new URL(
    upload
      ? 'https://speed.cloudflare.com/__up'
      : 'https://speed.cloudflare.com/__down?bytes=' + bytes
  )
  const address = await resolveAddress(target.hostname, timer, isAuthorized)
  if (!address || !isAuthorized()) throw new Error()
  timer.signal.throwIfAborted()
  timer.enter('config')
  const path = await policyPath(policy, true)
  if (!path || !isAuthorized()) throw new Error()
  return withPolicy(path.node, address, 443, timer.signal, async (endpoint) => {
    if (!isAuthorized()) throw new Error()
    const {
      bytes: transferred,
      transferMs,
      status
    } = await requestPinned(
      target,
      address,
      timer,
      endpoint,
      undefined,
      upload ? { uploadBytes: bytes } : bytes
    )
    if (!transferred || !transferMs) throw new Error()
    return {
      ...path,
      host: target.hostname,
      address,
      status,
      byteLimit: bytes,
      bytes: transferred,
      transferMs: Math.round(transferMs),
      mbps: Number(((transferred * 8) / transferMs / 1000).toFixed(2)),
      ...timer.report(),
      scope: upload
        ? '按策略当前节点快照上传零填充数据，计时从 TLS 协商结束到收到成功响应头。'
        : '按策略当前节点快照下载，速率仅计响应体接收时间，短样本受缓冲影响。'
    }
  })
}

export function registerProbe(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean
): void {
  const timeout = z.number().int().min(500).max(15000).default(8000)
  const annotations = { readOnlyHint: true, openWorldHint: true }
  const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
  const unauthorized = () => fail('授权已失效，请重新连接。')

  function run(
    timeoutMs: number,
    probe: (timer: ProbeTimer) => Promise<ReturnType<typeof result>>
  ) {
    return runProbe(timeoutMs, isAuthorized, probe, (error, timing) =>
      timing ? { ...result({ error, ...timing }), isError: true } : fail(error)
    )
  }

  mcp.registerTool(
    'test_url',
    {
      description:
        'HEAD 测试公网 HTTP(S) 默认端口，无凭据、查询串或片段，不跟随重定向。current 经当前内核按 IP 建连，域名规则可能不同；direct 本机直连，可能受 TUN 影响；node 按独立内核中的节点快照测试，保留域名 Host 和 SNI。返回安全响应头、TLS、分流证据和各次耗时。',
      inputSchema: {
        timeoutMs: timeout,
        url: z.string().max(2048),
        mode: z.enum(['current', 'direct', 'node']).default('current'),
        node: z.string().min(1).max(512).optional(),
        count: z.number().int().min(1).max(3).default(1)
      },
      annotations
    },
    async ({ url, mode, node, timeoutMs, count = 1 }) =>
      run(timeoutMs, async (timer) => {
        const target = parseTarget(url)
        if (!target) return fail('仅支持无凭据、查询串或片段的公网 HTTP(S) 默认端口 URL。')
        const host = target.hostname.replace(/^\[|\]$/g, '')
        if (!isIP(host) && !normalizeDomain(host)) return fail('请指定公网目标。')
        if (mode !== 'node' && node !== undefined) return fail('仅 node 模式可指定节点。')
        if (mode === 'node' && (!node || node === '.' || node === '..')) return fail('请指定节点。')
        const address = await resolveAddress(host, timer, isAuthorized)
        timer.signal.throwIfAborted()
        if (!address) return fail('目标未通过公网地址校验')
        if (!isAuthorized()) return unauthorized()
        timer.enter('config')
        const path = node ? await policyPath(node, false) : null
        if (node && !path) return fail('找不到指定节点或节点类型不支持。')
        const current = mode === 'current' ? await proxyPort() : undefined
        timer.signal.throwIfAborted()
        if (!isAuthorized()) return unauthorized()
        const prepare = timer.report()
        const sample = async (endpoint?: ProxyEndpoint) => {
          const samples: (ReturnType<ProbeTimer['report']> & Record<string, unknown>)[] = []
          for (let i = 0; i < count; i++) {
            timer.signal.throwIfAborted()
            if (!isAuthorized()) return unauthorized()
            const child = new ProbeTimer(timeoutMs, timer.partialSignal())
            try {
              const response = await requestPinned(target, address, child, endpoint)
              const timing = child.report()
              samples.push({
                ...response,
                ...timing,
                route: path
                  ? { source: 'isolated-policy', ...path }
                  : mode === 'direct'
                    ? { source: 'local-socket' }
                    : await response.route
              })
            } catch {
              samples.push({
                error: child.signal.aborted ? '请求超时' : '请求失败',
                ...child.report(true)
              })
              if (child.signal.aborted) break
            }
          }
          const first = samples.find((s) => 'status' in s)
          const failure = samples[0]
          const data = result({
            mode,
            node,
            address,
            ...(first ?? failure),
            ...timer.report(),
            timingsMs: { ...prepare.timingsMs, ...(first ?? failure).timingsMs },
            delayMs: first?.elapsedMs,
            samples,
            timingScope:
              '固定公网 IP，保留域名 Host 和 SNI。总耗时含前置解析、配置及所有请求，顶层分段展示准备和首次成功请求，单次耗时见 samples。按 IP 分流可能与域名规则不同，本机直连可能经过 TUN。'
          })
          return first ? data : { ...data, isError: true }
        }
        return path
          ? withPolicy(
              path.node,
              address,
              target.protocol === 'https:' ? 443 : 80,
              timer.signal,
              sample
            )
          : sample(current)
      })
  )

  mcp.registerTool(
    'compare_dns',
    {
      description:
        '并行比较系统、mihomo 和可选公网 DNS 服务器的 A / AAAA 解析。指定 server 会向该 IP 的 53 端口发送域名。结果差异仅作线索。',
      inputSchema: {
        domain: domainInput,
        server: z.string().max(45).refine(publicAddress, '仅支持公网 DNS IP').optional(),
        timeoutMs: timeout
      },
      annotations
    },
    async ({ domain, server, timeoutMs }) =>
      run(timeoutMs, async (timer) => {
        const name = normalizeDomain(domain)
        if (!name) return fail('请输入有效的公网域名。')
        timer.enter('dns')
        return result(await compareDns(name, timer.partialSignal(), server))
      })
  )

  mcp.registerTool(
    'diagnose_dns_leak',
    {
      description:
        '结合系统、内核解析和 TUN/DNS 配置排查 DNS 泄露线索。未观测上游解析器，不能判定是否泄露。',
      inputSchema: { domain: domainInput.default('example.com'), timeoutMs: timeout },
      annotations
    },
    async ({ domain, timeoutMs }) =>
      run(timeoutMs, async (timer) => {
        const name = normalizeDomain(domain)
        if (!name) return fail('请输入有效的公网域名。')
        timer.enter('dns')
        return result(await diagnoseLeak(name, timer.partialSignal()))
      })
  )

  mcp.registerTool(
    'get_public_ip',
    {
      description:
        '通过 HTTPS 向 ipify 查询直连或当前代理的 IPv4 / IPv6 出口地址。服务方可见出口 IP。直连可能受 TUN 影响，代理按 IP 分流，可能命中直连规则。',
      inputSchema: {
        mode: z.enum(['direct', 'proxy', 'both']).default('both'),
        family: z.enum(['ipv4', 'ipv6', 'both']).default('both'),
        timeoutMs: timeout
      },
      annotations
    },
    async ({ mode, family, timeoutMs }) =>
      run(timeoutMs, async (timer) => {
        const families: (4 | 6)[] = family === 'both' ? [4, 6] : [family === 'ipv4' ? 4 : 6]
        const modes = mode === 'both' ? ['direct', 'proxy'] : [mode]
        const port = mode === 'direct' ? Promise.resolve(null) : proxyPort().catch(() => null)
        const probes = families.flatMap((version) => {
          const url = new URL(version === 4 ? 'https://api.ipify.org' : 'https://api6.ipify.org')
          const resolution = resolveAddress(url.hostname, timer, isAuthorized, version).catch(
            () => undefined
          )
          return modes.map(async (route) => {
            const info = { mode: route, family: version, host: url.hostname }
            const child = new ProbeTimer(timeoutMs - 100, timer.signal)
            child.enter('dns')
            try {
              const address = await bounded(child.signal, resolution)
              if (!address) throw new Error()
              child.enter('config')
              const proxy = route === 'proxy' ? await bounded(child.signal, port) : undefined
              if (proxy === null || !isAuthorized()) throw new Error()
              child.signal.throwIfAborted()
              timer.signal.throwIfAborted()
              const { ip } = await requestPinned(url, address, child, proxy, version)
              if (ip && isAuthorized()) recordExit(route, version, ip)
              return { ...info, ip, elapsedMs: child.report().elapsedMs }
            } catch {
              return {
                ...info,
                error: child.signal.aborted ? '超时' : '探测失败',
                ...child.report(true)
              }
            }
          })
        })
        const observations = await Promise.all(probes)
        return result({
          observations,
          elapsedMs: timer.report().elapsedMs,
          scope:
            '仅代表 ipify 看到的请求源地址。直连可能经过 TUN，代理通过当前内核按 IP 分流。出口相同或不同均无法证明 DNS 路径。'
        })
      })
  )

  mcp.registerTool(
    'query_dns',
    {
      description: '通过 mihomo /dns/query 查询公网域名，最多返回 32 条回答。',
      inputSchema: {
        timeoutMs: timeout,
        name: domainInput,
        type: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'HTTPS']).default('A')
      },
      annotations
    },
    async ({ name, type, timeoutMs }) =>
      run(timeoutMs, async (timer) => {
        const domain = normalizeDomain(name)
        if (!domain) return fail('请输入有效的公网域名。')
        timer.enter('dns')
        const raw = await observedQuery(domain, type, timer.signal)
        const timing = timer.report()
        const { Status, TC, Answer } = raw
        const records = Answer.slice(0, 32)
        return result({
          name: domain,
          type,
          status: Status,
          ...timing,
          timingScope: '本机调用 mihomo DNS 接口的总耗时，包含控制器通信，可能命中缓存。',
          truncated: Boolean(
            TC || Answer.length > records.length || records.some((r) => r.data.length > 512)
          ),
          answers: records.map(({ name, type, TTL, data }) => ({
            name,
            type,
            ttl: TTL,
            data: data.slice(0, 512)
          }))
        })
      })
  )
}
