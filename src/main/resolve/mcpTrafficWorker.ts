import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import dayjs from 'dayjs'
import type { HistoryQuery, TrafficJob } from './mcpTrafficHistory'
import { analyzeSites, type SiteRow } from './mcpSiteAnalysis'

const file = workerData as string
mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
const db = new DatabaseSync(file)
db.exec(`
  PRAGMA secure_delete=ON;
  PRAGMA busy_timeout=1000;
  PRAGMA temp_store=MEMORY;
  BEGIN IMMEDIATE;
`)
// Legacy totals have no trustworthy authorization boundary.
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='grants'").get()) {
  db.exec('DROP TABLE IF EXISTS traffic; DROP TABLE IF EXISTS loss')
}
db.exec(`
  CREATE TABLE IF NOT EXISTS grants(client TEXT PRIMARY KEY, epoch INTEGER);
  CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY, epoch INTEGER, batch TEXT);
  INSERT OR IGNORE INTO state VALUES(1,0,'');
  CREATE TABLE IF NOT EXISTS traffic (
    epoch INTEGER, hour INTEGER, process TEXT, device TEXT, host TEXT, ip TEXT, node TEXT,
    policyGroup TEXT, interface TEXT, subscription TEXT, provider TEXT, route TEXT, network TEXT,
    upload INTEGER, download INTEGER, connections INTEGER, firstSeen INTEGER, lastUsed INTEGER,
    PRIMARY KEY(hour,process,device,host,ip,node,policyGroup,interface,subscription,provider,route,network,epoch)
  );
  CREATE TABLE IF NOT EXISTS loss (hour INTEGER, epoch INTEGER, PRIMARY KEY(hour,epoch));
`)

const columns = new Set(
  db
    .prepare('PRAGMA table_info(traffic)')
    .all()
    .map((row) => row.name)
)
for (const name of ['timedBytes', 'transferMs', 'firstMs', 'firstCount', 'mbMs', 'mbCount']) {
  if (!columns.has(name)) db.exec(`ALTER TABLE traffic ADD COLUMN ${name} INTEGER DEFAULT 0`)
}
db.exec('COMMIT')

const insert = db.prepare(`
  INSERT INTO traffic VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT DO UPDATE SET upload=upload+excluded.upload, download=download+excluded.download,
    connections=connections+excluded.connections, firstSeen=min(firstSeen,excluded.firstSeen),
    lastUsed=max(lastUsed,excluded.lastUsed),
    timedBytes=timedBytes+excluded.timedBytes, transferMs=transferMs+excluded.transferMs,
    firstMs=firstMs+excluded.firstMs, firstCount=firstCount+excluded.firstCount,
    mbMs=mbMs+excluded.mbMs, mbCount=mbCount+excluded.mbCount
`)
const cutoff = db.prepare('DELETE FROM traffic WHERE hour < ?')
const recordLoss = db.prepare('INSERT OR IGNORE INTO loss VALUES (?,?)')
const capacity = 100000
let count = Number(db.prepare('SELECT count(*) AS n FROM traffic').get()?.n)
let previousCutoff = 0

