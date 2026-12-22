import { Script, createContext } from 'node:vm'
import { aligned, analyze, configured, route, sourceOf, type RoutingRule } from './mcpRouting'
import { isIP } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import { geoip } from './mcpNetwork'
import { simulate, changesSchema, unusedRules } from './mcpSimulation'
import {
  addressBits,
  children,
  kind,
  publicEntry,
  parseEntry,
  ruleCatalog,
  safeName,
  subnetKey
} from './mcpRuleSet'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  mihomoProxies,
  mihomoRules,
  mihomoGetConnections,
  mihomoConfig,
  mihomoRuleProviders
} from '../core/mihomoApi'

const readOnly = { readOnlyHint: true, openWorldHint: false }
const port = z.number().int().min(1).max(65535).optional()
const ip = z
  .string()
  .max(45)
  .refine((value) => !value.includes('%') && !!isIP(value))
  .optional()
export const targetSchema = z.object({
  url: z
    .string()
    .max(2048)
    .refine((value) => {
      try {
        const u = new URL(value)
        return (
          ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) &&
          !u.username &&
          !u.password &&
          u.port !== '0'
        )
      } catch {
        return false
      }
    })
    .optional(),
  processPath: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\p{C}]+$/u)
    .optional(),
  inName: z.string().trim().min(1).max(128).optional(),
  inType: z.string().trim().min(1).max(64).optional(),
  inPort: port,
  domain: z
    .string()
    .trim()
    .max(254)
    .regex(/^[\p{L}\p{N}_.-]+$/u)
    .optional(),
  ip,
  port,
  sourceIp: ip,
  sourcePort: port,
  process: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/^[\p{L}\p{N} ._()+-]+$/u)
    .optional(),
  protocol: z.enum(['tcp', 'udp', 'TCP', 'UDP']).optional()
})
export type Target = z.infer<typeof targetSchema>

function normalize(input: Target): Target {
  const target = { ...input }
  if (input.url) {
    const url = new URL(input.url)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host)) target.ip ??= host
    else target.domain ??= host
    target.port ??= Number(url.port || (['https:', 'wss:'].includes(url.protocol) ? 443 : 80))
    target.protocol ??= 'tcp'
  }
  target.domain = target.domain?.toLowerCase().replace(/\.$/, '')
  target.process ??= target.processPath?.split(/[\\/]/).pop()
  return target
}

function safeType(type: string): string {
  return /^[a-zA-Z0-9-]{1,40}$/.test(type) ? type : 'Unknown'
}

function eventTime(value?: string): string | null {
  if (
    !value ||
    value.startsWith('0001-') ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  )
    return null
  return Date.parse(value) > 0 ? value : null
}

function latest(previous: string | null, current: string | null): string | null {
  if (!previous || !current) return current ?? previous
  return Date.parse(current) > Date.parse(previous) ? current : previous
}

export function publicRule({ index, type, payload, proxy, size, extra, noResolve }: RoutingRule) {
  const visible =
    /^(domain(suffix|keyword|wildcard)?|geosite|ipasn|geoip|ruleset|processname|network)$/.test(
      kind(type)
    )
  const numeric = /^(src|dst|in)?(ipcidr6?|port)$/.test(kind(type))
  return {
    index,
    type: safeType(type),
    payload:
      (visible && /^[\p{L}\p{N} ._()*?+-]{1,256}$/u.test(payload)) ||
      (numeric && /^[0-9a-fA-F.:,/+-]{1,256}$/.test(payload))
        ? payload
        : null,
    proxy: safeName(proxy),
    size,
    ...(noResolve ? { noResolve } : {}),
    disabled: extra?.disabled ?? false,
    hitCount: extra?.hitCount ?? null,
    hitAt: eventTime(extra?.hitAt),
    missCount: extra?.missCount ?? null,
    missAt: eventTime(extra?.missAt)
  }
}

function matchPort(payload: string, value?: number): boolean | undefined {
  if (value === undefined) return undefined
  for (const segment of payload.split(/[,/]/)) {
    const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(segment)
    if (!range) return undefined
    const start = Number(range[1])
    const end = Number(range[2] ?? range[1])
    if (start > end || end > 65535) return undefined
    if (value >= start && value <= end) return true
  }
  return false
}

type PredictionTarget = {
  domain?: string
  ip?: string
  port?: number
  process?: string
  protocol?: 'tcp' | 'udp'
}

type Rule = { type: string; payload: string; noResolve?: boolean }
type Verdict = boolean | null

function wildcard(pattern: string, domain: string): boolean {
  let i = 0,
    j = 0,
    star = -1,
    retry = 0
  while (j < domain.length) {
    if (pattern[i] === '*') {
      star = i++
      retry = j
    } else if (pattern[i] === '?' || pattern[i] === domain[j]) {
      i++
      j++
    } else if (star >= 0) {
      i = star + 1
      j = ++retry
    } else return false
  }
  return /^\**$/.test(pattern.slice(i))
}

