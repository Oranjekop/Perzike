import {
  createServer as createHttpsServer,
  Server as HttpsServer,
  type ServerOptions
} from 'node:https'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { app, clipboard } from 'electron'
import { X509Certificate } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { clearDeviceBaselines } from './mcpDeviceIdentity'
import { pruneCaptures, setCaptureMaintenance } from './mcpCaptureStore'
import { agentSkill, clientConfig, testEndpoint } from './mcpClient'
import {
  filterCatalog,
  registerCatalog,
  pruneActivity,
  trackRequest,
  configurePermissionLookup,
  panelRows
} from './mcpCatalog'
import { registerSites } from './mcpSites'
import { directory, groupMembers, type Entry } from './mcpExternalIdentity'
import {
  delayGroup,
  measureEntry,
  registerExternal,
  proxySelector,
  testProxyDelay,
  runLimitedDelay
} from './mcpExternal'
import { registerRuleTrace } from './mcpRuleTrace'
import { registerDnsEnvironment } from './mcpDnsEnvironment'
import { registerHttp } from './mcpHttp'
import { registerPerformance, configurePerformance } from './mcpPerformance'
import {
  pruneAutomation,
  disableRevokedAutomation,
  registerAutomation,
  startAutomation,
  stopAutomation,
  type AutomationRuntime
} from './mcpAutomation'
import { registerToolGuide } from './mcpToolGuide'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  registerProxyDetails,
  recordProxySelection,
  setProxyHistoryEnabled
} from './mcpProxyDetails'
import { registerConfigAdvanced } from './mcpConfigAdvanced'
import { registerDnsAdvanced } from './mcpDnsAdvanced'
import { registerNetworkAdvanced } from './mcpNetworkAdvanced'
import { registerIncidents } from './mcpIncidents'
import { configureTrafficHistory } from './mcpTraffic'
import express from 'express'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { getAppConfig } from '../config'
import { changeCurrentProfile, getCurrentProfileItem, getProfileConfig } from '../config/profile'
import { getProfileUpdateStatus } from '../config/profile-update-status'
import { serviceStatus } from '../service/manager'
import {
  mihomoChangeProxy,
  mihomoConfig,
  mihomoGetConnections,
  mihomoGroups,
  mihomoProxyProviders,
  mihomoRuleProviders,
  mihomoUnfixedProxy,
  mihomoVersion
} from '../core/mihomoApi'
import { dataDir } from '../utils/dirs'
import {
  active,
  authenticate,
  copyCredentials,
  groupSchema,
  permissionSchema,
  localAccess,
  clientAccess,
  isLanAddress,
  prepareSettings,
  publicSettings,
  remoteCredentials,
  settingsSchema,
  type McpAccess
} from './mcpAccess'
import { clearResultPages, registerDiscovery, toolResult, guardTransport } from './mcpDiscovery'
import { getRuntimeConfig } from '../core/factory'
import { getCachedMihomoLogs } from '../utils/log'
import { getTrafficStats, getTrafficTrend } from './trafficStats'
import { explainRuleSet, registerRules } from './mcpRules'
import { registerConfig } from './mcpConfig'
import { getProviderError } from './mcpProfiles'
import { recordEvent } from './mcpEvents'
import { getAvoidanceSnapshot, stopPolicyAvoidance } from './mcpPolicies'
import { nodeHealth, registerInsights, trafficShares } from './mcpInsights'
import {
  registerSecurity,
  failedAccess,
  recordAccess,
  recordSecurityEvent,
  remainingBan,
  refreshSecurity
} from './mcpSecurity'
import { registerLogbook, setLogbookEnabled, recordOperation } from './mcpLogbook'
import { registerCapture, stopCaptures } from './mcpCapture'
import { registerDevices } from './mcpDevices'
import { registerAnalysis, clearDiagnosticSnapshots } from './mcpAnalysis'
import {
  type ManagementContext,
  managementTools,
  registerManagement,
  type ManagementTool
} from './mcpManagement'
import { registerNetwork, setDnsHistoryEnabled } from './mcpNetwork'
import { withDnsClient, pruneDnsClients } from './mcpDnsHistory'
import { registerProbe } from './mcpProbe'
import { connectionRulePayload, registerConnections, setHistoryEnabled } from './mcpConnections'

const host = '127.0.0.1'
let settings = settingsSchema.parse({ enabled: false, port: 17890 })
let listener: Server | HttpsServer | undefined
let remoteListener: HttpsServer | undefined
let sessionKeys = new Map<string, string>()
const authorizationTokens = new Map<string, symbol>()

function authorizationToken(id: string) {
  let token = authorizationTokens.get(id)
  if (!token) {
    token = Symbol()
    authorizationTokens.set(id, token)
  }
  return token
}

// A tool selection change invalidates only requests from the affected client.
function withoutSelections(value: typeof settings) {
  return {
    ...value,
    encryptedKey: undefined,
    toolGroups: undefined,
    trafficRetentionDays: undefined,
    performanceRetentionDays: undefined,
    disabledTools: undefined,
    favoriteTools: undefined,
    clients: value.clients.map((client) => ({
      ...client,
      encryptedKey: undefined,
      toolGroups: undefined,
      disabledTools: undefined,
      favoriteTools: undefined
    }))
  }
}
let remoteCertificateExpiry: number | null = null
let expiryTimer: NodeJS.Timeout | undefined
let settingsWrite = Promise.resolve()
let stopping = false
let requestCount = 0
const pendingWatches = new Map<string, number>()
let watchCount = 0
let switching = false

