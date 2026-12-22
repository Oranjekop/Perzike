import { isDeepStrictEqual } from 'node:util'
import { isMap, isScalar, parseDocument } from 'yaml'
import type { Edit } from './mcpSectionPolicy'

// Only replace the targeted scalars. Re-serializing untouched YAML can change
// numeric-looking credentials, anchors and comments.
export function applyEdits(
  source: string,
  config: Record<string, unknown>,
  patches: { section: string; edits: Edit[] }[],
  parse: (source: string) => Record<string, unknown>
) {
  const doc = parseDocument(source, { merge: true })
  if (doc.errors.length || !isMap(doc.contents)) throw new Error('配置格式无效')
  const expected = { ...config }
  const modified: (Edit & { section: string })[] = []
  const changes: { start: number; end: number; text: string }[] = []
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  for (const { section, edits } of patches) {
    const original = config[section]
    const copy = Array.isArray(original)
      ? original.slice()
      : { ...(original as Record<string, unknown>) }
    expected[section] = copy
    const copied = new Set<string | number>()
    for (const { path, value } of edits) {
      const parentPath = [section, ...path.slice(0, -1)]
      const key = path[path.length - 1]
      let target = expected[section] as Record<string, unknown>
      // Copy each selected row separately so an alias changing another row fails validation.
      if (path.length === 2) {
        const part = path[0]
        if (!copied.has(part)) {
          const row = target[part]
          target[part] = Array.isArray(row) ? row.slice() : { ...(row as Record<string, unknown>) }
          copied.add(part)
        }
        target = target[part] as Record<string, unknown>
      }
      if (isDeepStrictEqual(target[key], value)) continue
      target[key] = value
      modified.push({ section, path, value: section === 'geox-url' ? 'default' : value })
      if (!Object.hasOwn(config, section)) continue
      const node = doc.getIn([...parentPath, key], true)
      if (isScalar(node) && node.range && !node.anchor && !node.tag) {
        const [start, end] = node.range
        changes.push({ start, end, text: JSON.stringify(value) })
        continue
      }
      const parent = doc.getIn(parentPath, true)
      if (node || !isMap(parent) || !parent.range || parent.has(key) || typeof key !== 'string')
        throw new Error('无法安全修改该条目')
      const start = parent.range[0] + (parent.flow ? 1 : 0)
      const indent = start - source.lastIndexOf('\n', start - 1) - 1
      const suffix = parent.flow ? ', ' : newline + ' '.repeat(indent)
      changes.push({
        start,
        end: start,
        text: JSON.stringify(key) + ': ' + JSON.stringify(value) + suffix
      })
    }
    if (!Object.hasOwn(config, section)) {
      const root = doc.contents
      const start = root.range[0] + (root.flow ? 1 : 0)
      const suffix = root.flow
        ? ', '
        : newline + ' '.repeat(start - source.lastIndexOf('\n', start - 1) - 1)
      changes.push({
        start,
        end: start,
        text: section + ': ' + JSON.stringify(expected[section]) + suffix
      })
    }
  }
  const parts: string[] = []
  let cursor = 0
  for (const { start, end, text } of changes.sort((a, b) => a.start - b.start)) {
    parts.push(source.slice(cursor, start), text)
    cursor = end
  }
  parts.push(source.slice(cursor))
  const result = parts.join('')
  const candidate = parse(result)
  if (!isDeepStrictEqual(candidate, expected)) throw new Error('关联字段变化')
  return { source: result, modified, candidate, previous: config }
}