function domainPattern(pattern: string, domain: string): boolean {
  const labels = pattern.split('.')
  const parts = domain.split('.')
  const multi = labels[0] === '+' || labels[0] === ''
  if (multi && labels.shift() === '' && parts.length <= labels.length) return false
  const offset = parts.length - labels.length
  return (
    (multi ? offset >= 0 : offset === 0) &&
    labels.every((label, i) => label === '*' || parts[i + offset] === label)
  )
}

const regexTest = new Script("new RegExp(pattern, 'i').test(input)")
type ProviderTimings = Map<
  string,
  {
    entries: number
    estimatedBytes: number
    elapsedMs: number
    calls: number
    indexMs: number
    buildMs: number
    cachedOnFirstUse: boolean
  }
>

export type RuleTrace = {
  conditions: {
    depth: number
    condition: ReturnType<typeof publicEntry>
    type: string
    match: Verdict
    reason?: string
  }[]
  truncated: boolean
  record: (rule: RoutingRule, parents: RoutingRule[], reason: string) => void
}

function missingField(type: string, target: Target) {
  if (type.startsWith('domain') || type === 'geosite') return !target.domain && 'domain'
  if (type.startsWith('processpath')) return !target.processPath && 'processPath'
  if (type.startsWith('processname')) return !target.process && 'process'
  if (/^(src)?(ipcidr6?|geoip|ipasn)$/.test(type))
    return type.startsWith('src') ? !target.sourceIp && 'sourceIp' : !target.ip && 'ip'
  const fields = {
    network: 'protocol',
    srcport: 'sourcePort',
    dstport: 'port',
    destport: 'port',
    inport: 'inPort',
    inname: 'inName',
    intype: 'inType'
  } as const
  if (!Object.hasOwn(fields, type)) return false
  const field = fields[type as keyof typeof fields]
  return !target[field] && field
}

class Evaluation {
  private context?: ReturnType<typeof createContext>
  private regexCount = 0
  private regexTime = 0
  private regex(pattern: string, input?: string): Verdict {
    if (!input || pattern.length > 256 || ++this.regexCount > 128 || this.regexTime > 25)
      return null
    const started = performance.now()
    try {
      const context = (this.context ??= createContext(Object.create(null), {
        codeGeneration: { strings: false, wasm: false }
      }))
      context.pattern = pattern.replace(/^\(\?i\)/, '')
      context.input = input
      return regexTest.runInContext(context, { timeout: 15 })
    } catch {
      return null
    } finally {
      this.regexTime += performance.now() - started
    }
  }
  private lookups = new Map<string, Promise<Awaited<ReturnType<typeof geoip>> | null>>()
  private target: Target
  private active = new Set<string>()
  private nestedProviders = 0
  constructor(
    target: Target,
    private deadline = performance.now() + 2500,
    private catalog?: ReturnType<typeof ruleCatalog>,
    private timings?: ProviderTimings,
    private trace?: RuleTrace
  ) {
    this.target = { ...target, domain: target.domain?.toLowerCase().replace(/\.$/, '') }
  }

  private lookup(ip: string) {
    let result = this.lookups.get(ip)
    if (!result) {
      result = geoip(ip).catch(() => null)
      this.lookups.set(ip, result)
    }
    return result
  }

  async provider(name: string, depth = 0, noResolve = false, site = false) {
    if (performance.now() > this.deadline) return { match: null }
    if (depth > 12 || this.active.has(name) || (depth > 0 && ++this.nestedProviders > 128))
      return { match: null }
    this.active.add(name)
    const started = performance.now()
    let sample: ReturnType<ProviderTimings['get']>
    try {
      const catalog = await (this.catalog ??= ruleCatalog())
      const index = await (site ? catalog.geosite(name) : catalog.get(name))
      if (this.timings) {
        const key = site ? 'geosite:' + name : name
        sample = this.timings.get(key) ?? {
          entries: index.lines.length,
          estimatedBytes: index.weight,
          elapsedMs: 0,
          calls: 0,
          indexMs: 0,
          buildMs: index.buildMs,
          cachedOnFirstUse: index.builtAt < started
        }
        sample.calls++
        sample.indexMs += performance.now() - started
        this.timings.set(key, sample)
      }
      const { domain, ip } = this.target
      let found = Infinity
      let unknown = false
      if (domain) {
        found = index.domain.get(domain) ?? Infinity
        for (let suffix = domain; suffix; suffix = suffix.slice(suffix.indexOf('.') + 1)) {
          found = Math.min(found, index.suffix.get(suffix) ?? Infinity)
          if (suffix !== domain) found = Math.min(found, index.subdomains.get(suffix) ?? Infinity)
          if (!suffix.includes('.')) break
        }
      } else if (index.domain.size || index.suffix.size || index.subdomains.size) unknown = true
      if (index.prefixes.size) {
        const bits = ip && addressBits(ip)
        if (!bits) unknown ||= !noResolve || !domain
        else {
          for (const length of index.lengths) {
            found = Math.min(found, index.prefixes.get(bits.slice(0, length)) ?? Infinity)
          }
        }
      }
      if (index.firstAsn < found) {
        const asn = ip ? (await this.lookup(ip))?.asn : null
        if (asn == null) unknown ||= !!ip || !noResolve || !domain
        else found = Math.min(found, index.asns.get(String(asn)) ?? Infinity)
      }
      let tested = 0
      const start = this.trace?.conditions.length ?? 0
      for (const entry of index.rest) {
        if (entry.index >= found) break
        if (++tested % 1024 === 0) {
          if (performance.now() > this.deadline) return { match: null }
          await setImmediate()
        }
        const verdict = await this.test(entry, depth + 1, noResolve)
        if (verdict === true) {
          found = entry.index
          break
        }
        if (verdict === null) unknown = true
        if (this.trace) this.trace.conditions.length = start
      }
      if (found !== Infinity) {
        const entry = index.entry(found)
        if (this.trace && this.trace.conditions.length === start) this.log(entry, depth + 1, true)
        return { match: true, entry: publicEntry(entry) }
      }
      return { match: unknown ? null : false }
    } catch {
      return { match: null }
    } finally {
      this.active.delete(name)
      if (sample) sample.elapsedMs += performance.now() - started
    }
  }