const configFile = (): string => path.join(dataDir(), 'mcp.json')
const name = z.string().min(1).max(512)
const offset = z.number().int().min(0).max(100_000).default(0)
const hostname = z
  .string()
  .trim()
  .max(254)
  .regex(/^[\p{L}\p{N}.-]+$/u)
const normalizeHost = (host: string) => host.toLowerCase().replace(/\.$/, '')
type Mutation = 'select_proxy' | 'restore_auto_proxy' | 'switch_profile' | ManagementTool

function operationKind(operation: Mutation) {
  if (operation.includes('profile') || operation === 'update_provider') return 'profile'
  if (operation === 'restart_core') return 'core'
  if (
    ['set_tun', 'set_mode', 'set_system_proxy', 'flush_dns_cache', 'close_connection'].includes(
      operation
    )
  )
    return 'network'
  return 'policy'
}

const operationHistory: {
  clientId: string
  clientName: string
  remote: boolean
  operation: Mutation
  target: string
  time: string
  outcome: 'success' | 'error'
}[] = []

function testOrigin(value?: string) {
  if (!value) return null
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : null
  } catch {
    return null
  }
}

function failureCategory(message: string) {
  if (/timeout|timed out|ECONNABORTED/i.test(message)) return 'timeout'
  if (/lookup|resolve|ENOTFOUND|EAI_AGAIN/i.test(message)) return 'dns'
  if (/certificate|tls/i.test(message)) return 'tls'
  if (/refused|ECONN/i.test(message)) return 'connection'
  if (/parse|invalid|yaml/i.test(message)) return 'format'
  return 'unknown'
}

export function getMcpSettings(): McpSettings {
  return publicSettings(settings, Boolean(listener?.listening), Boolean(remoteListener?.listening))
}

function endpointCredentials(candidate?: unknown) {
  if (!listener?.listening || stopping) throw new Error('请先开启并保存 MCP 接入设置')
  const { access, key } = copyCredentials(settings, sessionKeys, candidate)
  if (access.remote && !remoteListener?.listening) throw new Error('局域网接入未启动')
  const endpoint = access.remote ? 'https://' + settings.remote.address : 'http://' + host
  return { access, key, url: endpoint + ':' + settings.port + '/mcp' }
}

export function previewMcpTools(
  permissions: unknown,
  groups?: unknown,
  disabledTools?: string[],
  catalog?: Map<string, RegisteredTool>
) {
  const tools: string[] = []
  createMcpServer(
    {
      id: 'preview',
      name: 'preview',
      remote: false,
      permissions: permissionSchema.parse(permissions),
      disabledTools,
      toolGroups: groupSchema.parse(groups)
    },
    () => false,
    tools,
    catalog
  )
  return tools
}

configurePermissionLookup(previewMcpTools)

export function getMcpToolPanel(permissions: unknown, groups: unknown, id: unknown) {
  const clientId = z.union([z.literal('local'), z.string().uuid()]).parse(id)
  const catalog = new Map<string, RegisteredTool>()
  previewMcpTools(permissions, groups, [], catalog)
  return { tools: panelRows(catalog, clientId) }
}

export function copyMcpConfig(candidate?: unknown, format?: unknown) {
  if (format === 'skill') return clipboard.writeText(agentSkill)
  const { access, key, url } = endpointCredentials(candidate)
  clipboard.writeText(
    clientConfig(
      format,
      url,
      key,
      previewMcpTools(access.permissions, access.toolGroups, access.disabledTools)
    )
  )
}

export async function testMcpConnection(candidate?: unknown) {
  const snapshot = settings
  const { access, key, url } = endpointCredentials(candidate)
  const ca = access.remote ? (await remoteCredentials(snapshot.remote)).cert : undefined
  if (snapshot !== settings || stopping) throw new Error('MCP 设置已变更')
  return testEndpoint(url, key, ca)
}

const automationTools = new Map<string, Set<string>>()
let schedulerStarted = false
function automationAccess(id: string, remote: boolean) {
  if (remote && !settings.remote.enabled) return
  const client = settings.clients.find((c) => c.id === id)
  const access =
    id === 'local' && !remote ? localAccess(settings) : client && clientAccess(client, remote)
  if (!access?.permissions.allowAutomation) return
  return access
}
function configuredAutomation(id: string, remote: boolean, name: string) {
  const access = automationAccess(id, remote)
  if (!access) return false
  let names = automationTools.get(id)
  if (!names) {
    names = new Set(previewMcpTools(access.permissions, access.toolGroups, access.disabledTools))
    automationTools.set(id, names)
  }
  return names.has('run_automation_task') && names.has(name)
}
const automationRuntime: AutomationRuntime = {
  allowed(id, remote, name) {
    return (
      !stopping &&
      !!listener?.listening &&
      (!remote || !!remoteListener?.listening) &&
      configuredAutomation(id, remote, name)
    )
  },
  async invoke(id, remote, name, args, signal) {
    const access = automationAccess(id, remote)
    if (!access || !automationRuntime.allowed(id, remote, name))
      throw new Error('自动化任务授权失效')
    const token = authorizationToken(id)
    const authorized = () =>
      !signal.aborted &&
      token === authorizationTokens.get(id) &&
      automationRuntime.allowed(id, remote, name)
    const tools: string[] = []
    const server = createMcpServer(access, authorized, tools)
    const client = new Client({ name: 'perzike-automation', version: app.getVersion() })
    const [left, right] = InMemoryTransport.createLinkedPair()
    const record = trackRequest(id, name, tools)
    try {
      await server.connect(left)
      await client.connect(right)
      if (!authorized()) throw new Error()
      const result = await withDnsClient(id, () =>
        client.callTool({ name, arguments: args }, undefined, { signal })
      )
      if (!authorized() || result.isError || !result.structuredContent)
        throw new Error('任务执行失败')
      record?.()
      return result.structuredContent as Record<string, unknown>
    } catch (error) {
      record?.(signal.aborted ? 'cancelled' : 'tool_failed')
      throw error
    } finally {
      await Promise.allSettled([client.close(), server.close()])
    }
  }
}

