import { isIP } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { CST, isMap, isScalar, isSeq, parseDocument, type ParsedNode } from 'yaml'
import { z } from 'zod'
import { parseYaml } from '../utils/yaml'
import { safeName } from './mcpRuleSet'
import { applyEdits } from './mcpSectionPatch'
import {
  indexed,
  patchEntries,
  readRestricted,
  restrictedEdits,
  restrictedSections,
  type Edit
} from './mcpSectionPolicy'

export const sectionName = z.enum([
  'rules',
  'proxy-groups',
  'hosts',
  'profile',
  ...restrictedSections
])
type Section = z.infer<typeof sectionName>
type Config = Record<string, unknown>

export function profileObject(source: string): Config {
  const config = parseYaml<Config>(source)
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Object.keys(config).length)
    throw new Error('配置格式无效')
  return config
}

const name = z.string().refine((value) => !!safeName(value) && !!value.trim())
const host = z
  .string()
  .regex(/^[\p{L}\p{N}.*_+-]{1,254}$/u)
  .refine((value) => !['constructor', 'prototype', '__proto__', '<<'].includes(value))
const address = z.union([host, z.string().refine((value) => !!isIP(value) && !value.includes('%'))])
const hostValue = z.union([address, z.array(address).min(1).max(32)])
function visibleHost([key, item]: [string, unknown]) {
  return host.safeParse(key).success && hostValue.safeParse(item).success
}
const group = z
  .object({
    name,
    type: z.enum(['select', 'fallback', 'url-test', 'load-balance', 'relay']),
    proxies: z.array(name).max(500).optional(),
    use: z.array(name).max(100).optional(),
    'include-all': z.boolean().optional(),
    'include-all-proxies': z.boolean().optional(),
    'include-all-providers': z.boolean().optional(),
    interval: z.number().int().nonnegative().optional(),
    tolerance: z.number().int().nonnegative().optional(),
    hidden: z.boolean().optional(),
    lazy: z.boolean().optional(),
    'disable-udp': z.boolean().optional()
  })
  .strict()
const rule = z
  .string()
  .max(512)
  .refine((line) => {
    const parts = line.split(',').map((part) => part.trim())
    if (parts.at(-1) === 'no-resolve') parts.pop()
    if (!safeName(parts.at(-1) || '')) return false
    if (parts[0] === 'MATCH') return parts.length === 2
    if (parts.length !== 3) return false
    if (/^(?:SRC-|DST-|IN-)?(?:IP-CIDR6?|PORT)$/.test(parts[0]))
      return /^[0-9a-fA-F.:/+-]{1,256}$/.test(parts[1])
    return (
      /^(DOMAIN(-SUFFIX|-KEYWORD|-WILDCARD)?|GEOSITE|GEOIP|IP-ASN|RULE-SET|PROCESS-NAME|NETWORK)$/.test(
        parts[0]
      ) && /^[\p{L}\p{N} ._()*?+-]{1,256}$/u.test(parts[1])
    )
  })
const settings = z
  .object({
    'store-selected': z.boolean().optional(),
    'store-fake-ip': z.boolean().optional()
  })
  .strict()
const keep = z.object({ keepIndex: z.number().int().nonnegative() }).strict()

export function listSections(config: Config) {
  return sectionName.options.map((section) => {
    const value = config[section]
    return {
      section,
      present: Object.hasOwn(config, section),
      count: Array.isArray(value) ? value.length : Object.keys(value ?? {}).length
    }
  })
}

export function readSection(config: Config, section: Section, offset: number) {
  const value = config[section]
  if (section === 'profile') return { value: settings.parse(value ?? {}), total: 1 }
  if (section === 'hosts') {
    const entries = Object.entries(value ?? {})
    const page = entries.slice(offset, offset + 50)
    const visible = page.filter(visibleHost)
    return {
      value: Object.fromEntries(visible),
      total: entries.length,
      offset,
      hidden: page.length - visible.length
    }
  }
  if (section !== 'rules' && section !== 'proxy-groups')
    return readRestricted(section, value, offset, rule)
  const rows = Array.isArray(value) ? value : []
  const schema = section === 'rules' ? rule : group
  const page = rows.slice(offset, offset + 50).map((item, index) => {
    if (section === 'proxy-groups' && (item?.proxies?.length > 50 || item?.use?.length > 50))
      return { keepIndex: offset + index }
    const parsed = schema.safeParse(item)
    return parsed.success ? parsed.data : { keepIndex: offset + index }
  })
  return { value: page, total: rows.length, offset }
}