  private log(rule: Rule & { index?: number }, depth: number, match: Verdict) {
    if (!this.trace) return
    if (this.trace.conditions.length >= 128) {
      this.trace.truncated = true
      return
    }
    const step: RuleTrace['conditions'][number] = {
      depth,
      condition: publicEntry({ ...rule, index: rule.index ?? 0 }),
      type: safeType(rule.type),
      match
    }
    this.trace.conditions.push(step)
    return step
  }

  test(rule: Rule, depth = 0, noResolve = false): Promise<Verdict> {
    if (!this.trace) return this.evaluate(rule, depth, noResolve)
    const step = this.log(rule, depth, null)
    return this.evaluate(rule, depth, noResolve).then((match) => {
      if (step) {
        step.match = match
        const field = missingField(kind(rule.type), this.target)
        if (match === null) step.reason = field ? 'missing_' + field : 'unresolved'
        if (match === false)
          step.reason =
            field === 'ip' && (rule.noResolve || noResolve) ? 'no_resolve' : 'condition_false'
      }
      return match
    })
  }

  private async evaluate(rule: Rule, depth: number, noResolve: boolean): Promise<Verdict> {
    if (depth > 12) return null
    const type = kind(rule.type)
    if (type === 'match') return true
    if (!rule.payload || rule.payload.length > 4096) return null
    noResolve ||= !!rule.noResolve
    const payload = rule.payload.toLowerCase()
    const { domain, process, port, sourcePort, protocol } = this.target
    const ip = type.startsWith('src') ? this.target.sourceIp : this.target.ip
    if (noResolve && !ip && domain && ['ipcidr', 'ipcidr6', 'geoip', 'ipasn'].includes(type))
      return false
    switch (type) {
      case 'geosite': {
        if (!domain) return null
        const invert = payload.startsWith('!')
        const match = (
          await this.provider(invert ? payload.slice(1) : payload, depth + 1, false, true)
        ).match
        return match === null ? null : invert ? !match : match
      }
      case 'domainregex':
        return this.regex(rule.payload, domain)
      case 'processnameregex':
        return this.regex(rule.payload, process)
      case 'processpathregex':
        return this.regex(rule.payload, this.target.processPath)
      case 'processpath':
        return this.target.processPath ? this.target.processPath.toLowerCase() === payload : null
      case 'processpathwildcard':
        return this.target.processPath
          ? wildcard(payload, this.target.processPath.toLowerCase())
          : null
      case 'processnamewildcard':
        return process ? wildcard(payload, process.toLowerCase()) : null
      case 'inname':
        return this.target.inName
          ? rule.payload.split('/').some((name) => name.trim() === this.target.inName)
          : null
      case 'intype':
        return this.target.inType
          ? payload.split('/').some((name) => name.trim() === this.target.inType?.toLowerCase())
          : null
      case 'inport':
        return matchPort(payload, this.target.inPort) ?? null
      case 'ruleset':
        return (await this.provider(rule.payload, depth + 1, noResolve)).match
      case 'and':
      case 'or':
      case 'not': {
        const parts = children(type, rule.payload)
        if (!parts.length || (type === 'not' && parts.length !== 1)) return null
        let unknown = false
        for (const child of parts) {
          const match = await this.test(child, depth + 1, noResolve)
          if (match === null) unknown = true
          else if (type === 'not') return !match
          else if (match === (type === 'or')) return match
        }
        return unknown ? null : type === 'and'
      }
      case 'domain':
        return domain ? domain === payload : null
      case 'domainsuffix':
        return domain ? domain === payload || domain.endsWith('.' + payload) : null
      case 'domainkeyword':
        return domain?.includes(payload) ?? null
      case 'domainwildcard':
        return domain ? wildcard(payload, domain) : null
      case 'domainpattern':
        return domain ? domainPattern(payload, domain) : null
      case 'ipcidr':
      case 'ipcidr6':
      case 'srcipcidr':
      case 'srcipcidr6': {
        const key = subnetKey(payload)
        return ip && key ? (addressBits(ip)?.startsWith(key) ?? null) : null
      }
      case 'geoip':
      case 'srcgeoip':
      case 'ipasn':
      case 'srcipasn': {
        if (!ip) return null
        const location = await this.lookup(ip)
        if (!location) return null
        if (type.endsWith('asn'))
          return location.asn == null || !/^(as)?\d+$/.test(payload)
            ? null
            : location.asn === Number(payload.replace(/^as/, ''))
        const codes = [location.countryCode, ...location.tags].filter(Boolean)
        return codes.length ? codes.some((code) => code?.toLowerCase() === payload) : null
      }
      case 'destport':
      case 'dstport':
        return matchPort(payload, port) ?? null
      case 'srcport':
        return matchPort(payload, sourcePort) ?? null
      case 'processname':
        return process ? process.toLowerCase() === payload : null
      case 'network':
        return protocol && ['tcp', 'udp'].includes(payload)
          ? protocol.toLowerCase() === payload
          : null
      default:
        return null
    }
  }
}

