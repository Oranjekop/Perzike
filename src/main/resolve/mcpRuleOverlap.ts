import { setImmediate } from 'node:timers/promises'
import {
  kind,
  publicEntry,
  ruleCatalog,
  safeName,
  subnetKey,
  type Entry,
  type RuleIndex
} from './mcpRuleSet'

function coveredBy(entry: Entry, other: RuleIndex) {
  const type = kind(entry.type)
  const value = entry.payload.toLowerCase()
  if (
    type === 'domain' ||
    type === 'domainsuffix' ||
    (type === 'domainpattern' && value.startsWith('.') && !value.includes('*'))
  ) {
    if (type === 'domain' && other.domain.has(value)) return other.domain.get(value)
    const base = type === 'domainpattern' ? value.slice(1) : value
    for (let suffix = base; suffix; suffix = suffix.slice(suffix.indexOf('.') + 1)) {
      if (other.suffix.has(suffix)) return other.suffix.get(suffix)
      if ((suffix !== base || type === 'domainpattern') && other.subdomains.has(suffix))
        return other.subdomains.get(suffix)
      if (!suffix.includes('.')) break
    }
    return
  }
  if (type === 'ipcidr' || type === 'ipcidr6') {
    const bits = subnetKey(value)
    if (!bits) return
    for (const length of other.lengths) {
      if (length > bits.length) continue
      const index = other.prefixes.get(bits.slice(0, length))
      if (index != null) return index
    }
    return
  }
  if (type === 'ipasn' && /^(as)?\d+$/.test(value))
    return other.asns.get(String(Number(value.replace(/^as/, ''))))
  return null
}

export async function overlap(left: string, right: string, limit: number) {
  if (!safeName(left) || !safeName(right) || left === right) return { status: 'invalid_pair' }
  const catalog = await ruleCatalog()
  const a = await catalog.get(left)
  const b = await catalog.get(right)
  const deadline = performance.now() + 500
  async function compare(source: RuleIndex, other: RuleIndex) {
    const examples: { entry: Entry | null; coveredBy: Entry | null }[] = []
    let covered = 0
    let unsupported = 0
    let scanned = 0
    for (; scanned < source.lines.length; scanned++) {
      if (scanned % 512 === 0) {
        if (performance.now() > deadline) break
        await setImmediate()
      }
      const entry = source.entry(scanned)
      const index = coveredBy(entry, other)
      if (index === null) unsupported++
      else if (index != null) {
        covered++
        if (examples.length < limit)
          examples.push({ entry: publicEntry(entry), coveredBy: publicEntry(other.entry(index)) })
      }
    }
    return {
      total: source.lines.length,
      scanned,
      covered,
      unsupported,
      examples,
      incomplete:
        scanned < source.lines.length ||
        unsupported > 0 ||
        other.rest.some(
          (entry) => kind(entry.type) !== 'domainpattern' || entry.payload.includes('*')
        )
    }
  }
  return {
    left,
    right,
    leftCoveredByRight: await compare(a, b),
    rightCoveredByLeft: await compare(b, a)
  }
}