async function refreshCollectors(reset = false) {
  clearTimeout(expiryTimer)
  if (reset) {
    setHistoryEnabled(false)
    setProxyHistoryEnabled(false)
    setDnsHistoryEnabled(false)
    clearResultPages()
    clearDiagnosticSnapshots()
    clearDeviceBaselines()
    stopCaptures()
    refreshSecurity(settings)
  }
  const clients = settings.clients.filter(active)
  automationTools.clear()
  let automationReady = false
  if (!stopping) {
    const current = settings
    try {
      await pruneAutomation(new Set(['local', ...settings.clients.map((client) => client.id)]))
      await disableRevokedAutomation(configuredAutomation)
      automationReady = true
    } catch {
      console.error('MCP 自动化任务存储不可用，已停止调度。')
    }
    if (stopping || current !== settings) return
  }
  const runScheduler =
    automationReady &&
    !stopping &&
    !!listener?.listening &&
    (settings.allowAutomation || clients.some((client) => client.permissions.allowAutomation))
  if (schedulerStarted !== runScheduler) {
    if (runScheduler) startAutomation(automationRuntime)
    else stopAutomation()
    schedulerStarted = runScheduler
  }
  const enabled =
    !stopping &&
    !!listener?.listening &&
    (settings.allowDiagnostics || clients.some((client) => client.permissions.allowDiagnostics))
  if (!stopping)
    setLogbookEnabled(
      !!listener?.listening &&
        (settings.allowHistory || clients.some((client) => client.permissions.allowHistory))
    )
  setHistoryEnabled(enabled)
  setProxyHistoryEnabled(enabled)
  setDnsHistoryEnabled(enabled)
  configurePerformance(
    enabled &&
      ((settings.allowDiagnostics && settings.allowPerformance) ||
        clients.some(({ permissions: p }) => p.allowDiagnostics && p.allowPerformance)),
    settings.performanceRetentionDays
  )
  const diagnosticClients = new Set(
    clients.filter((client) => client.permissions.allowDiagnostics).map((client) => client.id)
  )
  if (settings.allowDiagnostics) diagnosticClients.add('local')
  if (!stopping) {
    const historyClients = new Set(
      clients
        .filter((client) => client.permissions.allowHistory && diagnosticClients.has(client.id))
        .map((client) => client.id)
    )
    if (settings.allowHistory && diagnosticClients.has('local')) historyClients.add('local')
    configureTrafficHistory(historyClients, settings.trafficRetentionDays)
  }
  pruneActivity(new Set(['local', ...clients.map((client) => client.id)]))
  pruneDnsClients(diagnosticClients)
  const expiresAt = Math.min(...clients.map((client) => client.expiresAt ?? Infinity))
  if (!stopping && listener?.listening && Number.isFinite(expiresAt)) {
    expiryTimer = setTimeout(
      () => {
        clearDeviceBaselines()
        void refreshCollectors().catch(console.error)
      },
      Math.min(2147483647, Math.max(1, expiresAt - Date.now()))
    ).unref()
  }
}