export async function explainRuleSet(name: string, target: PredictionTarget): Promise<unknown> {
  const { match, entry } = await new Evaluation(target).provider(name)
  return {
    name: safeName(name),
    status: match === null ? 'unknown' : match ? 'matched' : 'no_match',
    entry: entry ?? null
  }
}

export async function predictRule(target: PredictionTarget): Promise<Record<string, unknown>> {
  const { rules } = await mihomoRules()
  return matchRule(rules, target)
}

export async function snapshot() {
  const [catalog, proxies] = await Promise.all([
    ruleCatalog().catch(() => null),
    mihomoProxies()
      .then((data) => data.proxies)
      .catch(() => null)
  ])
  return { catalog, proxies }
}

export async function matchRule(
  rules: RoutingRule[],
  input: Target,
  details = true,
  state?: Awaited<ReturnType<typeof snapshot>>,
  explain = false,
  deadline = performance.now() + 2500,
  timings?: ProviderTimings,
  trace?: RuleTrace
) {
  const target = normalize(input)
  const { catalog, proxies } = state ?? (await snapshot())
  const evaluation = new Evaluation(
    target,
    deadline,
    catalog ? Promise.resolve(catalog) : undefined,
    timings,
    trace
  )
  const offset = rules.length - (catalog?.rules.length ?? 0)
  let firstUnknown: ReturnType<typeof publicRule> | undefined
  let unknownCount = 0
  let tested = 0
  const skipped: { index: number; reason: string }[] = []
  const markUnknown = (rule: RoutingRule) => {
    firstUnknown ??= publicRule(rule)
    unknownCount++
  }
  type Hit = {
    rule: ReturnType<typeof publicRule>
    chain: string[]
    steps?: ReturnType<typeof route>['steps']
    via?: ReturnType<typeof publicRule>[]
    incomplete?: boolean
  }
  async function scan(list: RoutingRule[] | string[], via: RoutingRule[]): Promise<Hit | null> {
    for (let i = 0; i < list.length; i++) {
      if (++tested % 1024 === 0) await setImmediate()
      if (tested > 100000 || performance.now() > deadline) throw new Error('budget')
      const item = list[i]
      const rule = typeof item === 'string' ? configured(item, i) : item
      if (!rule) throw new Error('invalid')
      if (trace) {
        trace.conditions = []
        trace.truncated = false
      }
      if (rule.extra?.disabled || rule.proxy === 'PASS') {
        trace?.record(rule, via, rule.extra?.disabled ? 'disabled' : 'pass')
        continue
      }
      const type = kind(rule.type)
      const base =
        !via.length && rule.noResolve === undefined && catalog && offset >= 0
          ? configured(catalog.rules[rule.index - offset], rule.index)
          : null
      const condition = base && aligned(rule, base) ? base : rule
      if (type === 'subrule' || type === 'subrules') {
        const body = condition.payload.trim()
        const matches =
          body.startsWith('(') && body.endsWith(')')
            ? await evaluation.test(parseEntry(body.slice(1, -1), 0))
            : null
        if (matches === false) {
          trace?.record(rule, via, 'condition_false')
          continue
        }
        const nested = catalog?.subRules.get(rule.proxy)
        if (
          matches === null ||
          !Array.isArray(nested) ||
          via.length >= 8 ||
          via.some((parent) => parent.proxy === rule.proxy)
        ) {
          trace?.record(
            rule,
            via,
            matches === null
              ? 'unresolved'
              : !Array.isArray(nested)
                ? 'missing_subrule'
                : 'cycle_or_depth_limit'
          )
          markUnknown(rule)
          continue
        }
        trace?.record(rule, via, 'enter_subrule')
        const hit = await scan(nested, [...via, rule])
        if (hit) return hit
        continue
      }
      const provider =
        type === 'ruleset' ? await evaluation.provider(rule.payload, 0, condition.noResolve) : null
      const match = provider ? provider.match : await evaluation.test(condition)
      if (match === false) {
        trace?.record(
          rule,
          via,
          provider ? 'rule_set_no_match' : (trace.conditions[0]?.reason ?? 'condition_false')
        )
        continue
      }
      if (match === null) {
        trace?.record(
          rule,
          via,
          provider ? 'rule_set_unresolved' : (trace.conditions[0]?.reason ?? 'unresolved')
        )
        markUnknown(rule)
        continue
      }
      const decision = route(rule.proxy, proxies, explain)
      if (decision.pass || (target.protocol?.toLowerCase() === 'udp' && decision.udp === false)) {
        trace?.record(rule, via, decision.pass ? 'pass' : 'udp_unsupported')
        if (explain && skipped.length < 20)
          skipped.push({ index: rule.index, reason: decision.pass ? 'pass' : 'udp_unsupported' })
        continue
      }
      trace?.record(rule, via, 'matched')
      const candidate = {
        ...publicRule({ ...rule, noResolve: condition.noResolve }),
        ...(details && provider ? { entry: provider.entry ?? null } : {})
      }
      return {
        rule: candidate,
        chain: decision.chain,
        incomplete: decision.incomplete,
        ...(explain ? { steps: decision.steps } : {}),
        ...(via.length ? { via: via.map(publicRule) } : {})
      }
    }
    return null
  }
  const hit = await scan(rules, []).catch(() => false as const)
  if (hit === false) return { status: 'unknown', reason: 'budget_or_invalid_rule' }
  const context = explain ? { skipped, tested } : {}
  if (firstUnknown) {
    return {
      status: 'unknown',
      firstUnknown,
      unknownCount,
      ...context,
      ...(hit
        ? { candidate: hit.rule, candidateChain: hit.chain, steps: hit.steps, via: hit.via }
        : {})
    }
  }
  return hit ? { status: 'matched', ...context, ...hit } : { status: 'no_match', ...context }
}

