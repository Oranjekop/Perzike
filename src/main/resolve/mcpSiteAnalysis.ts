import type { Sample } from './mcpTrafficHistory'

export type SiteMetrics = {
  timedBytes: number
  transferMs: number
  firstMs: number
  firstCount: number
  mbMs: number
  mbCount: number
}

export type SiteRow = SiteMetrics &
  Pick<
    Sample,
    | 'hour'
    | 'node'
    | 'policyGroup'
    | 'route'
    | 'subscription'
    | 'provider'
    | 'upload'
    | 'download'
    | 'connections'
    | 'firstSeen'
    | 'lastUsed'
  > & { domain: string }

export type SiteQuery = {
  tool: string
  host?: string
  nodes?: string[]
  targetNode?: string
  limit: number
  offset: number
  minSamples: number
  minSwitches?: number
  belowBytesPerSecond?: number
  dialErrors: { domain: string; time: number }[]
}

function group(rows: SiteRow[], key: (row: SiteRow) => string) {
  const groups = new Map<string, SiteRow[]>()
  for (const row of rows) {
    const id = key(row)
    const bucket = groups.get(id)
    if (bucket) bucket.push(row)
    else groups.set(id, [row])
  }
  return [...groups.values()]
}

function average(sum: number, count: number) {
  return count ? Math.round(sum / count) : null
}

function rejected(node: string) {
  return /^(REJECT|REJECT-DROP)$/i.test(node)
}

function summarize(rows: SiteRow[], midpoint: number, minSamples: number, truncated: boolean) {
  let upload = 0,
    download = 0,
    connections = 0,
    rejectedConnections = 0,
    lastUsed = 0
  let firstMs = 0,
    firstCount = 0,
    mbMs = 0,
    mbCount = 0
  const earlier = { bytes: 0, ms: 0 }
  const recent = { bytes: 0, ms: 0 }
  const hours = new Set<number>()
  for (const row of rows) {
    upload += row.upload
    download += row.download
    connections += row.connections
    if (rejected(row.node)) rejectedConnections += row.connections
    lastUsed = Math.max(lastUsed, row.lastUsed)
    firstMs += row.firstMs
    firstCount += row.firstCount
    mbMs += row.mbMs
    mbCount += row.mbCount
    const period = row.hour < midpoint ? earlier : recent
    period.bytes += row.timedBytes
    period.ms += row.transferMs
    if (row.transferMs) hours.add(row.hour)
  }
  const earlierBps = average(earlier.bytes * 1000, earlier.ms)
  const recentBps = average(recent.bytes * 1000, recent.ms)
  const speed = average((earlier.bytes + recent.bytes) * 1000, earlier.ms + recent.ms)
  const confidence =
    truncated || firstCount < minSamples || !hours.size
      ? 'low'
      : hours.size >= 3 && firstCount >= Math.max(10, minSamples)
        ? 'high'
        : 'medium'
  return {
    upload,
    download,
    connections,
    rejectedConnections,
    firstSeen: rows[0].firstSeen,
    lastUsed,
    downloadBytesPerSecond: speed,
    timedHours: hours.size,
    firstDownloadUpperMeanMs: average(firstMs, firstCount),
    firstDownloadSamples: firstCount,
    firstMBUpperMeanMs: average(mbMs, mbCount),
    firstMBSamples: mbCount,
    earlierBytesPerSecond: earlierBps,
    recentBytesPerSecond: recentBps,
    speedChangeRatio: earlierBps && recentBps !== null ? recentBps / earlierBps - 1 : null,
    confidence
  }
}

function policy(row: SiteRow) {
  const { node, policyGroup, route, subscription, provider } = row
  return { node, policyGroup, route, subscription, provider }
}

// Concurrent routes cannot establish a sequence of selections.
function switches(rows: SiteRow[]) {
  let count = 0
  for (const stream of group(rows, (row) => JSON.stringify([row.subscription, row.policyGroup]))) {
    let until = 0
    let previous = ''
    for (const row of stream) {
      if (row.firstSeen > until) {
        if (previous && row.node && previous !== row.node) count++
        previous = row.node
      } else if (previous !== row.node) previous = ''
      until = Math.max(until, row.lastUsed)
    }
  }
  return count
}

