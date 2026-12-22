import { createHash, randomUUID } from 'node:crypto'
import { readHistory, writeHistory } from './mcpConfigStore'

export type RuleOrigin = { source: 'profile' | 'override' | 'controlled'; id?: string }

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export function profileSourceHash(item?: ProfileItem): string {
  return contentHash(JSON.stringify([item?.type, item?.url, item?.substore]))
}

let generation = 0

// YAML merges mutate the input. Keep only the previous stage's comparison data.
function snapshot(config: MihomoConfig) {
  const entries = (value: unknown) =>
    Array.isArray(value) ? value.map((item) => JSON.stringify(item)) : []
  const dns = new Map(
    Object.entries(config.dns ?? {}).map(([key, value]) => [key, JSON.stringify(value)])
  )
  return {
    rules: Array.isArray(config.rules) ? ([...config.rules] as string[]) : [],
    nodes: entries(config.proxies),
    groups: entries(config['proxy-groups']),
    proxyProviders: JSON.stringify(config['proxy-providers']),
    ruleProviders: JSON.stringify(config['rule-providers']),
    hosts: JSON.stringify(config.hosts),
    dns
  }
}

// Match equal occurrences in order, including duplicates. JS can recreate an
// identical rule, so origins describe value continuity, not object identity.
function compare(before: string[], after: string[], prepend = 0) {
  if (
    after.length >= before.length + prepend &&
    before.every((value, index) => after[index + prepend] === value)
  ) {
    return {
      indices:
        after.length === before.length
          ? null
          : after.map((_, index) =>
              index >= prepend && index < before.length + prepend ? index - prepend : undefined
            ),
      summary: {
        before: before.length,
        after: after.length,
        added: after.length - before.length,
        removed: 0,
        reordered: false
      }
    }
  }
  const positions = new Map<string, number[]>()
  for (let i = before.length - 1; i >= 0; i--) {
    const list = positions.get(before[i])
    if (list) list.push(i)
    else positions.set(before[i], [i])
  }
  let added = 0
  let last = -1
  let reordered = false
  const indices = after.map((value) => {
    const match = positions.get(value)?.pop()
    if (match === undefined) added++
    else {
      if (match < last) reordered = true
      last = match
    }
    return match
  })
  return {
    indices,
    summary: {
      before: before.length,
      after: after.length,
      added,
      removed: before.length + added - after.length,
      reordered
    }
  }
}

function changes(
  before: ReturnType<typeof snapshot>,
  after: ReturnType<typeof snapshot>,
  prepend: number
) {
  const rules = compare(before.rules, after.rules, prepend)
  const dnsKeys = new Set([...before.dns.keys(), ...after.dns.keys()])
  const changed = [...dnsKeys].filter((key) => before.dns.get(key) !== after.dns.get(key))
  return {
    indices: rules.indices,
    impact: {
      rules: rules.summary,
      nodes: compare(before.nodes, after.nodes).summary,
      groups: compare(before.groups, after.groups).summary,
      proxyProvidersChanged: before.proxyProviders !== after.proxyProviders,
      ruleProvidersChanged: before.ruleProviders !== after.ruleProviders,
      dns: {
        changedFields: changed.length,
        hostsChanged: before.hosts !== after.hosts,
        fields: changed.filter((key) =>
          [
            'enable',
            'ipv6',
            'prefer-h3',
            'use-hosts',
            'use-system-hosts',
            'fake-ip-filter-mode',
            'enhanced-mode',
            'nameserver',
            'default-nameserver',
            'proxy-server-nameserver',
            'direct-nameserver',
            'nameserver-policy',
            'fake-ip-filter',
            'fallback',
            'respect-rules'
          ].includes(key)
        )
      }
    }
  }
}

export function compareOverrideConfigs(before: MihomoConfig, after: MihomoConfig) {
  return changes(snapshot(before), snapshot(after), 0).impact
}

type Stage = {
  id: string
  hash: string
  failed: boolean
  impact: ReturnType<typeof changes>['impact']
}

type Execution = {
  runId: string
  profileId: string
  id: string
  time: number
  durationMs: number
  error: 'script_failed' | 'read_or_merge_failed' | null
  impact?: Stage['impact']
}
const historyFile = '.mcp-override-executions'
let executions: Execution[] = []
let pending: Promise<void> | undefined
let persisted = false
function loadExecutions() {
  return (pending ??= readHistory<Execution[]>(historyFile).then((rows) => {
    if (Array.isArray(rows)) {
      executions = rows.slice(0, 300)
      persisted = true
    }
  }))
}
function saveExecutions(rows: Execution[]) {
  if (!rows.length) return
  pending = loadExecutions()
    .then(async () => {
      executions = [...rows.reverse(), ...executions].slice(0, 300)
      persisted = await writeHistory(historyFile, executions)
    })
    .catch(() => {
      persisted = false
    })
}
export async function executionHistory(limit: number, profileId?: string, id?: string) {
  await loadExecutions()
  const rows = executions.filter(
    (row) => (!profileId || row.profileId === profileId) && (!id || row.id === id)
  )
  return { persisted, total: rows.length, entries: rows.slice(0, limit) }
}

export function traceOverrides(profileId: string, config: MihomoConfig) {
  const runId = randomUUID()
  const records: Execution[] = []
  function recordExecution(
    id: string,
    durationMs: number,
    error: Execution['error'],
    impact?: Stage['impact']
  ) {
    if (![id, profileId].every((key) => /^[a-zA-Z0-9_-]{1,128}$/.test(key))) return
    records.push({
      runId,
      profileId,
      id,
      time: Date.now(),
      durationMs: Math.round(durationMs * 100) / 100,
      error,
      impact
    })
    if (records.length > 300) records.shift()
  }
  let previous = snapshot(config)
  const original: RuleOrigin = { source: 'profile', id: profileId }
  let origins = previous.rules.map(() => original)
  const stages: Stage[] = []
  function advance(next: MihomoConfig, origin: RuleOrigin, prepend = 0) {
    const current = snapshot(next)
    const { indices, impact } = changes(previous, current, prepend)
    if (indices) origins = indices.map((index) => (index === undefined ? origin : origins[index]))
    previous = current
    return impact
  }
  return {
    record(
      next: MihomoConfig,
      id: string,
      content: string,
      failed: boolean,
      prepend: number,
      durationMs: number
    ) {
      const impact = advance(next, { source: 'override', id }, prepend)
      recordExecution(id, durationMs, failed ? 'script_failed' : null, impact)
      stages.push({ id, hash: contentHash(content), failed, impact })
    },
    error(id: string, durationMs: number) {
      recordExecution(id, durationMs, 'read_or_merge_failed')
      saveExecutions(records)
    },
    finish(next: MihomoConfig) {
      saveExecutions(records)
      const controlled = advance(next, { source: 'controlled' })
      return {
        profileId,
        stages,
        controlled,
        origins,
        generatedAt: Date.now(),
        generation: ++generation
      }
    }
  }
}
