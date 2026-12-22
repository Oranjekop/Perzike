import { realpath, stat, open } from 'node:fs/promises'
import { safeName } from './mcpLabels'
import { isIP } from 'node:net'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { geoGroups, geoLines, readMrs } from './mcpRuleSetBinary'
import { load } from 'js-yaml'
import { getAppConfig } from '../config'
import { getProfileConfig } from '../config/profile'
import { mihomoProfileWorkDir, mihomoWorkDir } from '../utils/dirs'

export function kind(type: string): string {
  return type.replace(/-/g, '').toLowerCase()
}

export { safeName } from './mcpLabels'

type Provider = {
  path?: string
  behavior: string
  format?: string
  type: string
  payload?: string[]
}
export type Entry = { noResolve?: boolean; type: string; payload: string; index: number }

export function parseEntry(line: string, index: number): Entry {
  const comma = line.indexOf(',')
  if (comma < 0) return { type: 'Unknown', payload: '', index }
  let type = line.slice(0, comma).trim()
  let payload = line.slice(comma + 1).trim()
  if (kind(type).endsWith('regex')) return { type, payload, index }
  if (!['and', 'or', 'not'].includes(kind(type))) {
    const [value, ...options] = payload.split(',').map((part) => part.trim())
    if (options.some((option) => option !== 'no-resolve' && option !== 'src')) type = 'Unknown'
    if (options.includes('src')) type = 'SRC-' + type
    if (options.includes('no-resolve')) return { type, payload: value, index, noResolve: true }
    payload = value
  }
  return { type, payload, index }
}

function entryFor(behavior: string, line: string, index: number): Entry {
  if (behavior === 'classical') return parseEntry(line, index)
  if (behavior === 'ipcidr')
    return { type: line.includes(':') ? 'IP-CIDR6' : 'IP-CIDR', payload: line, index }
  if (line.startsWith('+.') && !line.includes('*'))
    return { type: 'DOMAIN-SUFFIX', payload: line.slice(2), index }
  return {
    type: line.includes('*') || line.startsWith('.') ? 'DomainPattern' : 'DOMAIN',
    payload: line,
    index
  }
}

// Controller payloads use &&, || and !. Classical files use commas between children.
export function children(type: string, payload: string): Entry[] {
  if (!payload.startsWith('(') || !payload.endsWith(')')) return []
  let body = payload.slice(1, -1).trim()
  if (type === 'not' && body.startsWith('!')) body = body.slice(1).trim()
  const rules: Entry[] = []
  let depth = 0,
    start = 0
  for (let i = 0; i < body.length; i++) {
    if (depth === 0 && body[i] !== '(') return []
    if (body[i] === '(') depth++
    if (body[i] === ')' && --depth === 0) {
      rules.push(parseEntry(body.slice(start + 1, i), rules.length))
      if (i === body.length - 1) break
      const separator = /^\s*(,|&&|\|\|)\s*/.exec(body.slice(i + 1))
      if (!separator || (separator[1] !== ',' && separator[1] !== (type === 'and' ? '&&' : '||')))
        return []
      i += separator[0].length
      start = i + 1
      if (start >= body.length) return []
    }
  }
  return depth === 0 ? rules : []
}

export function publicEntry(entry: Entry, depth = 0): Entry | null {
  const { type, payload, index } = entry
  const key = kind(type)
  if (payload.length > 512 || !/^[a-z0-9-]+$/i.test(type)) return null
  if (/^(src)?ipcidr6?$/.test(key)) {
    if (!/^[a-f0-9.:]+\/\d{1,3}$/i.test(payload)) return null
  } else if (/^(src|dst|dest|in)port$/.test(key)) {
    if (!/^[0-9/-]+$/.test(payload)) return null
  } else if (/^(and|or|not)$/.test(key)) {
    const parts = children(key, payload)
    if (depth >= 12 || !parts.length || parts.some((part) => !publicEntry(part, depth + 1)))
      return null
  } else if (
    !/^(domain(suffix|pattern|wildcard|keyword)?|processname|network|inname|intype|geosite|(src)?(geoip|ipasn)|ruleset)$/.test(
      key
    ) ||
    !/^[\p{L}\p{N} ._()*?+-]+$/u.test(payload)
  )
    return null
  return { index, type, payload, ...(entry.noResolve ? { noResolve: true } : {}) }
}