async function observed(target: Target) {
  const snapshot = await mihomoGetConnections().catch(() => null)
  const matches: { rule: string; chain: (string | null)[]; protocol: string }[] = []
  for (const { metadata: m, chains, rule } of snapshot?.connections ?? []) {
    if (target.domain && ![m.host, m.sniffHost].some((h) => h?.toLowerCase() === target.domain))
      continue
    if (
      (target.ip && target.ip !== m.destinationIP) ||
      (target.port && target.port !== Number(m.destinationPort))
    )
      continue
    if (
      (target.sourceIp && target.sourceIp !== m.sourceIP) ||
      (target.sourcePort && target.sourcePort !== Number(m.sourcePort))
    )
      continue
    if (target.protocol && target.protocol.toLowerCase() !== m.network) continue
    if (
      (target.process && target.process.toLowerCase() !== m.process?.toLowerCase()) ||
      (target.processPath && target.processPath.toLowerCase() !== m.processPath?.toLowerCase())
    )
      continue
    if (
      (target.inName && target.inName !== m.inboundName) ||
      (target.inPort && target.inPort !== Number(m.inboundPort)) ||
      (target.inType && target.inType.toLowerCase() !== m.type?.toLowerCase())
    )
      continue
    matches.push({
      rule: safeType(rule),
      chain: chains.slice(-16).reverse().map(safeName),
      protocol: m.network
    })
    if (matches.length === 10) break
  }
  return { available: !!snapshot, matches }
}

