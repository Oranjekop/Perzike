import { safeName } from './mcpLabels'
import { configured } from './mcpRouting'

type Config = Record<string, unknown>
type Location = (string | number)[]
type Reference = { from: Location; target: string; kind: string; resolved: boolean }
type Finding = { kind: string; at: Location; first: Location }
const builtins = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL'])

export function configDependencies(config: Config, name?: string, offset = 0, analyze = false) {
  const definitions = new Map<string, Location>()
  const references: Reference[] = []
  const findings: Finding[] = []
  const missing: Reference[] = []
  let total = 0
  let issues = 0
  let unresolved = 0
  let hidden = 0
  function finding(kind: string, at: Location, first: Location) {
    if (issues++ >= offset && findings.length < 100) findings.push({ kind, at, first })
  }
  function define(kind: string, value: unknown, at: Location) {
    const key = safeName(value as string)
    if (!key) return
    const id = kind + ':' + key
    const first = definitions.get(id)
    if (first) finding('duplicate_name', at, first)
    else definitions.set(id, at)
  }
  function reference(from: Location, kind: string, value: unknown) {
    const target = safeName(value as string)
    if (!target) {
      hidden++
      return
    }
    if (name && target !== name) return
    const resolved =
      definitions.has(kind + ':' + target) || (kind === 'policy' && builtins.has(target))
    if (!resolved) {
      unresolved++
      if (missing.length < 20) missing.push({ from, kind, target, resolved })
    }
    if (total++ >= offset && references.length < 100)
      references.push({ from, kind, target, resolved })
  }
  for (const section of ['proxies', 'proxy-groups']) {
    const rows = config[section]
    if (Array.isArray(rows)) rows.forEach((row, i) => define('policy', row?.name, [section, i]))
  }
  for (const section of ['rule-providers', 'proxy-providers', 'sub-rules']) {
    for (const key of Object.keys(config[section] ?? {})) define(section, key, [section, key])
  }
  const groups = config['proxy-groups']
  if (Array.isArray(groups))
    groups.forEach((group, index) => {
      for (const field of ['proxies', 'use']) {
        const members = group?.[field]
        if (!Array.isArray(members)) continue
        const seen = new Map<string, Location>()
        members.forEach((member, i) => {
          const path = ['proxy-groups', index, field, i]
          reference(path, field === 'use' ? 'proxy-providers' : 'policy', member)
          if (!analyze) return
          const first = seen.get(member)
          if (first) finding('duplicate_member', path, first)
          else seen.set(member, path)
        })
      }
    })
  function rules(rows: unknown, base: Location) {
    if (!Array.isArray(rows)) return
    const conditions = new Map<string, { target: string; path: Location }>()
    let match: Location | undefined
    rows.forEach((line, index) => {
      const path = [...base, index]
      if (match) finding('after_match', path, match)
      const parsed = configured(line, index)
      if (!parsed) {
        hidden++
        return
      }
      const { proxy: target, type, payload, noResolve } = parsed
      reference(path, type === 'SUB-RULE' ? 'sub-rules' : 'policy', target)
      if (type === 'RULE-SET') reference([...path, 'provider'], 'rule-providers', payload)
      if (!analyze) return
      if (type === 'MATCH') match ??= path
      const condition = JSON.stringify([type, payload, noResolve])
      const first = conditions.get(condition)
      if (first)
        finding(first.target === target ? 'duplicate_rule' : 'conflicting_target', path, first.path)
      else conditions.set(condition, { target, path })
    })
  }
  rules(config.rules, ['rules'])
  for (const [key, rows] of Object.entries(config['sub-rules'] ?? {})) {
    if (safeName(key)) rules(rows, ['sub-rules', key])
    else hidden++
  }
  return {
    definitions: definitions.size,
    offset,
    total,
    unresolved,
    missing,
    hidden,
    references,
    issues,
    findings
  }
}