// Include the family in each prefix key, including /0.
export function addressBits(ip: string): string | null {
  if (isIP(ip) === 4)
    return (
      '4' +
      ip
        .split('.')
        .map((part) => Number(part).toString(2).padStart(8, '0'))
        .join('')
    )
  if (isIP(ip) !== 6 || ip.includes('%')) return null
  const [left, right] = new URL('http://[' + ip + ']').hostname.slice(1, -1).split('::')
  const first = left ? left.split(':') : []
  const last = right ? right.split(':') : []
  const words = [...first, ...Array(8 - first.length - last.length).fill('0'), ...last]
  return '6' + words.map((word) => parseInt(word, 16).toString(2).padStart(16, '0')).join('')
}

export function subnetKey(cidr: string): string | null {
  const match = /^([^/]+)\/(\d{1,3})$/.exec(cidr)
  if (!match) return null
  const bits = addressBits(match[1])
  const length = Number(match[2]) + 1
  return bits && length <= bits.length ? bits.slice(0, length) : null
}

export class RuleIndex {
  readonly domain = new Map<string, number>()
  weight = 0
  readonly suffix = new Map<string, number>()
  readonly subdomains = new Map<string, number>()
  readonly prefixes = new Map<string, number>()
  readonly lengths = new Set<number>()
  readonly asns = new Map<string, number>()
  firstAsn = Infinity
  readonly rest: Entry[] = []
  constructor(
    readonly behavior: string,
    readonly lines: string[]
  ) {}

  entry(index: number): Entry {
    return entryFor(this.behavior, this.lines[index], index)
  }

  buildMs = 0
  builtAt = 0

  async build(): Promise<this> {
    const started = performance.now()
    for (let i = 0; i < this.lines.length; i++) {
      if (i && i % 4096 === 0) await setImmediate()
      // Account for strings, map entries and the optional binary subnet prefix.
      this.weight += this.lines[i].length * 2 + 160
      if (this.weight > 96 * 1024 * 1024) throw new Error()
      const entry = this.entry(i)
      const type = kind(entry.type)
      const value = entry.payload.toLowerCase()
      if (type === 'domain' || type === 'domainsuffix') {
        const map = type === 'domain' ? this.domain : this.suffix
        if (!map.has(value)) map.set(value, i)
      } else if (type === 'domainpattern' && value.startsWith('.') && !value.includes('*')) {
        if (!this.subdomains.has(value.slice(1))) this.subdomains.set(value.slice(1), i)
      } else if (type === 'ipcidr' || type === 'ipcidr6') {
        const key = subnetKey(value)
        if (!key) throw new Error()
        this.weight += key.length * 2
        this.lengths.add(key.length)
        if (!this.prefixes.has(key)) this.prefixes.set(key, i)
      } else if (type === 'ipasn' && /^(as)?\d+$/.test(value)) {
        this.firstAsn = Math.min(i, this.firstAsn)
        const key = String(Number(value.replace(/^as/, '')))
        if (!this.asns.has(key)) this.asns.set(key, i)
      } else this.rest.push(entry)
    }
    this.builtAt = performance.now()
    this.buildMs = this.builtAt - started
    return this
  }
}

const refreshMs = 2000
const maxBytes = 16 * 1024 * 1024
type FileCache<T> = {
  weight?: number
  version?: string
  value?: Promise<T>
  next?: number
  pending?: Promise<T>
}

async function localFile(root: string, relative: string) {
  if (
    !relative ||
    relative.length > 1024 ||
    /[:\0]/.test(relative) ||
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/).includes('..')
  )
    throw new Error()
  const file = await realpath(path.resolve(root, relative))
  const local = path.relative(root, file)
  if (!local || local.startsWith('..') || path.isAbsolute(local)) throw new Error()
  return { file, local }
}

// Coalesce concurrent readers and throttle metadata checks, including failed reads.
async function cached<T>(
  cache: FileCache<T>,
  root: string,
  relative: string,
  parse: (data: Buffer) => Promise<T>,
  limit = maxBytes
): Promise<T> {
  if (cache.pending && Date.now() < (cache.next ?? 0)) return cache.pending
  cache.next = Date.now() + refreshMs
  cache.pending = (async () => {
    const { file } = await localFile(root, relative)
    const info = await stat(file)
    if (!info.isFile() || info.size > limit) throw new Error()
    const version = [file, info.ino, info.size, info.mtimeMs, info.ctimeMs].join('|')
    if (cache.version !== version || !cache.value) {
      cache.version = version
      cache.value = open(file, 'r').then(async (handle) => {
        try {
          const data = Buffer.alloc(info.size)
          const { bytesRead } = await handle.read(data, 0, info.size, 0)
          if (bytesRead !== info.size) throw new Error()
          return parse(data)
        } finally {
          await handle.close()
        }
      })
      cache.value.catch(() => {
        if (cache.version === version) delete cache.value
      })
    }
    return cache.value
  })()
  return cache.pending
}