export async function initMcp(): Promise<void> {
  try {
    settings = settingsSchema.parse(JSON.parse(await readFile(configFile(), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  setCaptureMaintenance(true)
  try {
    if (settings.enabled) {
      if (!settings.keyHash) throw new Error('MCP 接入密钥缺失')
      listener = await startListener(settings.port)
      if (settings.remote.enabled) {
        const tls = await remoteCredentials(settings.remote)
        remoteCertificateExpiry = Date.parse(new X509Certificate(tls.cert).validTo)
        remoteListener = (await startListener(
          settings.port,
          settings.remote.address,
          tls
        )) as HttpsServer
      }
    }
  } finally {
    await refreshCollectors()
  }
}

export function saveMcpSettings(input: unknown): Promise<McpSettings> {
  const pending = settingsWrite.then(async () => {
    if (stopping) throw new Error('Perzike 正在退出')
    const { next, keys } = prepareSettings(input, settings, sessionKeys)
    const tls =
      next.enabled && next.remote.enabled ? await remoteCredentials(next.remote) : undefined
    const previousRemote = remoteListener
    let nextRemote: HttpsServer | undefined
    const previous = listener
    const nextListener = next.enabled
      ? previous?.listening && settings.port === next.port
        ? previous
        : await startListener(next.port)
      : undefined
    try {
      if (tls) {
        const reuse =
          previousRemote?.listening &&
          settings.remote.address === next.remote.address &&
          settings.port === next.port
        nextRemote = reuse
          ? previousRemote
          : ((await startListener(next.port, next.remote.address, tls)) as HttpsServer)
      }
      const file = configFile()
      await writeFile(file + '.tmp', JSON.stringify(next), { encoding: 'utf8', mode: 0o600 })
      await rename(file + '.tmp', file)
    } catch (error) {
      if (nextListener !== previous) closeListener(nextListener)
      if (nextRemote !== previousRemote) closeListener(nextRemote)
      throw error
    }
    const reset = !isDeepStrictEqual(withoutSelections(settings), withoutSelections(next))
    if (reset) authorizationTokens.clear()
    else {
      const updateSelection = (
        id: string,
        before: Pick<McpClient, 'toolGroups' | 'disabledTools'>,
        after: Pick<McpClient, 'toolGroups' | 'disabledTools'>
      ) => {
        if (
          isDeepStrictEqual(before.toolGroups, after.toolGroups) &&
          isDeepStrictEqual(before.disabledTools, after.disabledTools)
        )
          return
        authorizationTokens.delete(id)
        clearResultPages(id)
      }
      updateSelection('local', settings, next)
      next.clients.forEach((client, index) =>
        updateSelection(client.id, settings.clients[index], client)
      )
      pruneCaptures()
    }
    const resetAvoidance =
      settings.allowPolicies || settings.clients.some((client) => client.permissions.allowPolicies)
    if (tls && nextRemote && nextRemote === previousRemote) nextRemote.setSecureContext(tls)
    settings = next
    remoteCertificateExpiry = tls ? Date.parse(new X509Certificate(tls.cert).validTo) : null
    if (!stopping) sessionKeys = keys
    listener = nextListener
    remoteListener = nextRemote
    if (previous !== nextListener) closeListener(previous)
    if (previousRemote !== nextRemote) closeListener(previousRemote)
    if (stopping) stopMcp()
    else await refreshCollectors(reset)
    if (reset && resetAvoidance) await stopPolicyAvoidance().catch(() => {})
    return getMcpSettings()
  })
  settingsWrite = pending.then(
    () => {},
    () => {}
  )
  return pending
}

function closeListener(server: Server | HttpsServer | undefined): void {
  if (!server) return
  server.close()
  server.closeAllConnections()
}

export function stopMcp(): void {
  stopping = true
  sessionKeys.clear()
  closeListener(listener)
  closeListener(remoteListener)
  listener = undefined
  remoteListener = undefined
  setCaptureMaintenance(false)
  void refreshCollectors(true)
}

async function startListener(
  port: number,
  address = host,
  tls?: ServerOptions
): Promise<Server | HttpsServer> {
  const api = express()
  api.disable('x-powered-by')
  const limits = { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 }
  const server = tls
    ? createHttpsServer({ ...limits, ...tls, handshakeTimeout: 5000 }, api)
    : createServer(limits, api)
  const isCurrent = () => !stopping && server === (tls ? remoteListener : listener)
  server.maxConnections = 32
  api.all('/mcp', (req, res, next) => {
    const source = req.socket.remoteAddress ?? ''
    const retryAfter = tls && remainingBan(source)
    if (retryAfter) {
      res.setHeader('Retry-After', retryAfter)
      res.sendStatus(429)
      return
    }
    if (
      req.headers.host !== address + ':' + port ||
      req.headers.origin !== undefined ||
      (tls && !isLanAddress(req.socket.remoteAddress ?? ''))
    ) {
      recordSecurityEvent(source, 'forbidden')
      res.sendStatus(403)
      return
    }
    const key = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/i)?.[1]
    const access = key && authenticate(settings, key, !!tls)
    if (!isCurrent() || !access) {
      if (isCurrent()) failedAccess(source, !!tls)
      res.setHeader('WWW-Authenticate', 'Bearer')
      res.sendStatus(401)
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      res.sendStatus(405)
      return
    }
    recordAccess(access, source)
    res.locals.token = authorizationToken(access.id)
    res.locals.access = access
    next()
  })
  api.post('/mcp', express.json({ limit: '16kb', inflate: false }), async (req, res) => {
    const token = res.locals.token
    const access = res.locals.access as McpAccess
    const isAuthorized = () =>
      isCurrent() && token === authorizationTokens.get(access.id) && active(access)
    if (!isAuthorized()) {
      res.sendStatus(401)
      return
    }
    if (Array.isArray(req.body) || !req.body || typeof req.body !== 'object') {
      res
        .status(400)
        .json({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null })
      return
    }
    const watch =
      req.body.method === 'tools/call' &&
      ['watch_events', 'watch_connections', 'watch_logs', 'watch_speed'].includes(
        req.body.params?.name
      )
    const pending = pendingWatches.get(access.id) ?? 0
    if (watch ? watchCount >= 16 || pending >= 2 : requestCount >= 4) {
      recordSecurityEvent(req.socket.remoteAddress ?? '', 'rate_limit', access.id)
      res.sendStatus(429)
      return
    }
    if (watch) {
      watchCount++
      pendingWatches.set(access.id, pending + 1)
    } else requestCount++
    let mcp: McpServer | undefined
    try {
      const tools: string[] = []
      mcp = createMcpServer(access, isAuthorized, tools)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      })
      guardTransport(
        transport,
        isAuthorized,
        trackRequest(
          access.id,
          req.body.method === 'tools/call' ? req.body.params?.name : undefined,
          tools
        )
      )
      await mcp.connect(transport)
      await withDnsClient(access.id, () => transport.handleRequest(req, res, req.body))
    } catch {
      if (!res.headersSent) res.sendStatus(500)
    } finally {
      if (watch) {
        watchCount--
        const remaining = (pendingWatches.get(access.id) ?? 1) - 1
        if (remaining) pendingWatches.set(access.id, remaining)
        else pendingWatches.delete(access.id)
      } else requestCount--
      await mcp?.close()
    }
  })
  api.use(
    (
      error: { status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.sendStatus(error.status === 413 ? 413 : 400)
    }
  )
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, address, () => {
      server.removeListener('error', reject)
      resolve()
    })
  }).catch(() => {
    throw new Error(`无法监听 MCP 端口 ${port}，请检查端口是否已被占用。`)
  })
  return server
}