export function registerRules(
  mcp: McpServer,
  result: (data: Record<string, unknown>) => { content: { type: 'text'; text: string }[] },
  isAuthorized: () => boolean,
  details = false,
  configRead = false
): void {
  const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
  const unavailable = () => fail('Perzike 内核暂不可用，或配置已变更。')

  async function read(
    run: (
      rules: ControllerRulesDetail[]
    ) => Record<string, unknown> | Promise<Record<string, unknown>>
  ) {
    try {
      if (!isAuthorized()) return unavailable()
      const { rules } = await mihomoRules()
      if (!isAuthorized()) return unavailable()
      const data = await run(rules)
      return isAuthorized() ? result(data) : unavailable()
    } catch {
      return unavailable()
    }
  }

  mcp.registerTool(
    'list_rules',
    {
      description: '按内核顺序分页查看规则，可按类型、策略和禁用状态筛选。敏感载荷已隐藏。',
      inputSchema: {
        type: z.string().min(1).max(40).optional(),
        proxy: z.string().min(1).max(128).optional(),
        disabled: z.boolean().optional(),
        offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
        limit: z.number().int().min(1).max(100).default(20)
      },
      annotations: readOnly
    },
    async ({ type, proxy, disabled, offset, limit }) =>
      read((rules) => {
        const page: ReturnType<typeof publicRule>[] = []
        let total = 0
        const filterType = type && kind(type)
        for (const rule of rules) {
          if (filterType && kind(rule.type) !== filterType) continue
          if (proxy && safeName(rule.proxy) !== proxy) continue
          if (disabled !== undefined && (rule.extra?.disabled ?? false) !== disabled) continue
          if (total >= offset && page.length < limit) page.push(publicRule(rule))
          total++
        }
        return { total, offset, rules: page }
      })
  )

  mcp.registerTool(
    'get_rule_statistics',
    {
      description:
        '统计规则和规则集命中情况，按命中量降序分页，zeroHitsOnly 仅筛选明确零命中的规则。',
      inputSchema: {
        zeroHitsOnly: z.boolean().default(false),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(20)
      },
      annotations: readOnly
    },
    async ({ zeroHitsOnly, offset, limit }) =>
      read((rules) => {
        const counts = () => ({
          total: 0,
          disabled: 0,
          hitCount: 0,
          missCount: 0,
          missingStats: 0,
          hitAt: null as string | null,
          missAt: null as string | null
        })
        const summary = counts()
        const sets = new Map<string, ReturnType<typeof counts>>()
        const ranked: ControllerRulesDetail[] = []
        const byType = new Map<string, ReturnType<typeof counts>>()
        for (const rule of rules) {
          if (zeroHitsOnly && rule.extra?.hitCount !== 0) continue
          ranked.push(rule)
          const type = safeType(rule.type)
          const { disabled, hitCount, missCount } = rule.extra ?? {}
          const hitAt = eventTime(rule.extra?.hitAt)
          const missAt = eventTime(rule.extra?.missAt)
          const group = byType.get(type) ?? counts()
          byType.set(type, group)
          const items = [summary, group]
          const name = kind(rule.type) === 'ruleset' && safeName(rule.payload)
          if (name) {
            const set = sets.get(name) ?? counts()
            sets.set(name, set)
            items.push(set)
          }
          for (const item of items) {
            item.total++
            if (disabled) item.disabled++
            item.hitCount += hitCount ?? 0
            item.missCount += missCount ?? 0
            item.hitAt = latest(item.hitAt, hitAt)
            item.missAt = latest(item.missAt, missAt)
            if (hitCount == null || missCount == null) item.missingStats++
          }
        }
        ranked.sort(
          (a, b) => (b.extra?.hitCount ?? -1) - (a.extra?.hitCount ?? -1) || a.index - b.index
        )
        const ruleSets = Array.from(sets, ([name, values]) => ({ name, ...values })).sort(
          (a, b) => b.hitCount - a.hitCount
        )
        return {
          ...summary,
          byType: Object.fromEntries(byType),
          offset,
          rules: ranked.slice(offset, offset + limit).map(publicRule),
          ruleSetCount: sets.size,
          ruleSets: ruleSets.slice(offset, offset + limit)
        }
      })
  )

  if (details) {
    const validTarget = targetSchema.refine(
      (t) => Object.values(t).some((v) => v !== undefined),
      '请至少提供一个匹配条件。'
    )
    mcp.registerTool(
      'explain_routing',
      {
        description:
          '按当前模式解释策略选择、固定、避让、UDP 跳过及链式代理。observed 为符合输入的活动连接，simulation 为静态推断，不发起网络请求。',
        inputSchema: targetSchema.shape,
        annotations: readOnly
      },
      async (input) =>
        read(async (rules) => {
          const target = normalize(validTarget.parse(input))
          const [state, core, evidence] = await Promise.all([
            snapshot(),
            mihomoConfig().catch(() => null),
            observed(target)
          ])
          const mode = core?.mode ?? 'unknown'
          const simulation =
            mode === 'global' || mode === 'direct'
              ? {
                  status: 'mode',
                  ...route(mode === 'global' ? 'GLOBAL' : 'DIRECT', state.proxies, true)
                }
              : await matchRule(rules, target, true, state, true)
          return { mode, simulation, observed: evidence }
        })
    )
    if (configRead)
      mcp.registerTool(
        'get_rule_source',
        {
          description:
            '按内核规则下标查询来源、生成配置下标、订阅或覆写 ID、临时前缀与提供者相对路径。仅返回脱敏信息。',
          inputSchema: { index: z.number().int().min(0) },
          annotations: readOnly
        },
        async ({ index }) =>
          read(async (rules) => {
            const rule = rules.find((item) => item.index === index)
            if (!rule) return { found: false }
            return {
              found: true,
              rule: publicRule(rule),
              ...(await sourceOf(rules, rule, await ruleCatalog()))
            }
          })
      )
    mcp.registerTool(
      'analyze_rules',
      {
        description:
          '静态检查同条件冲突、重复、域名后缀、网段与 MATCH 遮蔽、零命中及缺失引用。仅报告可识别的模式。',
        inputSchema: { limit: z.number().int().min(1).max(200).default(50) },
        annotations: readOnly
      },
      async ({ limit }) =>
        read(async (rules) => {
          const { catalog, proxies } = await snapshot()
          const providers = await mihomoRuleProviders()
            .then((data) => Object.values(data.providers))
            .catch(() => null)
          const flagged =
            providers?.filter((item) => !item.ruleCount || item.ruleCount >= 100000) ?? []
          return {
            ...analyze(rules, catalog, proxies, limit),
            statisticsScope: '命中统计来自当前内核，规则重载可能重置计数，起始时间未知。',
            providerHealth: providers
              ? {
                  total: flagged.length,
                  largeThreshold: 100000,
                  items: flagged.slice(0, limit).map((item) => ({
                    name: safeName(item.name),
                    entries: item.ruleCount,
                    status: item.ruleCount ? 'large' : 'empty_or_unavailable'
                  }))
                }
              : null
          }
        })
    )
    const shorthand = z.union([
      targetSchema.shape.ip.unwrap(),
      targetSchema.shape.domain.unwrap(),
      targetSchema.shape.url.unwrap()
    ])
    const batchItem = z.union([
      shorthand,
      targetSchema
        .extend({ expectedPolicy: z.string().min(1).max(128).optional() })
        .refine(({ expectedPolicy: _, ...target }) => validTarget.safeParse(target).success)
    ])
    function asTarget(item: z.infer<typeof batchItem>): Target {
      if (typeof item !== 'string') return item
      if (isIP(item)) return { ip: item }
      if (item.includes('://')) return { url: item }
      return { domain: item }
    }
    if (configRead) {
      const limit = z.number().int().min(1).max(100).default(30)
      mcp.registerTool(
        'find_unused_rules',
        {
          description:
            '分页列出内核统计中零命中的启用规则，按最少未命中次数筛选。统计缺失及禁用规则单独计数。',
          inputSchema: {
            limit,
            offset: z.number().int().min(0).max(100000).default(0),
            minMissCount: z.number().int().min(0).default(0)
          },
          annotations: readOnly
        },
        async ({ limit, offset, minMissCount }) =>
          read((rules) => unusedRules(rules, limit, offset, minMissCount, publicRule))
      )
      mcp.registerTool(
        'analyze_rule_conflicts',
        {
          description:
            '按主规则和各子规则独立检查重复条件、域名后缀、CIDR 和 MATCH 覆盖。静态候选可能受 UDP、解析状态及动态策略影响。',
          inputSchema: { limit },
          annotations: readOnly
        },
        async ({ limit }) =>
          read(async (rules) => {
            const { catalog, proxies } = await snapshot()
            const { issues, counts, scanned, skipped, truncated, incomplete } = analyze(
              rules,
              catalog,
              proxies,
              limit,
              true
            )
            return {
              issues,
              conflicts: counts.conflict,
              redundant: counts.shadowed,
              scanned,
              skipped,
              truncated,
              incomplete,
              subRulesAvailable: !!catalog,
              staticCandidates: true
            }
          })
      )
      mcp.registerTool(
        'simulate_config_change',
        {
          description:
            '只读模拟模式、规则替换或增删、策略组选择。removeIndexes 指原内核下标。传入最多32个目标，省略则重放近期连接。返回脱敏目标、前后命中规则、出口和前置链及策略转移统计。链路不完整时变化未知。',
          inputSchema: {
            changes: changesSchema,
            targets: z
              .array(z.union([shorthand, validTarget]))
              .min(1)
              .max(32)
              .optional(),
            historyLimit: z.number().int().min(1).max(32).default(16)
          },
          annotations: readOnly
        },
        async ({ changes, targets, historyLimit }) =>
          read(async (rules) => {
            const [state, core] = await Promise.all([snapshot(), mihomoConfig().catch(() => null)])
            return simulate(
              rules,
              state,
              core?.mode,
              changes,
              targets?.map((item) => normalize(asTarget(item))),
              historyLimit,
              matchRule,
              isAuthorized
            )
          })
      )
    }
    mcp.registerTool(
      'batch_match_rules',
      {
        description:
          '按顺序模拟最多 32 个域名、IP、URL 或目标对象。支持共用 port、protocol，单项 expectedPolicy 核对命中规则的目标策略。',
        inputSchema: {
          targets: z.array(batchItem).min(1).max(32),
          port,
          protocol: targetSchema.shape.protocol
        },
        annotations: readOnly
      },
      async ({ targets, port, protocol }) =>
        read(async (rules) => {
          const state = await snapshot()
          const results: Record<string, unknown>[] = []
          const summary = {
            direct: 0,
            proxy: 0,
            rejected: 0,
            unknown: 0,
            unmatched: 0,
            mismatches: 0
          }
          const deadline = performance.now() + 5000
          for (const target of targets) {
            if (!isAuthorized()) throw new Error()
            const outcome = await matchRule(
              rules,
              { port, protocol, ...asTarget(target) },
              true,
              state,
              false,
              deadline
            )
            const expected = typeof target === 'object' ? target.expectedPolicy : undefined
            const matchesExpected =
              expected && 'rule' in outcome && outcome.rule?.proxy
                ? outcome.rule.proxy === expected
                : null
            if (matchesExpected === false) summary.mismatches++
            const node = 'chain' in outcome && !outcome.incomplete ? outcome.chain?.at(-1) : null
            if (outcome.status === 'no_match') summary.unmatched++
            else if (!node) summary.unknown++
            else if (node === 'DIRECT') summary.direct++
            else if (['REJECT', 'REJECT-DROP'].includes(node)) summary.rejected++
            else summary.proxy++
            results.push({ ...outcome, ...(expected && { matchesExpected }) })
          }
          return { simulation: true, assumedMode: 'rule', results, summary }
        })
    )
    mcp.registerTool(
      'benchmark_rule_matching',
      {
        description:
          '循环模拟输入目标，测量本地匹配耗时（含首次索引，排除内核快照请求）。最多 200 次，约 3 秒截止。',
        inputSchema: {
          targets: z.array(batchItem).min(1).max(32),
          iterations: z.number().int().min(1).max(200).default(20)
        },
        annotations: readOnly
      },
      async ({ targets, iterations }) =>
        read(async (rules) => {
          const state = await snapshot()
          const samples: number[] = []
          const timings: ProviderTimings = new Map()
          let unknown = 0
          const start = performance.now()
          const deadline = start + 3000
          while (samples.length < iterations && performance.now() < deadline) {
            if (!isAuthorized()) throw new Error()
            const before = performance.now()
            const outcome = await matchRule(
              rules,
              asTarget(targets[samples.length % targets.length]),
              false,
              state,
              false,
              deadline,
              timings
            )
            samples.push(performance.now() - before)
            if (outcome.status === 'unknown') unknown++
            if (samples.length % 10 === 0) await setImmediate()
          }
          const elapsedMs = performance.now() - start
          const firstPassMs = samples.slice(0, targets.length).reduce((total, ms) => total + ms, 0)
          const subsequent = samples.slice(targets.length)
          const indexes = [...timings].map(([name, data]) => ({
            name: name.startsWith('geosite:') ? safeName(name.slice(8)) : safeName(name),
            ...data
          }))
          samples.sort((a, b) => a - b)
          const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1]
          return {
            simulation: true,
            iterations,
            completed: samples.length,
            unknown,
            unknownRatio: unknown / samples.length,
            firstPassMs,
            firstSampleMs: samples[0],
            firstPassSamples: Math.min(targets.length, samples.length),
            repeatedMeanMs: subsequent.length
              ? subsequent.reduce((a, b) => a + b, 0) / subsequent.length
              : null,
            indexedEntries: indexes.reduce((sum, index) => sum + index.entries, 0),
            estimatedIndexBytes: indexes.reduce((sum, index) => sum + index.estimatedBytes, 0),
            slowestRuleSets: indexes.sort((a, b) => b.elapsedMs - a.elapsedMs).slice(0, 10),
            elapsedMs,
            meanMs: samples.reduce((a, b) => a + b, 0) / samples.length,
            p50Ms: percentile(0.5),
            p95Ms: percentile(0.95),
            p99Ms: percentile(0.99),
            maxMs: samples.at(-1)
          }
        })
    )
    mcp.registerTool(
      'search_rule_set',
      {
        description:
          '按关键词搜索当前工作目录的本地规则集条目。支持 MRS，name 可限定规则集或传 geosite:cn，index 从 0 开始，跳过敏感条目。',
        inputSchema: {
          name: z.string().trim().min(1).max(128).optional(),
          query: z.string().trim().min(1).max(128),
          offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
          limit: z.number().int().min(1).max(100).default(20)
        },
        annotations: readOnly
      },
      async ({ name, query, offset, limit }) => {
        try {
          if (!isAuthorized()) return unavailable()
          const catalog = await ruleCatalog()
          const names = name ? [name] : Array.from(catalog.providers.keys()).slice(0, 128)
          const deadline = performance.now() + 4000
          let truncated = !name && catalog.providers.size > 128
          const entries: Array<{ name: string } & NonNullable<ReturnType<typeof publicEntry>>> = []
          const skipped: string[] = []
          let total = 0
          const needle = query.toLowerCase()
          search: for (const key of names) {
            if (performance.now() > deadline) {
              truncated = true
              break
            }
            if (!safeName(key) && !/^geosite:[a-z0-9@!_.-]{1,100}$/i.test(key)) continue
            if (!isAuthorized()) return unavailable()
            const index = await (
              /^geosite:/i.test(key) ? catalog.geosite(key.slice(8)) : catalog.get(key)
            ).catch(() => null)
            if (!index) {
              skipped.push(key)
              continue
            }
            for (let i = 0; i < index.lines.length; i++) {
              if (i && i % 8192 === 0) {
                if (performance.now() > deadline) {
                  truncated = true
                  break search
                }
                await setImmediate()
              }
              if (!index.lines[i].toLowerCase().includes(needle)) continue
              const entry = publicEntry(index.entry(i))
              if (
                !entry ||
                (index.behavior === 'classical' &&
                  !(entry.type + ',' + entry.payload).toLowerCase().includes(needle))
              )
                continue
              if (total >= offset && entries.length < limit) entries.push({ name: key, ...entry })
              total++
            }
          }
          return isAuthorized()
            ? result({ total, offset, entries, skipped, truncated })
            : unavailable()
        } catch {
          return unavailable()
        }
      }
    )
  }

  mcp.registerTool(
    'match_rule',
    {
      description:
        '按 rule 模式静态模拟，支持 URL、MRS/text/yaml、GEOSITE、GEOIP、IP-ASN、SUB-RULE、正则、processPath 和 inName/inType/inPort。URL 默认 TCP，可指定 UDP。ip、port 为目标地址和端口，process 为进程名。前置规则缺少输入或无法判断时返回 unknown，候选规则和当前策略链仅供参考。',
      inputSchema: targetSchema.shape,
      annotations: readOnly
    },
    async (target) => {
      if (Object.values(target).every((value) => value === undefined)) {
        return fail('请至少提供一个匹配条件。')
      }
      return read(async (rules) => ({
        simulation: true,
        assumedMode: 'rule',
        ...(await matchRule(rules, target, details))
      }))
    }
  )
}