class Catalog {
  private files = new Map<string, FileCache<RuleIndex>>()
  private geo: FileCache<ReturnType<typeof geoGroups>> = {}
  private groups?: ReturnType<typeof geoGroups>
  private sites = new Map<string, Promise<RuleIndex>>()

  async geosite(selector: string) {
    const groups = await cached(
      this.geo,
      this.root,
      'geosite.dat',
      async (data) => geoGroups(data),
      32 * 1024 * 1024
    )
    if (this.groups !== groups) {
      this.sites.clear()
      this.groups = groups
    }
    let result = this.sites.get(selector)
    if (!result) {
      if (this.sites.size >= 4) this.sites.delete(this.sites.keys().next().value!)
      result = geoLines(groups, selector).then((lines) => new RuleIndex('classical', lines).build())
      this.sites.set(selector, result)
    }
    return result
  }

  async location(name: string) {
    const relative = this.providers.get(name)?.path
    if (!relative) return null
    const { local } = await localFile(this.root, relative)
    const parts = local.split(path.sep)
    return !path.isAbsolute(local) && parts.every((part) => part !== '..' && safeName(part))
      ? parts.join('/')
      : null
  }

  constructor(
    private root: string,
    readonly providers: Map<string, Provider>,
    readonly rules: string[],
    readonly subRules: Map<string, string[]>
  ) {}

  async get(name: string): Promise<RuleIndex> {
    const provider = this.providers.get(name)
    if (!provider || !['domain', 'classical', 'ipcidr'].includes(provider.behavior))
      throw new Error()
    const build = async (lines: unknown) => {
      if (
        !Array.isArray(lines) ||
        lines.length > 400000 ||
        lines.some((line) => typeof line !== 'string' || line.length > 4096)
      )
        throw new Error()
      const index = await new RuleIndex(
        provider.behavior,
        lines
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#') && !line.startsWith('//'))
      ).build()
      cache.weight = index.weight
      let weight = 0
      for (const [key, entry] of Array.from(this.files).reverse()) {
        weight += entry.weight ?? 0
        if (weight > 112 * 1024 * 1024) this.files.delete(key)
      }
      return index
    }
    const cache: FileCache<RuleIndex> = this.files.get(name) ?? {}
    this.files.delete(name)
    this.files.set(name, cache)
    if (this.files.size > 8) this.files.delete(this.files.keys().next().value!)
    if (provider.type === 'inline') return (cache.value ??= build(provider.payload))
    const format = provider.format ?? 'yaml'
    if (!provider.path || !['text', 'yaml', 'mrs'].includes(format)) throw new Error()
    return cached(cache, this.root, provider.path, async (data) => {
      if (format === 'mrs') return build(await readMrs(data, provider.behavior))
      const text = data.toString()
      let count = 0
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n' && ++count > 400001) throw new Error()
      }
      if (format === 'text') return build(text.split(/\r?\n/))
      const yaml = load(text) as { payload?: unknown }
      return build(Array.isArray(yaml) ? yaml : yaml?.payload)
    })
  }
}

let activeRoot = ''
let release: NodeJS.Timeout | undefined
let configCache: FileCache<Catalog> = {}
export async function ruleCatalog(): Promise<Catalog> {
  const { diffWorkDir } = await getAppConfig()
  const work = await realpath(mihomoWorkDir())
  let root = work
  if (diffWorkDir) {
    const id = (await getProfileConfig()).current
    if (id && !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error()
    root = await realpath(mihomoProfileWorkDir(id))
    if (path.dirname(root) !== work) throw new Error()
  }
  if (activeRoot !== root) {
    activeRoot = root
    configCache = {}
  }
  // Release large indexes after a quiet period without retaining file watchers.
  if (release) release.refresh()
  else
    release = setTimeout(() => {
      configCache = {}
    }, 120000).unref()
  return cached(configCache, root, 'config.yaml', async (data) => {
    const config = load(data.toString()) as {
      'rule-providers'?: Record<string, Provider>
      rules?: string[]
      'sub-rules'?: Record<string, string[]>
    }
    const providers = new Map<string, Provider>()
    for (const [name, provider] of Object.entries(config['rule-providers'] ?? {})) {
      if (!provider) continue
      const { path, behavior, format, type, payload } = provider
      providers.set(name, { path, behavior, format, type, payload })
    }
    return new Catalog(
      root,
      providers,
      Array.isArray(config.rules) ? config.rules : [],
      new Map(Object.entries(config['sub-rules'] ?? {}))
    )
  })
}
