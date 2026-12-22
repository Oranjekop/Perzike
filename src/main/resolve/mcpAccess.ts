import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import path from 'node:path'
import { createSecureContext } from 'node:tls'
import { z } from 'zod'
import { decryptStringStrict, encryptStringStrict } from '../utils/encrypt'

export const toolGroup = z.enum([
  'basic',
  'network',
  'rules',
  'traffic',
  'subscriptions',
  'config',
  'management'
])
export const groupSchema = z.array(toolGroup).min(1).max(7).optional()
const toolNames = z
  .array(z.string().regex(/^[a-z][a-z0-9_]{0,127}$/))
  .max(512)
  .default([])
  .transform((names) => Array.from(new Set(names)))
const selection = { disabledTools: toolNames, favoriteTools: toolNames }
export const permissionSchema = z.object({
  allowAutomation: z.boolean().default(false),
  allowPerformance: z.boolean().default(false),
  allowDeviceEdit: z.boolean().default(false),
  allowHistory: z.boolean().default(false),
  allowCapture: z.boolean().default(false),
  allowSecurity: z.boolean().default(false),
  allowDelayTest: z.boolean().default(false),
  allowNetworkTest: z.boolean().default(false),
  allowDiagnostics: z.boolean().default(false),
  allowConfigRead: z.boolean().default(false),
  allowRuntime: z.boolean().default(false),
  allowMaintenance: z.boolean().default(false),
  allowUpdates: z.boolean().default(false),
  allowPolicies: z.boolean().default(false),
  allowCore: z.boolean().default(false),
  allowProfileSwitch: z.boolean().default(false),
  allowProxySwitch: z.boolean().default(false),
  allowBandwidth: z.boolean().default(false),
  allowConfigEdit: z.boolean().default(false),
  allowRollback: z.boolean().default(false),
  allowOverrides: z.boolean().default(false)
})

// Only the local master key gets full permissions. Client permissions are stored separately.
export const fullPermissions = permissionSchema.parse(
  Object.fromEntries(permissionSchema.keyof().options.map((key) => [key, true]))
)

const remoteSchema = z.object({
  enabled: z.boolean().default(false),
  address: z.string().trim().max(64).default(''),
  certificate: z.string().trim().max(2048).default(''),
  privateKey: z.string().trim().max(2048).default('')
})
const clientSchema = z.object({
  ...selection,
  toolGroups: groupSchema,
  id: z.string().uuid(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[^\p{C}]+$/u),
  expiresAt: z.number().int().positive().max(8640000000000000).optional(),
  remote: z.boolean().default(false),
  permissions: permissionSchema
})
const keySchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)
const credential = {
  keyHash: z.string().regex(/^[a-f0-9]{64}$/),
  encryptedKey: z.string().startsWith('enc:').max(4096).optional()
}
const baseSchema = permissionSchema.extend({
  ...selection,
  performanceRetentionDays: z.number().int().min(1).max(30).default(7),
  toolGroups: groupSchema,
  trafficRetentionDays: z.number().int().min(1).max(90).default(62),
  enabled: z.boolean(),
  port: z.number().int().min(1024).max(65535),
  remote: remoteSchema.optional()
})
export const settingsSchema = baseSchema
  .extend({
    ...credential,
    keyHash: credential.keyHash.optional(),
    clients: z.array(clientSchema.extend(credential)).max(32).default([])
  })
  .transform((data) => ({
    ...data,
    ...fullPermissions,
    remote: data.remote ?? remoteSchema.parse({})
  }))
export type StoredSettings = z.infer<typeof settingsSchema>
const updateSchema = baseSchema
  .extend({
    key: keySchema.optional(),
    clients: z
      .array(clientSchema.extend({ key: keySchema.optional() }).strict())
      .max(32)
      .optional()
  })
  .strict()

export type McpAccess = McpToolSelection & {
  toolGroups?: McpToolGroup[]
  id: string
  name: string
  expiresAt?: number
  permissions: McpPermissions
  remote: boolean
}

export function localAccess(settings: StoredSettings): McpAccess {
  return {
    id: 'local',
    disabledTools: settings.disabledTools,
    favoriteTools: settings.favoriteTools,
    toolGroups: settings.toolGroups,
    name: 'local',
    permissions: permissionSchema.parse(settings),
    remote: false
  }
}
export function active(client: { expiresAt?: number }) {
  return client.expiresAt === undefined || client.expiresAt > Date.now()
}
function digest(value: string) {
  return createHash('sha256').update(value).digest()
}
function matches(hash: string | undefined, candidate: Buffer) {
  return !!hash && timingSafeEqual(candidate, Buffer.from(hash, 'hex'))
}
export function authenticate(
  settings: StoredSettings,
  key: string,
  remote: boolean
): McpAccess | undefined {
  const hash = digest(key)
  if (!remote && matches(settings.keyHash, hash)) return localAccess(settings)
  const client = settings.clients.find((item) => matches(item.keyHash, hash))
  return client && clientAccess(client, remote)
}

export function clientAccess(
  client: StoredSettings['clients'][number],
  remote: boolean
): McpAccess | undefined {
  if (!client || !active(client) || (remote && !client.remote)) return
  return {
    id: client.id,
    disabledTools: client.disabledTools,
    favoriteTools: client.favoriteTools,
    toolGroups: client.toolGroups,
    name: client.name,
    expiresAt: client.expiresAt,
    permissions: client.permissions,
    remote
  }
}

