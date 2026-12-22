import { z } from 'zod'
import { defaultControledMihomoConfig } from '../utils/template'
import { safeName } from './mcpRuleSet'

export const restrictedSections = [
  'dns',
  'tun',
  'sniffer',
  'proxy-providers',
  'rule-providers',
  'sub-rules',
  'proxies',
  'listeners',
  'geox-url'
] as const
type Restricted = (typeof restrictedSections)[number]
type Config = Record<string, unknown>

const flag = z.boolean()
const interval = z.number().int().min(60).max(31536000)
const geoKeys = ['geoip', 'geosite', 'mmdb', 'asn'] as const
// The application can reuse the template object as its mutable settings.
const geoDefaults = { ...defaultControledMihomoConfig['geox-url'] }
export const policies = {
  dns: {
    ipv6: flag,
    'prefer-h3': flag,
    'respect-rules': flag,
    'use-hosts': flag,
    'use-system-hosts': flag,
    'enhanced-mode': z.enum(['fake-ip', 'redir-host', 'normal'])
  },
  tun: {
    mtu: z.number().int().min(1280).max(9000),
    stack: z.enum(['system', 'mixed', 'gvisor']),
    'strict-route': flag
  },
  sniffer: {
    enable: flag,
    'parse-pure-ip': flag,
    'override-destination': flag,
    'force-dns-mapping': flag
  },
  'proxy-providers': { interval },
  'rule-providers': { interval },
  proxies: { udp: flag, tfo: flag, mptcp: flag },
  listeners: { udp: z.literal(false) },
  'geox-url': Object.fromEntries(geoKeys.map((key) => [key, z.literal('default')]))
}

function mapping(value: unknown): Config {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('需要映射')
  return value as Config
}

function visibleKey(key: string) {
  return !!safeName(key) && !!key.trim() && !['__proto__', 'constructor', 'prototype'].includes(key)
}

function project(section: Exclude<Restricted, 'sub-rules'>, row: Config) {
  const result: Config = {}
  for (const [key, schema] of Object.entries(policies[section])) {
    if (!Object.hasOwn(row, key)) continue
    const value = row[key]
    if (section === 'geox-url') {
      const standard = geoDefaults[key as (typeof geoKeys)[number]]
      result[key] = standard && value === standard ? 'default' : 'custom'
    } else if (schema.safeParse(value).success || (key === 'udp' && typeof value === 'boolean')) {
      result[key] = value
    }
  }
  if (section === 'dns' || section === 'tun') {
    if (typeof row.enable === 'boolean') result.enable = row.enable
  }
  return result
}

export function readRestricted(
  section: Restricted,
  value: unknown,
  offset: number,
  rule: z.ZodTypeAny
) {
  if (section === 'proxies' || section === 'listeners') {
    const rows = Array.isArray(value) ? value : []
    return {
      total: rows.length,
      offset,
      value: rows.slice(offset, offset + 50).map((item, index) => {
        const row = mapping(item)
        return {
          index: offset + index,
          name: safeName(row.name as string),
          ...project(section, row)
        }
      })
    }
  }
  const entries = mapping(value ?? {})
  if (section === 'proxy-providers' || section === 'rule-providers' || section === 'sub-rules') {
    const all = Object.entries(entries)
    const page = all.slice(offset, offset + 50)
    const visible = page.filter(([key]) => visibleKey(key))
    const rows = visible.map(([key, item]) => {
      if (section !== 'sub-rules') return [key, project(section, mapping(item))]
      const rules = Array.isArray(item) ? item : []
      const preview = rules
        .slice(0, 50)
        .map((line, index) => (rule.safeParse(line).success ? line : { keepIndex: index }))
      return [key, { total: rules.length, rules: preview }]
    })
    return {
      value: Object.fromEntries(rows),
      total: all.length,
      offset,
      hidden: page.length - visible.length
    }
  }
  const result = project(section, entries)
  return {
    value: result,
    total: Object.keys(entries).length,
    hidden: Object.keys(entries).length - Object.keys(result).length
  }
}

export type Edit = { path: (number | string)[]; value: unknown }

export function indexed(key: string, rows: unknown) {
  if (!Array.isArray(rows) || !/^(0|[1-9]\d{0,7})$/.test(key) || Number(key) >= rows.length)
    throw new Error('条目不存在')
  return Number(key)
}

export function patchEntries(value: unknown) {
  const entries = Object.entries(mapping(value))
  if (!entries.length || entries.length > 100) throw new Error('补丁条目数无效')
  return entries
}

export function restrictedEdits(
  section: Restricted,
  original: unknown,
  input: unknown,
  rule: z.ZodTypeAny
) {
  const edits: Edit[] = []
  function fields(
    kind: Exclude<Restricted, 'sub-rules'>,
    row: Config,
    patch: unknown,
    path: Edit['path']
  ) {
    const schema: Record<string, z.ZodTypeAny> = policies[kind]
    for (const [key, raw] of patchEntries(patch)) {
      if (!Object.hasOwn(schema, key)) throw new Error('字段不可编辑')
      let value = schema[key].parse(raw)
      if (kind === 'geox-url') {
        value = geoDefaults[key as (typeof geoKeys)[number]]
        if (!value) throw new Error('缺少默认地址')
      }
      if (Object.hasOwn(row, key) && typeof row[key] !== typeof value)
        throw new Error('字段类型无效')
      edits.push({ path: [...path, key], value })
    }
  }
  if (section === 'proxies' || section === 'listeners') {
    for (const [key, patch] of patchEntries(input)) {
      const index = indexed(key, original)
      const row = mapping((original as unknown[])[index])
      if (
        section === 'listeners' &&
        (!['mixed', 'socks'].includes(String(row.type)) || typeof row.udp !== 'boolean')
      )
        throw new Error('只能关闭已有 mixed/socks 监听器的 UDP')
      fields(section, row, patch, [index])
    }
  } else if (
    section === 'proxy-providers' ||
    section === 'rule-providers' ||
    section === 'sub-rules'
  ) {
    const entries = mapping(original)
    for (const [key, patch] of patchEntries(input)) {
      if (!visibleKey(key) || !Object.hasOwn(entries, key)) throw new Error('条目不存在')
      const row = entries[key]
      if (section === 'sub-rules') {
        for (const [position, line] of patchEntries(patch)) {
          const index = indexed(position, row)
          rule.parse((row as unknown[])[index])
          edits.push({ path: [key, index], value: rule.parse(line) })
        }
      } else {
        const provider = mapping(row)
        if (provider.type !== 'http') throw new Error('仅支持已有 HTTP 提供者')
        fields(section, provider, patch, [key])
      }
    }
  } else fields(section, original === undefined ? {} : mapping(original), input, [])
  if (edits.length > 100) throw new Error('补丁过大')
  return edits
}
