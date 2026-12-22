import { Script } from 'node:vm'
import { getOverride } from '../config/override'
import { getProfileStr } from '../config/profile'
import { deepMerge } from '../utils/merge'
import { parseYaml } from '../utils/yaml'
import { compareOverrideConfigs, contentHash } from './mcpOverridesTrace'

type Source = { id: string; ext: OverrideItem['ext']; hash: string }

function validPatch(patch: Partial<MihomoConfig>) {
  if (typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) return false
  for (const [key, value] of Object.entries(patch)) {
    const field = key.replace(/^\+|[!+]$/g, '')
    if (['rules', 'proxies', 'proxy-groups'].includes(field)) {
      if (!Array.isArray(value)) return false
      if (field === 'rules' && value.some((rule) => typeof rule !== 'string')) return false
    }
    if (['dns', 'hosts', 'proxy-providers', 'rule-providers'].includes(field)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    }
  }
  return true
}

export async function inspectOverride(source: Source) {
  const content = await getOverride(source.id, source.ext)
  if (contentHash(content) !== source.hash) throw new Error()
  const check = source.ext === 'js' ? 'syntax' : 'yamlMapping'
  if (!content.trim()) return { valid: false, check }
  try {
    if (source.ext === 'js') {
      // Compile only. Running even the top-level statements can invoke fetch or write logs.
      new Script(content)
      return { valid: true, check }
    }
    const patch = parseYaml<Partial<MihomoConfig>>(content)
    if (!validPatch(patch)) return { valid: false, check }
    return { valid: true, check, patch }
  } catch {
    return { valid: false, check }
  }
}

export async function compareOverrides(profileId: string, right: Source, left?: Source) {
  const to = await inspectOverride(right)
  const from = left && (await inspectOverride(left))
  if (!to.valid || (from && !from.valid)) return { available: false, reason: 'invalid_override' }
  if (!to.patch || (from && !from.patch))
    return { available: false, reason: 'javascript_not_executed' }
  const raw = await getProfileStr(profileId)
  const base = parseYaml<MihomoConfig>(raw)
  if (typeof base !== 'object' || Array.isArray(base)) throw new Error()
  const before = from?.patch ? deepMerge(structuredClone(base), from.patch, true) : base
  const after = deepMerge(from ? base : structuredClone(base), to.patch, true)
  return {
    available: true,
    profileVersion: contentHash(raw),
    fromId: left?.id ?? null,
    toId: right.id,
    impact: compareOverrideConfigs(before, after)
  }
}