function persist(job: TrafficJob, expiry: number) {
  const { rows, lost, clear, clients } = job
  const state = db.prepare('SELECT epoch,batch FROM state WHERE id=1').get()!
  if (state.batch === job.id) return
  let epoch = Number(state.epoch)
  db.exec('BEGIN IMMEDIATE')
  let size = count
  try {
    if (clear) {
      db.exec('DELETE FROM traffic; DELETE FROM loss; DELETE FROM grants')
      size = 0
    }
    const previous = new Set(
      db
        .prepare('SELECT client FROM grants')
        .all()
        .map((row) => String(row.client))
    )
    for (const client of previous) {
      if (!clients.includes(client)) db.prepare('DELETE FROM grants WHERE client=?').run(client)
    }
    const added = clients.filter((client) => !previous.has(client))
    if (added.length) {
      epoch++
      for (const client of added) db.prepare('INSERT INTO grants VALUES (?,?)').run(client, epoch)
    }
    if (lost) recordLoss.run(lost, epoch)
    for (const row of rows) {
      if (row.hour < expiry) continue
      insert.run(
        epoch,
        row.hour,
        row.process,
        row.device,
        row.host,
        row.ip,
        row.node,
        row.policyGroup,
        row.interface,
        row.subscription,
        row.provider,
        row.route,
        row.network,
        row.upload,
        row.download,
        row.connections,
        row.firstSeen,
        row.lastUsed,
        row.site?.timedBytes ?? 0,
        row.site?.transferMs ?? 0,
        row.site?.firstMs ?? 0,
        row.site?.firstCount ?? 0,
        row.site?.mbMs ?? 0,
        row.site?.mbCount ?? 0
      )
    }
    if (expiry !== previousCutoff) {
      size -= Number(cutoff.run(expiry).changes)
      db.prepare('DELETE FROM loss WHERE hour < ?').run(expiry)
    }
    // Each upsert adds at most one row. Count only when the upper bound reaches the limit.
    size += rows.length
    if (size > capacity) {
      size = Number(db.prepare('SELECT count(*) AS n FROM traffic').get()?.n)
      if (size > capacity) {
        const excess = size - capacity
        db.prepare(
          'INSERT OR IGNORE INTO loss SELECT hour,epoch FROM traffic ORDER BY hour LIMIT ?'
        ).run(excess)
        db.prepare(
          'DELETE FROM traffic WHERE rowid IN (SELECT rowid FROM traffic ORDER BY hour LIMIT ?)'
        ).run(excess)
        size = capacity
      }
    }
    db.prepare('UPDATE state SET epoch=?,batch=? WHERE id=1').run(epoch, job.id)
    db.exec('COMMIT')
    count = size
    previousCutoff = expiry
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const totals =
  'sum(upload) AS upload, sum(download) AS download, sum(connections) AS connections, sum(upload+download) AS total'
function range(period: HistoryQuery['period'], now: dayjs.Dayjs) {
  const today = now.startOf('day')
  const month = now.startOf('month')
  switch (period) {
    case 'today':
      return [today.valueOf(), now.valueOf() + 1]
    case 'yesterday':
      return [today.subtract(1, 'day').valueOf(), today.valueOf()]
    case 'thisMonth':
      return [month.valueOf(), now.valueOf() + 1]
    case 'lastMonth':
      return [month.subtract(1, 'month').valueOf(), month.valueOf()]
    default:
      return [0, now.valueOf() + 1]
  }
}

function read(query: HistoryQuery, expiry: number, client: string) {
  const now = dayjs()
  const conditions = ['hour >= ?', 'hour < ?', 'epoch >= (SELECT epoch FROM grants WHERE client=?)']
  const args: SQLInputValue[] = []
  const [start, end] = range(query.period, now)
  args.push(Math.max(expiry, start), end, client)
  if (query.hours)
    args[0] = Math.max(expiry, now.startOf('hour').valueOf() - (query.hours - 1) * 3600000)
  for (const [key, value] of Object.entries(query.filters)) {
    if (value) {
      conditions.push(`instr(lower("${key}"),lower(?))>0`)
      args.push(value)
    }
  }
  if (query.site) {
    conditions.push("host NOT IN ('','未知主机')")
    if (query.site.host) {
      const host = "lower(rtrim(host,'.'))"
      if (query.site.tool === 'analyze_service_domains') {
        conditions.push(`(${host}=? OR substr(${host},-length(?))=?)`)
        args.push(query.site.host, '.' + query.site.host, '.' + query.site.host)
      } else {
        conditions.push(`${host}=?`)
        args.push(query.site.host)
      }
    }
  }
  const source = ' FROM traffic WHERE ' + conditions.join(' AND ')
  const meta = {
    from: args[0],
    until: end,
    retainedFrom: expiry,
    truncated: !!db
      .prepare(
        'SELECT 1 FROM loss WHERE hour>=? AND hour<? AND epoch >= (SELECT epoch FROM grants WHERE client=?) LIMIT 1'
      )
      .get(args[0], end, client)
  }
  if (query.site) {
    const rows = db
      .prepare(
        `SELECT lower(rtrim(host,'.')) AS domain,hour,node,policyGroup,route,
      subscription,provider,upload,download,connections,firstSeen,lastUsed,
      timedBytes,transferMs,firstMs,firstCount,mbMs,mbCount ${source}
      ORDER BY domain,firstSeen,lastUsed,node`
      )
      .iterate(...args)
    return {
      ...meta,
      ...analyzeSites(
        rows as unknown as Iterable<SiteRow>,
        query.site,
        Number(meta.from),
        end,
        meta.truncated
      )
    }
  }
  if (query.kind === 'compare') {
    const periods = (['today', 'yesterday', 'thisMonth', 'lastMonth'] as const).map((period) => {
      const [from, until] = range(period, now)
      const counters = db
        .prepare('SELECT ' + totals + ',count(*) AS samples' + source)
        .get(Math.max(from, expiry), until, ...args.slice(2))!
      return {
        period,
        from,
        until,
        ...counters,
        total: counters.total,
        retentionLimited: from < expiry
      }
    })
    const change = (current: number, previous: number) => {
      const a = periods[current].total
      const b = periods[previous].total
      if (typeof a !== 'number' || typeof b !== 'number') return null
      return { bytes: a - b, ratio: b ? (a - b) / b : null }
    }
    return { ...meta, periods, dayChange: change(0, 1), monthChange: change(2, 3) }
  }
  const dimensions =
    'process,device,host,ip,node,policyGroup,interface,subscription,provider,route,network'
  const keys = 'hour,' + dimensions
  let sql =
    'SELECT ' +
    keys +
    ',' +
    totals +
    ',min(firstSeen) AS firstSeen,max(lastUsed) AS lastUsed' +
    source +
    ' GROUP BY ' +
    keys
  let order = 'hour DESC,' + dimensions
  if (query.kind === 'anomalies') {
    sql = `WITH hourly AS (SELECT hour,${totals}${source} GROUP BY hour),
      baseline AS (SELECT *,avg(total) OVER history AS average,count(*) OVER history AS observations
      FROM hourly WINDOW history AS (ORDER BY hour ROWS BETWEEN 24 PRECEDING AND 1 PRECEDING))
      SELECT *,total/average AS ratio FROM baseline WHERE observations>=3 AND average>0 AND total>=? AND total>=average*?`
    args.push(query.minBytes!, query.multiplier!)
    order = 'ratio DESC,hour DESC'
  } else if (query.keys.length) {
    const columns = query.keys.map((key) => '"' + key + '"').join(',')
    sql = `SELECT ${columns},${totals},max(lastUsed) AS lastUsed${source} GROUP BY ${columns}`
    order = (query.keys.includes('hour') ? 'hour DESC,' : '') + 'total DESC,' + columns
  }
  const detail = query.kind === 'records' && !query.keys.length
  const select = detail ? sql : `SELECT *,count(*) OVER() AS matched FROM (${sql})`
  const rows = db
    .prepare(`${select} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...args, query.limit, query.offset)
  const total = Number(
    rows[0]?.matched ?? db.prepare(`SELECT count(*) AS n FROM (${sql})`).get(...args)?.n
  )
  for (const row of rows) delete row.matched
  return {
    ...meta,
    rows,
    total,
    offset: query.offset,
    nextOffset: query.offset + rows.length < total ? query.offset + rows.length : null
  }
}

parentPort!.on('message', (job: TrafficJob) => {
  let committed = false
  try {
    const expiry = dayjs()
      .startOf('day')
      .subtract(job.days - 1, 'day')
      .valueOf()
    if (!job.query) persist(job, expiry)
    committed = true
    parentPort!.postMessage({
      id: job.id,
      data: job.query ? read(job.query, expiry, job.clientId!) : {}
    })
  } catch {
    parentPort!.postMessage({ id: job.id, error: true, committed })
  }
})