function renderRows(
  source: string,
  node: ParsedNode | null | undefined,
  rows: unknown[],
  retained: Map<number, number>,
  newline: string
) {
  const token = isSeq(node) ? node.srcToken : undefined
  const block = token?.type === 'block-seq'
  const lines = rows.map((row, index) => {
    const original = retained.get(index)
    if (original === undefined) return (block ? '- ' : '') + JSON.stringify(row)
    const item = token?.items[original]
    if (!item || !isSeq(node)) throw new Error('无法保留条目原文')
    if (block) {
      const dash = item.start.findIndex((part) => part.type === 'seq-item-ind')
      if (dash < 0) throw new Error('无法保留条目原文')
      return CST.stringify({ ...item, start: item.start.slice(dash) }).replace(/\r?\n$/, '')
    }
    const range = node.items[original]?.range
    if (!range) throw new Error('无法保留条目原文')
    const prop = item.start.find((part) => part.type === 'anchor' || part.type === 'tag')
    return source.slice(prop?.offset ?? range[0], range[1])
  })
  if (block && lines.length) return lines.join(newline + ' '.repeat(token.indent))
  return '[' + lines.join(', ') + ']'
}

function sectionEdits(config: Config, section: Section, input: unknown) {
  const original = config[section]
  const edits: Edit[] = []
  if (section === 'rules' || section === 'proxy-groups') {
    for (const [key, patch] of patchEntries(input)) {
      const index = indexed(key, original)
      const row = (original as unknown[])[index]
      if (section === 'rules') {
        rule.parse(row)
        edits.push({ path: [index], value: rule.parse(patch) })
      } else {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('代理组无效')
        const allowed = group.pick({
          interval: true,
          tolerance: true,
          hidden: true,
          lazy: true,
          'disable-udp': true
        })
        for (const [field, value] of patchEntries(allowed.parse(patch)))
          edits.push({ path: [index, field], value })
      }
    }
  } else if (section === 'profile' || section === 'hosts') {
    const values =
      section === 'profile' ? settings.parse(input) : z.record(host, address).parse(input)
    for (const [key, value] of patchEntries(values)) {
      if (section === 'hosts' && original && Object.hasOwn(original, key))
        address.parse((original as Config)[key])
      edits.push({ path: [key], value })
    }
  } else edits.push(...restrictedEdits(section, original, input, rule))
  return edits
}

export type SectionPatch = { section: Section; patch: Config }

export function patchSections(source: string, config: Config, patches: SectionPatch[]) {
  const grouped = new Map<Section, Edit[]>()
  const paths = new Set<string>()
  for (const [index, { section, patch }] of patches.entries()) {
    let edits: Edit[]
    try {
      edits = sectionEdits(config, section, patch)
    } catch {
      throw new Error(`第 ${index + 1} 项 ${section} 的字段、类型或取值不允许。`)
    }
    const group = grouped.get(section) ?? []
    for (const edit of edits) {
      const key = JSON.stringify([section, ...edit.path])
      if (paths.has(key)) throw new Error(`第 ${index + 1} 项与前项冲突：${key}`)
      paths.add(key)
      if (paths.size > 100) throw new Error('事务最多修改 100 个字段。')
      group.push(edit)
    }
    grouped.set(section, group)
  }
  return applyEdits(
    source,
    config,
    Array.from(grouped, ([section, edits]) => ({ section, edits })),
    profileObject
  )
}

export function patchSection(source: string, config: Config, section: Section, input: unknown) {
  const edits = sectionEdits(config, section, input)
  const result = applyEdits(source, config, [{ section, edits }], profileObject)
  return { ...result, modified: result.modified.map(({ path, value }) => ({ path, value })) }
}