export function publicSettings(
  settings: StoredSettings,
  running: boolean,
  remoteRunning: boolean
): McpSettings {
  return {
    ...permissionSchema.parse(settings),
    disabledTools: settings.disabledTools,
    favoriteTools: settings.favoriteTools,
    performanceRetentionDays: settings.performanceRetentionDays,
    toolGroups: settings.toolGroups,
    trafficRetentionDays: settings.trafficRetentionDays,
    enabled: settings.enabled,
    port: settings.port,
    remote: settings.remote,
    clients: settings.clients.map((client) => clientSchema.parse(client)),
    hasKey: !!settings.keyHash,
    running,
    remoteRunning
  }
}

type Credential = { keyHash?: string; encryptedKey?: string }
export function copyCredentials(
  settings: StoredSettings,
  session: Map<string, string>,
  candidate: unknown
) {
  const input = z
    .object({ id: z.string().uuid(), key: keySchema.optional(), remote: z.boolean().optional() })
    .safeParse(candidate)
  if (candidate !== undefined && typeof candidate !== 'string' && !input.success)
    throw new Error('客户端参数无效')
  const remote = input.success && input.data.remote === true
  const client = input.success
    ? settings.clients.find((item) => item.id === input.data.id)
    : undefined
  if (input.success && (!client || !active(client) || (remote && !client.remote)))
    throw new Error('客户端不可用或已过期')
  const { keyHash, encryptedKey } = client ?? settings
  if (!keyHash) throw new Error('请设置 MCP 接入密钥')
  let key = session.get(keyHash)
  if (!key && encryptedKey) {
    try {
      key = decryptStringStrict(encryptedKey)
    } catch {
      /* Keyring unavailable. */
    }
  }
  const supplied = keySchema.safeParse(input.success ? input.data.key : candidate)
  if (input.success ? input.data.key !== undefined : !!candidate)
    key = supplied.success ? supplied.data : undefined
  if (!key || !matches(keyHash, digest(key))) throw new Error('请输入已保存的接入密钥后再复制配置')
  const access = authenticate(settings, key, remote)
  if (!access) throw new Error('客户端不可用或已过期')
  return { key, access }
}

export function prepareSettings(
  input: unknown,
  previous: StoredSettings,
  session: Map<string, string>
) {
  // Apply each field to the latest committed settings inside the write queue.
  const update = updateSchema.safeParse(
    input && typeof input === 'object' && !Array.isArray(input)
      ? {
          enabled: previous.enabled,
          port: previous.port,
          trafficRetentionDays: previous.trafficRetentionDays,
          performanceRetentionDays: previous.performanceRetentionDays,
          toolGroups: previous.toolGroups,
          disabledTools: previous.disabledTools,
          favoriteTools: previous.favoriteTools,
          ...input
        }
      : input
  )
  if (!update.success)
    throw new Error(
      '请检查 MCP 端口、客户端名称、有效期和密钥（32–128 位字母、数字、短横线或下划线）'
    )
  const { key, clients, remote, ...base } = update.data
  const keys = new Map<string, string>()
  function store(value: string | undefined, prior?: Credential) {
    const keyHash = value ? digest(value).toString('hex') : prior?.keyHash
    let encryptedKey = prior?.encryptedKey
    if (value) {
      try {
        encryptedKey = encryptStringStrict(value)
      } catch {
        encryptedKey = undefined
      }
    }
    const plain = value ?? (keyHash && session.get(keyHash))
    if (plain && keyHash) keys.set(keyHash, plain)
    return { keyHash, encryptedKey }
  }
  const savedClients = (clients ?? previous.clients).map((item) => {
    const client = clientSchema.parse(item)
    const old = previous.clients.find((existing) => existing.id === client.id)
    const saved = store('key' in item ? (item.key as string | undefined) : undefined, old)
    if (!saved.keyHash) throw new Error('请为新客户端设置密钥')
    return { ...client, keyHash: saved.keyHash, encryptedKey: saved.encryptedKey }
  })
  const next: StoredSettings = {
    ...base,
    ...fullPermissions,
    ...store(key, previous),
    remote: remote ?? previous.remote,
    clients: savedClients
  }
  if (next.enabled && !next.keyHash) throw new Error('请设置 MCP 接入密钥')
  const ids = new Set<string>()
  const names = new Set(['local'])
  const hashes = new Set([next.keyHash])
  for (const client of savedClients) {
    const name = client.name.toLowerCase()
    if (ids.has(client.id) || names.has(name) || hashes.has(client.keyHash))
      throw new Error('客户端名称与密钥必须唯一')
    ids.add(client.id)
    names.add(name)
    hashes.add(client.keyHash)
  }
  return { next, keys }
}

export function isLanAddress(ip: string) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
}

async function pem(file: string) {
  if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file)) throw new Error()
  const info = await stat(file)
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error()
  return readFile(file)
}

export async function remoteCredentials(remote: McpRemote) {
  if (!isLanAddress(remote.address)) throw new Error('请输入本机局域网 IPv4 地址')
  try {
    const [cert, key] = await Promise.all([pem(remote.certificate), pem(remote.privateKey)])
    const leaf = new X509Certificate(cert)
    if (
      !leaf.checkIP(remote.address) ||
      Date.parse(leaf.validFrom) > Date.now() ||
      Date.parse(leaf.validTo) <= Date.now()
    )
      throw new Error()
    const options = { cert, key, minVersion: 'TLSv1.2' as const }
    createSecureContext(options)
    return options
  } catch {
    throw new Error('请检查本地 PEM 证书和私钥路径、有效期及证书中的局域网 IP')
  }
}