function createMcpServer(
  access: McpAccess,
  isAuthorized: () => boolean,
  tools: string[] = [],
  targetCatalog?: Map<string, RegisteredTool>
): McpServer {
  const {
    allowDelayTest,
    allowNetworkTest,
    allowDiagnostics,
    allowConfigRead,
    allowProfileSwitch,
    allowProxySwitch,
    allowBandwidth
  } = access.permissions
  const mcp = new McpServer({ name: 'perzike', version: app.getVersion() })
  const catalog = filterCatalog(mcp, access, tools, targetCatalog)
  const readOnly = { readOnlyHint: true, openWorldHint: false }
  const result = (value: Record<string, unknown>) => toolResult(value, access.id, isAuthorized)
  registerDiscovery(mcp, access, tools, result, isAuthorized)
  registerRules(mcp, result, isAuthorized, allowDiagnostics, allowConfigRead)
  registerInsights(mcp, result, isAuthorized, allowDiagnostics, allowNetworkTest)
  if (allowConfigRead) registerConfig(mcp, result, isAuthorized)
  registerNetwork(mcp, result, isAuthorized, allowDiagnostics, allowNetworkTest, allowBandwidth)
  if (allowDiagnostics)
    registerConnections(mcp, result, isAuthorized, access.id, access.permissions.allowHistory)
  if (allowNetworkTest) registerProbe(mcp, result, isAuthorized)
  const fail = (message: string) => ({
    isError: true,
    content: [{ type: 'text' as const, text: message }]
  })
  const unavailable = () => fail('Perzike 内核暂不可用，或配置已变更。')
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
  const openWorld = { readOnlyHint: true, openWorldHint: true }
  const currentGroup = async (group: string) =>
    (await mihomoGroups()).find(({ name }) => name === group)

  async function mutate(
    operation: Mutation,
    target: string,
    run: () => Promise<ReturnType<typeof result> | ReturnType<typeof fail>>
  ) {
    const response = await (async () => {
      if (!isAuthorized()) return unavailable()
      // Session and schedule edits have separate queues. Triggered core operations lock themselves.
      const needsLock = !operation.includes('capture_') && !operation.includes('automation_')
      if (needsLock && switching) return fail('已有 MCP 管理操作正在执行。')
      if (needsLock) switching = true
      try {
        return await run()
      } catch {
        return unavailable()
      } finally {
        if (needsLock) switching = false
      }
    })()
    recordEvent(
      operationKind(operation),
      operation + ('isError' in response ? '_failed' : '_success'),
      access.id
    )
    operationHistory.push({
      clientId: access.id,
      clientName: access.name,
      remote: access.remote,
      operation,
      target,
      time: new Date().toISOString(),
      outcome: 'isError' in response ? 'error' : 'success'
    })
    recordOperation(operationHistory[operationHistory.length - 1])
    if (operationHistory.length > 100) operationHistory.shift()
    return response
  }

  const allowed = managementTools(access.permissions)
  const ctx: ManagementContext = {
    enabled: (tool) => allowed.includes(tool),
    isAuthorized,
    result,
    fail,
    mutate
  }
  registerManagement(mcp, ctx)
  registerSecurity(mcp, ctx, settings)
  registerLogbook(mcp, ctx, access)
  registerCapture(mcp, ctx, access)
  registerDevices(mcp, ctx, access)
  registerAnalysis(mcp, ctx, access)
  registerDnsAdvanced(mcp, ctx, access)
  registerProxyDetails(mcp, ctx, access)
  registerConfigAdvanced(mcp, ctx, access)
  registerNetworkAdvanced(mcp, ctx, access)
  registerIncidents(mcp, ctx, access)
  registerSites(mcp, ctx, access)
  registerExternal(mcp, ctx, access)
  registerRuleTrace(mcp, ctx, access)
  registerDnsEnvironment(mcp, ctx, access)
  registerHttp(mcp, ctx, access)
  registerPerformance(mcp, ctx, access)
  registerAutomation(mcp, ctx, access)
  registerToolGuide(mcp, ctx, access, catalog)
  registerCatalog(mcp, ctx, access, catalog, () => ({
    version: app.getVersion(),
    running: !!listener?.listening,
    port: settings.port,
    transport: access.remote ? 'https' : 'http',
    remoteRunning: !!remoteListener?.listening,
    certificateExpiresAt: access.remote ? remoteCertificateExpiry : null,
    maxRequestBytes: 16384,
    maxResponseBytes: 262144,
    watchLimit: 2
  }))

  async function runDelay(run: () => Promise<ReturnType<typeof result> | ReturnType<typeof fail>>) {
    return runLimitedDelay(ctx, run)
  }
  mcp.registerTool(
    'get_status',
    { description: '查看 Perzike 和内核运行状态。', annotations: readOnly },
    async () => {
      const [version, config, appConfig] = await Promise.allSettled([
        mihomoVersion(),
        mihomoConfig(),
        getAppConfig()
      ])
      return result({
        version: app.getVersion(),
        coreRunning: version.status === 'fulfilled',
        coreVersion: version.status === 'fulfilled' ? version.value.version : null,
        mode: config.status === 'fulfilled' ? config.value.mode : null,
        tunEnabled: config.status === 'fulfilled' ? (config.value.tun?.enable ?? null) : null,
        systemProxyEnabled:
          appConfig.status === 'fulfilled' ? (appConfig.value.sysProxy?.enable ?? false) : null
      })
    }
  )
  mcp.registerTool(
    'list_proxy_groups',
    {
      description: '分页列出代理组及选择。指定 group 时查看候选节点协议、可用性和近期延迟。',
      inputSchema: { group: name.optional(), offset },
      annotations: readOnly
    },
    async ({ group, offset }) => {
      try {
        const [groups, runtime] = await Promise.all([
          mihomoGroups(),
          getRuntimeConfig().catch(() => null)
        ])
        const options = new Map<string, { interval?: number; tolerance?: number; url?: string }>()
        for (const item of (runtime?.['proxy-groups'] ?? []) as {
          name: string
          interval?: number
          tolerance?: number
          url?: string
        }[])
          options.set(item.name, item)
        const avoided = getAvoidanceSnapshot()
        function configuration(group: ControllerMixedGroup) {
          const config = options.get(group.name)
          return {
            fixed: group.fixed || null,
            avoided: avoided.filter((item) => item.group === group.name),
            testOrigin: testOrigin(group.testUrl ?? config?.url),
            intervalSeconds: Number.isFinite(config?.interval) ? config?.interval : null,
            toleranceMs: Number.isFinite(config?.tolerance) ? config?.tolerance : null
          }
        }
        if (group === undefined) {
          return result({
            total: groups.length,
            groups: groups.slice(offset, offset + 50).map((item) => ({
              name: item.name,
              selected: item.now,
              type: item.type,
              nodeCount: item.all.length,
              ...configuration(item)
            }))
          })
        }
        const found = groups.find(({ name }) => name === group)
        if (!found) return fail('找不到当前代理组。')
        return result({
          group,
          selected: found.now,
          ...configuration(found),
          total: found.all.length,
          nodes: found.all.slice(offset, offset + 50).map(nodeHealth)
        })
      } catch {
        return unavailable()
      }
    }
  )
  mcp.registerTool(
    'get_active_profile',
    { description: '查看当前配置名称和 ID。', annotations: readOnly },
    async () => {
      try {
        const { id, name } = await getCurrentProfileItem()
        return result({ id, name })
      } catch {
        return unavailable()
      }
    }
  )
  mcp.registerTool(
    'get_traffic_summary',
    { description: '查看当前内核累计上传和下载字节数及活动连接数。', annotations: readOnly },
    async () => {
      try {
        const { uploadTotal, downloadTotal, connections } = await mihomoGetConnections()
        return result({
          uploadBytes: uploadTotal,
          downloadBytes: downloadTotal,
          connectionCount: connections?.length ?? 0
        })
      } catch {
        return unavailable()
      }
    }
  )
  if (allowDelayTest) {
    mcp.registerTool(
      'test_proxy_delay',
      {
        description: '使用 Perzike 配置的测速地址测试组内现有节点。',
        inputSchema: { group: name, ...proxySelector },
        annotations: openWorld
      },
      (input) => runDelay(() => testProxyDelay(ctx, input))
    )
    mcp.registerTool(
      'test_group_delay',
      {
        description:
          '按 offset 分页测试组内最多五个节点，返回测前历史、延迟和失败类别。指定 nodes 时从该列表分页。',
        inputSchema: {
          group: name,
          nodes: z.array(name).min(1).max(5).optional(),
          offset,
          limit: z.number().int().min(1).max(5).default(5)
        },
        annotations: openWorld
      },
      async ({ group, nodes, limit, offset }) =>
        runDelay(async () => {
          const profile = await getCurrentProfileItem()
          const index = await directory()
          if (!index.complete) return fail('无法核实策略组节点来源。')
          const detail = await delayGroup(index, group)
          const members = new Map<string, Entry | null>()
          for (const entry of groupMembers(index, detail)) {
            const key = entry.node.name
            members.set(key, members.has(key) ? null : entry)
          }
          const groupNames = new Set(detail.all)
          const names = nodes ? [...new Set(nodes)] : [...groupNames]
          const candidates = names.slice(offset, offset + limit)
          if (nodes?.some((node) => !groupNames.has(node))) return fail('测速节点必须属于当前组。')
          const measurements: { node: string; delayMs: number | null; error: string | null }[] = []
          for (let i = 0; i < candidates.length; i += 2) {
            if ((await getCurrentProfileItem()).id !== profile.id || !isAuthorized())
              return unavailable()
            measurements.push(
              ...(await Promise.all(
                candidates.slice(i, i + 2).map(async (node) => {
                  const target = members.get(node)
                  if (!target) return { node, delayMs: null, error: 'ambiguous' }
                  try {
                    const { delay, message } = await measureEntry(ctx, index, target)
                    return {
                      node,
                      delayMs: delay ?? null,
                      error: delay == null ? failureCategory(message ?? '') : null
                    }
                  } catch (error) {
                    return {
                      node,
                      delayMs: null,
                      error: failureCategory(error instanceof Error ? error.message : '')
                    }
                  }
                })
              ))
            )
          }
          return result({
            group,
            total: names.length,
            offset,
            nextOffset: offset + limit < names.length ? offset + limit : null,
            nodes: measurements
              .sort((a, b) => (a.delayMs ?? Infinity) - (b.delayMs ?? Infinity))
              .map((item) => {
                const target = members.get(item.node)
                return { ...item, previous: target ? nodeHealth(target.node).history : [] }
              })
          })
        })
    )
  }
  if (allowProxySwitch) {
    mcp.registerTool(
      'select_proxy',
      {
        description: '直接切换指定代理组中的现有节点。',
        inputSchema: { group: name, node: name },
        annotations: write
      },
      async ({ group, node }) =>
        mutate('select_proxy', `${group} → ${node}`, async () => {
          const profile = await getCurrentProfileItem()
          const found = await currentGroup(group)
          const matches = found?.all.filter((item) => item.name === node)
          if (!found || !matches?.length) return fail('找不到该组中的目标节点。')
          if (matches.length > 1) return fail('组内节点重名，控制器无法唯一选择。')
          if ((await getCurrentProfileItem()).id !== profile.id || !isAuthorized())
            return unavailable()
          await mihomoChangeProxy(group, node)
          recordProxySelection(group, found.now, node)
          const groups = await mihomoGroups().catch(() => [])
          const selected = groups.find(({ name }) => name === group)?.now ?? null
          return result({ group, previous: found.now, selected, requested: node, applied: true })
        })
    )
    mcp.registerTool(
      'restore_auto_proxy',
      {
        description: '解除 URLTest、Fallback 或 LoadBalance 代理组的手动固定。',
        inputSchema: { group: name },
        annotations: write
      },
      async ({ group }) =>
        mutate('restore_auto_proxy', group, async () => {
          const profile = await getCurrentProfileItem()
          const found = await currentGroup(group)
          if (!found || !['URLTest', 'Fallback', 'LoadBalance'].includes(found.type))
            return fail('该代理组不支持恢复自动选点。')
          if ((await getCurrentProfileItem()).id !== profile.id || !isAuthorized())
            return unavailable()
          if (!found.fixed)
            return result({ group, previous: found.now, selected: found.now, changed: false })
          await mihomoUnfixedProxy(group)
          recordProxySelection(group, found.now, null)
          const after = await currentGroup(group).catch(() => undefined)
          return result({ group, previous: found.now, selected: after?.now ?? null, changed: true })
        })
    )
  }
  mcp.registerTool(
    'list_profiles',
    {
      description: '分页查看本机配置的名称、ID 和当前选择。',
      inputSchema: { offset },
      annotations: readOnly
    },
    async ({ offset }) => {
      try {
        const { items, current } = await getProfileConfig()
        return result({
          current: current ?? 'default',
          total: items.length,
          profiles: items.slice(offset, offset + 50).map(({ id, name }) => ({ id, name }))
        })
      } catch {
        return unavailable()
      }
    }
  )
  if (allowProfileSwitch) {
    mcp.registerTool(
      'switch_profile',
      {
        description: '直接切换到本机已有的配置。会重载内核，现有连接可能中断。',
        inputSchema: { id: name },
        annotations: { ...write, destructiveHint: true }
      },
      async ({ id }) =>
        mutate('switch_profile', id, async () => {
          const { items } = await getProfileConfig()
          const target = items.find((item) => item.id === id)
          if (!target) return fail('找不到该本机配置。')
          const { id: previous } = await getCurrentProfileItem()
          if (!isAuthorized()) return unavailable()
          if (previous !== id) await changeCurrentProfile(id)
          return result({ previous, current: id, name: target.name, changed: previous !== id })
        })
    )
  }
  mcp.registerTool(
    'list_providers',
    {
      description:
        '分页查看代理或规则提供者的类型、格式、加载状态、更新时间及本次运行的最近更新错误。',
      inputSchema: { kind: z.enum(['proxy', 'rule']), offset },
      annotations: readOnly
    },
    async ({ kind, offset }) => {
      try {
        const { providers } =
          kind === 'proxy' ? await mihomoProxyProviders() : await mihomoRuleProviders()
        const profile = await getProfileConfig().catch(() => null)
        const entries = Object.values(providers)
        return result({
          kind,
          total: entries.length,
          providers: entries.slice(offset, offset + 50).map((entry) => ({
            name: entry.name,
            vehicle: entry.vehicleType,
            behavior: 'behavior' in entry ? entry.behavior : null,
            format: 'format' in entry ? entry.format : null,
            status: ('ruleCount' in entry ? entry.ruleCount : entry.proxies?.length)
              ? 'loaded'
              : 'empty_or_unavailable',
            lastUpdateError: profile ? getProviderError(profile.current, kind, entry.name) : null,
            count: 'ruleCount' in entry ? entry.ruleCount : (entry.proxies?.length ?? null),
            updatedAt:
              entry.updatedAt && Number.isFinite(Date.parse(entry.updatedAt))
                ? new Date(entry.updatedAt).toISOString()
                : null
          }))
        })
      } catch {
        return unavailable()
      }
    }
  )
  mcp.registerTool(
    'get_traffic_trend',
    {
      description: '返回小时、日或周窗口的流量趋势。缺少观察样本的区间表示暂无数据。',
      inputSchema: { period: z.enum(['hour', 'day', 'week']) },
      annotations: readOnly
    },
    async ({ period }) => result(getTrafficTrend(period))
  )
  mcp.registerTool(
    'diagnose_proxy',
    {
      description: '查看核心状态、可选代理组的当前节点和延迟摘要，以及近期错误类别。',
      inputSchema: { group: name.optional() },
      annotations: readOnly
    },
    async ({ group }) => {
      const [core, config, target, service] = await Promise.allSettled([
        mihomoVersion(),
        mihomoConfig(),
        mihomoGroups(),
        serviceStatus()
      ])
      const groups = target.status === 'fulfilled' ? target.value : []
      const focused =
        group === undefined ? groups.slice(0, 20) : groups.filter(({ name }) => name === group)
      const counts = { timeout: 0, dns: 0, connection: 0, tls: 0, other: 0 }
      for (const { type, payload } of getCachedMihomoLogs().slice(-100)) {
        if (type !== 'warning' && type !== 'error') continue
        const message = payload.slice(0, 2048)
        if (/timeout|timed out/i.test(message)) counts.timeout++
        else if (/dns|no such host|lookup/i.test(message)) counts.dns++
        else if (/tls|certificate|handshake/i.test(message)) counts.tls++
        else if (/connect|unreachable|refused|reset/i.test(message)) counts.connection++
        else counts.other++
      }
      return result({
        coreRunning: core.status === 'fulfilled',
        coreReachable: core.status === 'fulfilled',
        serviceStatus: service.status === 'fulfilled' ? service.value : 'unknown',
        mode: config.status === 'fulfilled' ? config.value.mode : null,
        group: group ?? null,
        groupsAvailable: target.status === 'fulfilled',
        groups: focused.map(({ name, now, all }) => {
          const delays = all
            .map(({ history }) => history?.at(-1)?.delay)
            .filter((delay) => typeof delay === 'number')
          return {
            name,
            selected: now,
            measuredNodes: delays.length,
            failedMeasurements: delays.filter((delay) => delay <= 0).length
          }
        }),
        recentWarningsAndErrors: counts
      })
    }
  )
  mcp.registerTool(
    'explain_connection',
    {
      description:
        '查询活动连接的实际规则和代理链。授权明细后可按当前规则集推断内部条目，推断与实际命中可能不同。',
      inputSchema: { host: hostname, offset },
      annotations: readOnly
    },
    async ({ host, offset }) => {
      try {
        const { connections } = await mihomoGetConnections()
        const key = normalizeHost(host)
        const matches = (connections ?? []).filter(({ metadata }) =>
          [metadata.host, metadata.sniffHost, metadata.destinationIP].some(
            (value) => value && normalizeHost(value) === key
          )
        )
        const page = matches.slice(offset, offset + 20)
        const inferences = new Map<string, Promise<unknown>>()
        const evidence = await Promise.all(
          page.map(async ({ rule, rulePayload, chains, metadata }) => {
            const payload = connectionRulePayload(rule, rulePayload)
            const observed = { rule, rulePayload: payload, chains: [...chains].reverse() }
            if (!allowDiagnostics || !/^ruleset$/i.test(rule) || !payload) return observed
            const target = {
              domain: metadata.host || metadata.sniffHost,
              ip: /^198\.1[89]\./.test(metadata.destinationIP)
                ? undefined
                : metadata.destinationIP || undefined,
              port: Number(metadata.destinationPort) || undefined,
              protocol: metadata.network,
              process: metadata.process || undefined
            }
            const cacheKey = JSON.stringify([payload, target])
            let inferred = inferences.get(cacheKey)
            if (!inferred) {
              inferred = explainRuleSet(payload, target).catch(() => null)
              inferences.set(cacheKey, inferred)
            }
            return { ...observed, inferredEntry: await inferred }
          })
        )
        if (!isAuthorized()) return unavailable()
        return result({
          observed: matches.length > 0,
          total: matches.length,
          connections: evidence
        })
      } catch {
        return unavailable()
      }
    }
  )
  mcp.registerTool(
    'get_traffic_ranking',
    {
      description: '按策略、网卡或授权后的主机名查看流量排行，share 为占总流量的比例。',
      inputSchema: {
        period: z.enum(['today', 'month', 'lastMonth']).default('today'),
        groupBy: z.enum(['strategy', 'interface', 'host']).default('strategy'),
        limit: z.number().int().min(1).max(30).default(10)
      },
      annotations: readOnly
    },
    async ({ period, groupBy, limit }) => {
      if (!isAuthorized() || (groupBy === 'host' && !allowDiagnostics))
        return fail('主机排行需要查看明细权限。')
      const { groups, total, updatedAt } = getTrafficStats(period, groupBy)
      return result({
        period,
        groupBy,
        totalBytes: total,
        updatedAt,
        groups: trafficShares(groups.slice(0, limit), total)
      })
    }
  )
  mcp.registerTool(
    'get_profile_update_status',
    {
      description: '查看远程订阅的自动更新设置与本次运行记录，不返回订阅地址。',
      inputSchema: { id: name.optional(), offset },
      annotations: readOnly
    },
    async ({ id, offset }) => {
      const { items } = await getProfileConfig()
      const profiles = items.filter((item) => item.type === 'remote' && (!id || item.id === id))
      return result({
        total: profiles.length,
        profiles: profiles.slice(offset, offset + 30).map((item) => ({
          id: item.id,
          name: item.name,
          autoUpdate: item.autoUpdate ?? false,
          lastUpdatedAt: typeof item.updated === 'number' ? item.updated : null,
          sessionUpdate: getProfileUpdateStatus(item.id) ?? null
        }))
      })
    }
  )
  mcp.registerTool(
    'list_operations',
    {
      description:
        '查看本次运行最近 100 次管理操作及客户端。本机主密钥可查看全部记录，独立客户端只查看自己的记录。',
      inputSchema: { offset },
      annotations: readOnly
    },
    async ({ offset }) => {
      const visible = operationHistory.filter(
        (item) => access.id === 'local' || item.clientId === access.id
      )
      return result({
        total: visible.length,
        operations: visible.reverse().slice(offset, offset + 20)
      })
    }
  )
  mcp.registerPrompt(
    'troubleshoot_proxy',
    { description: '按实际连接与服务状态排查代理问题', argsSchema: { host: hostname.optional() } },
    ({ host }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              host
                ? `先用 explain_connection 查询 ${host} 的已观察连接。`
                : '如果我提供了具体主机名，先查询该主机的已观察连接。',
              '有域名且工具可用时用 diagnose_domain（resolve=false）结合连接、规则和节点健康排查。用 get_network_summary 和 diagnose_proxy 查看网络与服务，按需查看 get_recent_events 和 search_logs。区分实际命中与规则推演。',
              '仅做只读排查，给出证据与建议。'
            ].join(' ')
          }
        }
      ]
    })
  )
  return mcp
}