export function replaceSection(source: string, config: Config, section: Section, input: unknown) {
  let value: unknown
  const retained = new Map<number, number>()
  if (section === 'profile') value = settings.parse(input)
  else if (section === 'hosts') {
    if (!Object.entries(config.hosts ?? {}).every(visibleHost))
      throw new Error('hosts 含隐藏条目，无法全量替换')
    value = z.record(host, hostValue).parse(input)
    if (Object.keys(value as Config).length > 5000) throw new Error('条目过多')
  } else if (section === 'rules' || section === 'proxy-groups') {
    const rows = z
      .array(z.unknown())
      .max(section === 'rules' ? 50000 : 500)
      .parse(input)
    const original = config[section]
    const schema = section === 'rules' ? rule : group
    const kept = new Set<number>()
    value = rows.map((row, index) => {
      if (typeof row === 'object' && row && 'keepIndex' in row) {
        const { keepIndex } = keep.parse(row)
        if (!Array.isArray(original) || keepIndex >= original.length) throw new Error('条目不存在')
        if (kept.has(keepIndex)) throw new Error('重复保留条目')
        kept.add(keepIndex)
        retained.set(index, keepIndex)
        return original[keepIndex]
      }
      return schema.parse(row)
    })
  } else throw new Error('此段只允许局部修改')
  // Preserve YAML scalars (including numeric-looking credentials), comments and anchors.
  const document = parseDocument(source, { merge: true, keepSourceTokens: true })
  if (document.errors.length || !isMap(document.contents)) throw new Error('配置格式无效')
  const root = document.contents
  const node = root.items.find(({ key }) => isScalar(key) && key.value === section)?.value
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  let replacement = Array.isArray(value)
    ? renderRows(source, node, value, retained, newline)
    : JSON.stringify(value)
  let result: string
  if (node?.range) {
    const [start, end] = node.range
    if (start === end) replacement = ' ' + replacement
    if (
      isSeq(node) &&
      node.srcToken?.type === 'block-seq' &&
      !node.srcToken.indent &&
      replacement === '[]'
    )
      replacement = '  []'
    if (end > start && source[end - 1] === '\n') replacement += newline
    result = source.slice(0, start) + replacement + source.slice(end)
  } else if (root.flow) {
    const start = root.range[0] + 1
    result =
      source.slice(0, start) +
      JSON.stringify(section) +
      ': ' +
      replacement +
      ', ' +
      source.slice(start)
  } else {
    const end = root.range[1]
    const indent = ' '.repeat(root.srcToken?.indent ?? 0)
    const prefix = source[end - 1] === '\n' ? '' : newline
    result =
      source.slice(0, end) +
      prefix +
      indent +
      section +
      ': ' +
      replacement +
      newline +
      source.slice(end)
  }
  if (!isDeepStrictEqual(profileObject(result), { ...config, [section]: value }))
    throw new Error('关联字段变化')
  return result
}

function entrySummary(field: string, item: unknown) {
  if (item === undefined) return null
  if (field === 'routing.rulesCount') return rule.safeParse(item).success ? item : { hidden: true }
  if (field === 'routing.hostsCount' && Array.isArray(item)) {
    const [key, value] = item
    return host.safeParse(key).success && hostValue.safeParse(value).success
      ? { key, value }
      : { hidden: true }
  }
  if (!item || typeof item !== 'object') return { hidden: true }
  const row = item as Record<string, unknown>
  const type = typeof row.type === 'string' && /^[a-z0-9-]{1,32}$/i.test(row.type) ? row.type : null
  const members = Array.isArray(row.proxies) ? row.proxies : []
  return {
    name: safeName(row.name as string),
    type,
    members: members.slice(0, 12).map(safeName),
    count: members.length
  }
}

export function entryChanges(field: string, before: unknown, after: unknown) {
  if (
    ![
      'routing.rulesCount',
      'routing.proxy-groupsCount',
      'routing.proxiesCount',
      'routing.hostsCount'
    ].includes(field)
  )
    return {}
  const entries = (value: unknown) => (Array.isArray(value) ? value : Object.entries(value ?? {}))
  const left = entries(before)
  const right = entries(after)
  const changes: { index: number; before: unknown; after: unknown }[] = []
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    if (isDeepStrictEqual(left[index], right[index])) continue
    if (changes.length === 20) return { entries: changes, truncated: true }
    changes.push({
      index,
      before: entrySummary(field, left[index]),
      after: entrySummary(field, right[index])
    })
  }
  return { entries: changes, truncated: false }
}
