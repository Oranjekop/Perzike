import { setImmediate } from 'node:timers/promises'
import { load } from 'js-yaml'
import { isScalar, isSeq, LineCounter, parseDocument } from 'yaml'
import {
  getCurrentProfileStr,
  getOverrideProfileStr,
  getRawProfileStr,
  getRuntimeConfigStr,
  getRuleOrigins
} from '../core/factory'
import { getAvoidanceSnapshot } from './mcpPolicies'
import { kind, ruleCatalog, safeName, subnetKey, addressBits, children } from './mcpRuleSet'

type Catalog = Awaited<ReturnType<typeof ruleCatalog>>
type Proxies = ControllerProxies['proxies']
export type RoutingRule = Omit<ControllerRulesDetail, 'extra'> & {
  extra?: ControllerRulesDetail['extra']
  noResolve?: boolean
}

export function configured(line: string, index: number): RoutingRule | null {
  if (typeof line !== 'string' || line.length > 4096) return null
  const fields = line.split(',').map((part) => part.trim())
  const type = fields.shift() ?? ''
  let noResolve = false
  while (fields.length > 2 && fields.at(-1) === 'no-resolve') {
    noResolve = true
    fields.pop()
  }
  const proxy = fields.pop()
  if (!proxy || !type || (!fields.length && kind(type) !== 'match')) return null
  return { index, type, payload: fields.join(','), proxy, noResolve, size: 1 }
}

export function aligned(rule: RoutingRule, configuredRule: RoutingRule | null) {
  if (!configuredRule || configuredRule.proxy !== rule.proxy) return false
  const normalized = (type: string) =>
    kind(type)
      .replace(/^subrules$/, 'subrule')
      .replace(/ipcidr6$/, 'ipcidr')
  const key = normalized(rule.type)
  return (
    key === normalized(configuredRule.type) &&
    (['match', 'or', 'and', 'not'].includes(key) ||
      rule.payload.toLowerCase() === configuredRule.payload.toLowerCase())
  )
}

// Equal text at an earlier stage is evidence of presence, not proof of origin.
// Only the generation trace can attribute duplicate rules to individual overrides.
function stagePositions(text: string, line: string) {
  if (!text || text.length > 8 * 1024 * 1024) return null
  try {
    const config = load(text) as { rules?: unknown }
    if (!Array.isArray(config?.rules)) return null
    const indices: number[] = []
    let total = 0
    for (let i = 0; i < config.rules.length; i++) {
      if (config.rules[i] !== line) continue
      if (total++ < 10) indices.push(i)
    }
    return { total, indices }
  } catch {
    return null
  }
}