export function analyzeSites(
  source: Iterable<SiteRow>,
  query: SiteQuery,
  from: number,
  end: number,
  truncated: boolean
) {
  const { tool, limit, offset, minSamples } = query
  const midpoint = from + Math.floor(Math.ceil((end - from) / 3600000) / 2) * 3600000
  const summary = (rows: SiteRow[]) => summarize(rows, midpoint, minSamples, truncated)
  const errors = new Map<string, number[]>()
  for (const { domain, time } of query.dialErrors) {
    const list = errors.get(domain) ?? []
    list.push(time)
    errors.set(domain, list)
  }
  function site(rows: SiteRow[]) {
    const host = rows[0].domain
    const dialErrors =
      errors.get(host)?.filter((time) => time >= rows[0].firstSeen && time < end).length ?? 0
    return { host, ...summary(rows), dialErrors, observedSwitches: switches(rows) }
  }
  function page<T>(rows: T[]) {
    return {
      total: rows.length,
      offset,
      nextOffset: offset + limit < rows.length ? offset + limit : null,
      rows: rows.slice(offset, offset + limit)
    }
  }
  const meta = { trendSplit: midpoint, minSamples }
  if (
    tool === 'detect_slow_sites' ||
    tool === 'detect_unstable_routes' ||
    tool === 'analyze_service_domains'
  ) {
    const results: ReturnType<typeof site>[] = []
    let current: SiteRow[] = []
    function finish() {
      if (!current.length) return
      const item = site(current)
      if (
        tool === 'detect_slow_sites' &&
        (item.firstDownloadSamples < minSamples ||
          item.downloadBytesPerSecond === null ||
          item.downloadBytesPerSecond >= query.belowBytesPerSecond!)
      )
        return
      if (tool === 'detect_unstable_routes' && item.observedSwitches < query.minSwitches!) return
      results.push(item)
    }
    for (const row of source) {
      if (current.length && current[0].domain !== row.domain) {
        finish()
        current = []
      }
      current.push(row)
    }
    finish()
    if (tool === 'detect_slow_sites')
      results.sort((a, b) => a.downloadBytesPerSecond! - b.downloadBytesPerSecond!)
    else if (tool === 'detect_unstable_routes')
      results.sort((a, b) => b.observedSwitches - a.observedSwitches)
    else results.sort((a, b) => b.download + b.upload - a.download - a.upload)
    return { ...meta, ...page(results) }
  }

  const rows = Array.from(source)
  if (!rows.length)
    return {
      ...meta,
      host: query.host,
      insufficientEvidence: true,
      ...(tool === 'compare_site_proxies' && { missingNodes: query.nodes }),
      ...page([])
    }
  const overview = { ...meta, ...site(rows) }
  if (tool === 'get_site_policy_history' || tool === 'get_site_policy_stats') {
    const history = tool === 'get_site_policy_history'
    const policies = group(rows, (row) => JSON.stringify([history ? row.hour : null, policy(row)]))
      .map((bucket) => ({
        ...policy(bucket[0]),
        ...(history ? { hour: bucket[0].hour } : {}),
        ...summary(bucket)
      }))
      .sort((a, b) =>
        history ? b.lastUsed - a.lastUsed : b.download + b.upload - a.download - a.upload
      )
    return { ...overview, ...page(policies) }
  }

  const candidates = group(rows, (row) =>
    JSON.stringify([row.node, row.subscription, row.provider, row.route])
  )
    .map((bucket) => {
      const { node, subscription, provider, route } = bucket[0]
      const stats = summary(bucket)
      const eligible = route === 'proxy' && !!node && !rejected(node) && stats.confidence !== 'low'
      const speed = stats.downloadBytesPerSecond
      const score =
        eligible && speed !== null
          ? Math.round((speed + (stats.recentBytesPerSecond ?? speed)) / 2)
          : null
      return { node, subscription, provider, route, ...stats, score }
    })
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.lastUsed - a.lastUsed)
  if (tool === 'compare_site_proxies') {
    const matches = candidates.filter((c) => query.nodes!.includes(c.node))
    return {
      ...overview,
      missingNodes: query.nodes!.filter((name) => !matches.some((c) => c.node === name)),
      ...page(matches)
    }
  }
  if (tool === 'get_site_network_quality') return { ...overview, ...page(candidates) }
  const best = candidates.find((c) => c.score !== null)
  const recommendation = best ?? null
  if (tool === 'simulate_site_optimization') {
    const target = query.targetNode
      ? candidates.find((c) => c.node === query.targetNode && c.score !== null)
      : best
    const baseline = overview.downloadBytesPerSecond
    const projected = target?.downloadBytesPerSecond
    return {
      ...overview,
      target: target ?? null,
      simulated: true,
      projectedSpeedChangeRatio: baseline && projected != null ? projected / baseline - 1 : null
    }
  }
  const latest = rows.filter((row) => row.lastUsed === overview.lastUsed)
  const lastObserved = group(latest, (row) => JSON.stringify(policy(row)))
    .slice(0, limit)
    .map((bucket) => policy(bucket[0]))
  return {
    ...overview,
    lastObserved,
    recommendation,
    reason: best
      ? '按全期与近期下载速度等权排序，仅纳入样本达标的代理节点。'
      : '缺少达到采样要求的代理节点。',
    ...page(candidates)
  }
}
