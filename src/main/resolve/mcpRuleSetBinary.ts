import { promisify } from 'node:util'
import { constants, zstdDecompress } from 'node:zlib'
import { setImmediate } from 'node:timers/promises'

const decompress = promisify(zstdDecompress)

// Mihomo MRS v1 stores a breadth-first succinct trie. Each zero bit adds a child,
// each one advances to the next parent. Bits inside each big-endian word run LSB first.
async function domains(leaves: Buffer, bitmap: Buffer, labels: Buffer) {
  function bit(words: Buffer, index: number) {
    const byte = (index >>> 6) * 8 + 7 - ((index >>> 3) & 7)
    if (byte >= words.length) throw new Error()
    return words[byte] & (1 << (index & 7))
  }
  if (labels.length > 4000000) throw new Error()
  const parent = new Uint32Array(labels.length + 1)
  let position = 0
  let child = 0
  const keys = new Set<string>()
  const key = Buffer.alloc(256)
  let bytes = 0
  for (let node = 0; node <= labels.length; node++) {
    if (node % 32768 === 0) await setImmediate()
    if (node > child) throw new Error()
    while (!bit(bitmap, position++)) {
      if (++child > labels.length) throw new Error()
      parent[child] = node
    }
    if (node >= leaves.length * 8 || !bit(leaves, node)) continue
    let length = 0
    for (let id = node; id; id = parent[id]) {
      if (length === key.length) throw new Error()
      key[length++] = labels[id - 1]
    }
    bytes += length
    if (!length || bytes > 16 * 1024 * 1024 || keys.size >= 400000) throw new Error()
    const value = key.toString('utf8', 0, length)
    keys.add(value)
  }
  // A root plus its subdomain marker is one "+." rule in Mihomo's text export.
  const lines: string[] = []
  for (const value of keys) {
    if (value.startsWith('+.')) lines.push(keys.has(value.slice(2)) ? value : value.slice(1))
    else if (!keys.has('+.' + value)) lines.push(value)
  }
  return lines.sort()
}

function address(value: bigint, ipv4: boolean) {
  const width = ipv4 ? 8 : 16
  const parts = Array.from({ length: ipv4 ? 4 : 8 }, (_, i) =>
    Number((value >> BigInt(i * width)) & (ipv4 ? 255n : 65535n)).toString(ipv4 ? 10 : 16)
  ).reverse()
  return ipv4 ? parts.join('.') : new URL('http://[' + parts.join(':') + ']').hostname.slice(1, -1)
}

async function cidrs(data: Buffer) {
  const lines: string[] = []
  for (let offset = 0; offset < data.length; offset += 32) {
    if (offset % 32768 === 0) await setImmediate()
    let start = BigInt('0x' + data.toString('hex', offset, offset + 16))
    const end = BigInt('0x' + data.toString('hex', offset + 16, offset + 32))
    const ipv4 = start >> 32n === 65535n
    if (start > end || ipv4 !== (end >> 32n === 65535n)) throw new Error()
    const width = ipv4 ? 32 : 128
    while (start <= end) {
      if (lines.length >= 200000) throw new Error()
      let size = start ? start & -start : 1n << 128n
      while (size > end - start + 1n) size >>= 1n
      lines.push(address(start, ipv4) + '/' + (width - size.toString(2).length + 1))
      start += size
    }
  }
  return lines
}

export async function readMrs(input: Buffer, behavior: string) {
  const data = await decompress(input, {
    maxOutputLength: 16 * 1024 * 1024,
    params: { [constants.ZSTD_d_windowLogMax]: 24 }
  })
  let position = 0
  function take(length: number) {
    const start = position
    position += length
    if (position > data.length) throw new Error()
    return data.subarray(start, position)
  }
  function count() {
    return Number(take(8).readBigUInt64BE())
  }
  if (
    take(4).readUInt32BE() !== 0x4d525301 ||
    take(1)[0] !== ['domain', 'ipcidr'].indexOf(behavior)
  )
    throw new Error()
  if (!count()) throw new Error()
  take(count())
  if (take(1)[0] !== 1) throw new Error()
  const lines =
    behavior === 'domain'
      ? await domains(take(count() * 8), take(count() * 8), take(count()))
      : await cidrs(take(count() * 32))
  if (!lines.length || position !== data.length) throw new Error()
  return lines
}

// GeoSiteList, GeoSite, Domain and Attribute only use varints and length-delimited fields.
function* fields(data: Buffer) {
  let offset = 0
  function number() {
    let value = 0
    for (let shift = 0; shift < 70 && offset < data.length; shift += 7) {
      const byte = data[offset++]
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error()
  }
  while (offset < data.length) {
    const tag = number()
    if (tag % 8 === 0) yield { tag, value: number() }
    else if (tag % 8 === 2) {
      const length = number()
      const start = offset
      offset += length
      if (offset > data.length) throw new Error()
      yield { tag, value: data.subarray(start, offset) }
    } else throw new Error()
  }
}

export function geoGroups(data: Buffer) {
  const groups = new Map<string, Buffer>()
  for (const { tag, value } of fields(data)) {
    if (tag !== 10 || typeof value === 'number') continue
    for (const field of fields(value)) {
      if (field.tag !== 10 || typeof field.value === 'number') continue
      if (field.value.length > 256 || groups.size >= 20000) throw new Error()
      groups.set(field.value.toString().toLowerCase(), value)
      break
    }
  }
  return groups
}

export async function geoLines(groups: Map<string, Buffer>, selector: string) {
  const [group, ...attrs] = selector.toLowerCase().split('@')
  const data = groups.get(group)
  if (!data) throw new Error()
  const lines: string[] = []
  let scanned = 0
  for (const { tag, value } of fields(data)) {
    if (tag !== 18 || typeof value === 'number') continue
    if (++scanned > 400000 || value.length > 8192) throw new Error()
    if (scanned % 4096 === 0) await setImmediate()
    let type = 0
    let pattern = ''
    const keys = new Set<string>()
    for (const field of fields(value)) {
      if (field.tag === 8 && typeof field.value === 'number') type = field.value
      if (field.tag === 18) pattern = field.value.toString()
      if (field.tag === 26 && typeof field.value !== 'number') {
        for (const attr of fields(field.value)) {
          if (attr.tag === 10) keys.add(attr.value.toString().toLowerCase())
        }
      }
    }
    if (!attrs.every((a) => (a.startsWith('!') ? !keys.has(a.slice(1)) : keys.has(a)))) continue
    const name = ['DOMAIN-KEYWORD', 'DOMAIN-REGEX', 'DOMAIN-SUFFIX', 'DOMAIN'][type]
    if (!name || !pattern) throw new Error()
    lines.push(name + ',' + pattern)
  }
  return lines
}