async function yamlPositions(text: string, line: string, exactIndex?: number) {
  if (!text || text.length > 16 * 1024 * 1024) return null
  const locations: { index: number; line: number; column: number }[] = []
  let total = 0
  // Generated profiles have one block sequence item per line. Avoid building
  // a document tree for large subscriptions or unrelated provider payloads.
  if (text.length > 256 * 1024) {
    const header = /^(?:rules|'rules'|"rules"):[ \t]*(?:#.*)?\r?$/m.exec(text)
    if (!header) return null
    let index = 0
    let row = 1
    let indent: number | undefined
    for (let pos = 0; pos < text.length; row++) {
      if (row % 4096 === 0) await setImmediate()
      const end = text.indexOf('\n', pos)
      const start = pos
      pos = end < 0 ? text.length : end + 1
      if (start <= header.index) continue
      const body = text.slice(start, pos).trimEnd()
      if (!body || /^\s*#/.test(body)) continue
      if (/^[^\s-]/.test(body)) break
      const item = /^( *)-[ \t]+/.exec(body)
      if (!item || (indent !== undefined && indent !== item[1].length)) return null
      indent = item[1].length
      const scalar = body.slice(item[0].length)
      const quoted = /^['"]/.test(scalar)
      if (
        (exactIndex === undefined || index === exactIndex) &&
        (scalar === line ||
          (!quoted && scalar.startsWith(line) && /^\s+#/.test(scalar.slice(line.length))) ||
          (quoted &&
            scalar.length <= 8192 &&
            (scalar.includes(line) || /\\|''/.test(scalar)) &&
            load(scalar) === line))
      ) {
        if (total++ < 10) locations.push({ index, line: row, column: item[0].length + 1 })
      }
      if (index++ === exactIndex) break
    }
  } else {
    const lineCounter = new LineCounter()
    const doc = parseDocument(text, { lineCounter, logLevel: 'silent' })
    const rules = doc.get('rules', true)
    if (doc.errors.length || !isSeq(rules)) return null
    rules.items.forEach((item, index) => {
      if (exactIndex !== undefined && index !== exactIndex) return
      if (!isScalar(item) || item.value !== line || !item.range || total++ >= 10) return
      const { line: row, col } = lineCounter.linePos(item.range[0])
      locations.push({ index, line: row, column: col })
    })
  }
  return { total, locations }
}

export async function sourceOf(
  rules: ControllerRulesDetail[],
  rule: ControllerRulesDetail,
  catalog: Catalog,
  locate = false
) {
  const offset = rules.length - catalog.rules.length
  const index = rule.index - offset
  const origins = getRuleOrigins()
  const origin = origins[index]
  const base = configured(catalog.rules[index], index)
  const known = offset >= 0 && aligned(rule, base) && origins.length === catalog.rules.length
  const temporary =
    index < 0 &&
    offset <= 50 &&
    catalog.rules.every((line, i) => aligned(rules[i + offset], configured(line, i)))
  const name = kind(rule.type) === 'ruleset' ? safeName(rule.payload) : null
  const positions: Record<string, ReturnType<typeof stagePositions>> = {}
  type Locations = Awaited<ReturnType<typeof yamlPositions>>
  const stagesWithLocations: Record<string, Locations> = {}
  if (known && locate) {
    const [raw, current, override, generated] = await Promise.all([
      getRawProfileStr(),
      getCurrentProfileStr(),
      getOverrideProfileStr(),
      getRuntimeConfigStr()
    ])
    const parsed = new Map<string, Locations>()
    for (const [stage, text] of Object.entries({ generated, raw, current, override })) {
      try {
        if (stage === 'generated')
          stagesWithLocations[stage] = await yamlPositions(text, catalog.rules[index], index)
        else {
          if (!parsed.has(text)) parsed.set(text, await yamlPositions(text, catalog.rules[index]))
          stagesWithLocations[stage] = parsed.get(text) ?? null
        }
      } catch {
        stagesWithLocations[stage] = null
      }
    }
  } else if (known) {
    const [raw, current, override] = await Promise.all([
      getRawProfileStr(),
      getCurrentProfileStr(),
      getOverrideProfileStr()
    ])
    const stages = { raw, current, override }
    const parsed = new Map<string, ReturnType<typeof stagePositions>>()
    for (const [stage, text] of Object.entries(stages)) {
      if (!parsed.has(text)) parsed.set(text, stagePositions(text, catalog.rules[index]))
      positions[stage] = parsed.get(text) ?? null
    }
  }
  const relativePath = name ? await catalog.location(name).catch(() => null) : null
  if (known && origins !== getRuleOrigins()) throw new Error()
  return {
    source: temporary ? 'temporary' : known ? (origin?.source ?? 'unknown') : 'unknown',
    inferred: temporary,
    id: known && origin?.id ? safeName(origin.id) : null,
    generatedIndex: known ? index : null,
    ...(locate ? { stages: stagesWithLocations } : { positions }),
    noResolve: known ? base?.noResolve : null,
    provider: name ? { name, relativePath } : null
  }
}

const groupReasons: Partial<Record<MihomoProxyType, string>> = {
  Selector: 'selected',
  URLTest: 'latency',
  Fallback: 'fallback',
  LoadBalance: 'load_balance_snapshot',
  Relay: 'relay'
}

export function route(policy: string, proxies: Proxies | null, explain = false) {
  const chain: string[] = []
  const steps: Record<string, unknown>[] = []
  const avoided = explain ? getAvoidanceSnapshot() : []
  let udp: boolean | null = null
  let pass = false
  let incomplete = false
  while (policy) {
    if (chain.length >= 16 || chain.includes(policy) || !safeName(policy)) {
      incomplete = true
      break
    }
    chain.push(policy)
    const current = proxies && Object.hasOwn(proxies, policy) ? proxies[policy] : null
    if (!current) {
      incomplete = !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'].includes(policy)
      pass = policy === 'PASS'
      break
    }
    if (current.udp === false) udp = false
    else udp ??= current.udp
    const group = 'now' in current
    const fixed = group && current.fixed ? safeName(current.fixed) : null
    const next = group ? current.now : current['dialer-proxy']
    let reason = next ? 'dialer-proxy' : 'outbound'
    if (group) reason = fixed && fixed === next ? 'fixed' : (groupReasons[current.type] ?? 'group')
    if (explain)
      steps.push({
        name: policy,
        type: safeName(current.type),
        reason,
        fixed,
        udp: current.udp,
        alive: current.alive,
        delayMs: current.history?.at(-1)?.delay || null,
        candidateCount: group ? current.all?.length : undefined,
        candidates: group
          ? current.all?.slice(0, 16).map((name) => {
              const candidate = proxies && Object.hasOwn(proxies, name) ? proxies[name] : null
              return {
                name: safeName(name),
                alive: candidate?.alive,
                delayMs: candidate?.history?.at(-1)?.delay || null
              }
            })
          : undefined,
        next: next ? safeName(next) : null,
        avoided: avoided
          .filter((a) => a.group === policy)
          .slice(0, 32)
          .map((a) => ({ node: safeName(a.node), mode: a.mode }))
      })
    if (current.type === 'Pass') pass = true
    if (group && (!next || current.type === 'LoadBalance')) incomplete = true
    policy = next
  }
  return { chain, steps, udp, pass, incomplete }
}

export function analyze(
  rules: RoutingRule[],
  catalog: Catalog | null,
  proxies: Proxies | null,
  limit: number,
  conflictsOnly = false
) {
  const issues: Record<string, unknown>[] = []
  const counts = {
    shadowed: 0,
    conflict: 0,
    zeroHits: 0,
    missingProvider: 0,
    missingPolicy: 0,
    possibleDnsLookup: 0,
    missingSubRule: 0
  }
  const add = (kind: keyof typeof counts, index: number, earlier?: number, scope?: string) => {
    if (conflictsOnly) return
    counts[kind]++
    if (issues.length < limit)
      issues.push({ kind, index, earlier, scope: scope ? safeName(scope) : undefined })
  }
  let scanned = 0
  let skipped = 0
  let incomplete = false
  const passPolicies = new Map<string, boolean>()
  const deadline = performance.now() + 500
  function inspect(list: RoutingRule[], scope?: string) {
    const exact = new Map<string, RoutingRule>()
    const suffixes = new Map<string, RoutingRule>()
    const prefixes = new Map<string, RoutingRule>()
    let fallback: RoutingRule | undefined
    for (const rule of list) {
      if (scanned >= 100000 || (conflictsOnly && performance.now() > deadline)) {
        incomplete = true
        return
      }
      scanned++
      const { index, payload, proxy } = rule
      const type = kind(rule.type)
      if (rule.extra?.disabled) continue
      if (rule.extra?.hitCount === 0) add('zeroHits', index, undefined, scope)
      const sub = type === 'subrules' || type === 'subrule'
      if (conflictsOnly) {
        if (!passPolicies.has(proxy)) passPolicies.set(proxy, route(proxy, proxies).pass)
        if (
          passPolicies.get(proxy) ||
          sub ||
          payload.length > 4096 ||
          (!payload && type !== 'match')
        ) {
          skipped++
          continue
        }
      }
      if (sub) {
        if (catalog && !catalog.subRules.has(proxy)) add('missingSubRule', index, undefined, scope)
      } else if (
        proxies &&
        !Object.hasOwn(proxies, proxy) &&
        !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'].includes(proxy)
      )
        add('missingPolicy', index, undefined, scope)
      function checkProvider(key: string, value: string, depth: number) {
        if (depth > 12 || !catalog || value.length > 4096) return
        if (key === 'ruleset' && !catalog.providers.has(value))
          add('missingProvider', index, undefined, scope)
        if (['and', 'or', 'not'].includes(key)) {
          for (const child of children(key, value))
            checkProvider(kind(child.type), child.payload, depth + 1)
        }
      }
      if (!conflictsOnly) checkProvider(type, payload, 0)
      if (['ipcidr', 'ipcidr6', 'geoip', 'ipasn'].includes(type)) {
        const position = index - (rules.length - (catalog?.rules.length ?? 0))
        const source =
          scope !== undefined
            ? rule
            : catalog && position >= 0
              ? configured(catalog.rules[position], index)
              : null
        if (source && aligned(rule, source) && !source.noResolve)
          add('possibleDnsLookup', index, undefined, scope)
      }
      if (proxy === 'PASS' || sub || payload.length > 4096) continue
      const value =
        type.startsWith('domain') && !type.endsWith('regex') ? payload.toLowerCase() : payload
      const key = type + ',' + (type === 'match' ? '' : value)
      const duplicate = exact.get(key)
      let previous = fallback ?? duplicate
      if (type === 'domain' || type === 'domainsuffix') {
        let suffix = value
        while (!previous && suffix) {
          previous = suffixes.get(suffix)
          if (!suffix.includes('.')) break
          suffix = suffix.slice(suffix.indexOf('.') + 1)
        }
        if (type === 'domainsuffix' && !previous) suffixes.set(value, rule)
      }
      if (/^(src)?ipcidr6?$/.test(type)) {
        const bits = subnetKey(value) ?? addressBits(value)
        const family = type.startsWith('src') ? 'src' : 'dst'
        if (bits) {
          for (let i = 1; i <= bits.length && !previous; i++)
            previous = prefixes.get(family + bits.slice(0, i))
          if (!previous) prefixes.set(family + bits, rule)
        }
      }
      if (conflictsOnly && previous) {
        const samePolicy = previous.proxy === proxy
        if (samePolicy) counts.shadowed++
        else counts.conflict++
        if (issues.length < limit) {
          issues.push({
            kind: samePolicy ? 'redundant' : 'conflict',
            scope: scope === undefined ? null : safeName(scope),
            earlier: previous.index,
            earlierPolicy: safeName(previous.proxy),
            index,
            policy: safeName(proxy),
            reason:
              previous === fallback
                ? 'match'
                : previous === duplicate
                  ? 'duplicate'
                  : type.startsWith('domain')
                    ? 'domain_suffix'
                    : 'cidr'
          })
        }
        continue
      }
      if (previous) add('shadowed', index, previous.index, scope)
      if (duplicate && duplicate.proxy !== proxy) add('conflict', index, duplicate.index, scope)
      if (!duplicate) exact.set(key, rule)
      if (type === 'match') fallback ??= rule
    }
  }
  inspect(rules)
  for (const [scope, lines] of catalog?.subRules ?? []) {
    if (incomplete || scanned >= 100000) {
      incomplete = true
      break
    }
    if (Array.isArray(lines)) {
      const sample = lines.slice(0, 100000 - scanned)
      const parsed = sample.map(configured).filter((r) => r !== null)
      skipped += sample.length - parsed.length
      scanned += sample.length - parsed.length
      incomplete ||= sample.length < lines.length
      inspect(parsed, scope)
    }
  }
  return {
    counts,
    issues,
    scanned,
    skipped,
    incomplete,
    truncated: incomplete || Object.values(counts).reduce((a, b) => a + b, 0) > issues.length,
    providerCheck: !!catalog,
    policyCheck: !!proxies
  }
}
