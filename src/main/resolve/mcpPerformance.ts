import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpAccess } from './mcpAccess'
import type { ManagementContext } from './mcpManagement'
import {
  cacheStatistics,
  current,
  generation,
  intervalMs,
  storageUsage,
  windowSamples,
  type Sample
} from './mcpPerformanceMetrics'
export { configurePerformance } from './mcpPerformanceMetrics'

const period = { hours: z.number().int().min(1).max(720).default(24) }
const page = {
  ...period,
  offset: z.number().int().min(0).max(21600).default(0),
  limit: z.number().int().min(1).max(150).default(60)
}
const target = z.enum(['app', 'renderer', 'core']).default('app')

const fields = {
  app_cpu_percent: (s: Sample) => s.app.cpuPercent,
  app_working_set_bytes: (s: Sample) => s.app.workingSetBytes,
  app_processes: (s: Sample) => s.app.processes,
  renderer_cpu_percent: (s: Sample) => s.renderer.cpuPercent,
  renderer_working_set_bytes: (s: Sample) => s.renderer.workingSetBytes,
  renderer_processes: (s: Sample) => s.renderer.processes,
  core_cpu_percent: (s: Sample) => s.core.cpuPercent,
  core_memory_bytes: (s: Sample) => s.core.memoryBytes,
  core_resident_bytes: (s: Sample) => s.core.residentBytes,
  network_upload_bytes_per_second: (s: Sample) => s.network.uploadBytesPerSecond,
  network_download_bytes_per_second: (s: Sample) => s.network.downloadBytesPerSecond
}

function prometheus(sample: Sample) {
  const lines: string[] = []
  for (const [name, read] of Object.entries(fields)) {
    const value = read(sample)
    if (value === null || !Number.isFinite(value)) continue
    const metric = 'perzike_' + name
    lines.push(
      '# HELP ' + metric + ' ' + name.replaceAll('_', ' ') + '.',
      '# TYPE ' + metric + ' gauge',
      metric + ' ' + value
    )
  }
  return lines.join('\n') + '\n'
}

function summarize(values: (number | null)[]) {
  const sorted = values
    .filter((value): value is number => value !== null && Number.isFinite(value))
    .sort((a, b) => a - b)
  if (!sorted.length) return { count: 0 }
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted.at(-1),
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]
  }
}

function growth(samples: Sample[], read: (sample: Sample) => number | null) {
  const points = samples.flatMap((sample) => {
    const bytes = read(sample)
    return bytes === null ? [] : [{ timestamp: sample.timestamp, bytes }]
  })
  const first = points[0]
  const last = points.at(-1)
  if (!first || !last || last.timestamp <= first.timestamp)
    return { count: points.length, deltaBytes: null, bytesPerHour: null }
  const deltaBytes = last.bytes - first.bytes
  return {
    count: points.length,
    first,
    last,
    deltaBytes,
    bytesPerHour: (deltaBytes * 3600000) / (last.timestamp - first.timestamp)
  }
}

export function registerPerformance(mcp: McpServer, ctx: ManagementContext, access: McpAccess) {
  if (!access.permissions.allowDiagnostics || !access.permissions.allowPerformance) return
  function register<T extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: T,
    run: (input: z.output<z.ZodObject<T>>) => Promise<Record<string, unknown> | string>
  ) {
    mcp.registerTool<z.ZodRawShape, z.ZodRawShape>(
      name,
      {
        description,
        inputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      async (input) => {
        const token = generation()
        const authorized = () =>
          token &&
          generation() === token &&
          ctx.isAuthorized() &&
          (access.expiresAt == null || Date.now() < access.expiresAt)
        if (!authorized()) return ctx.fail('性能采样已停用或授权已变更。')
        try {
          const data = await run(input as z.output<z.ZodObject<T>>)
          if (!authorized()) return ctx.fail('性能采样已停用或授权已变更。')
          if (typeof data === 'string') return { content: [{ type: 'text' as const, text: data }] }
          return ctx.result(data)
        } catch {
          return ctx.fail('暂时无法读取性能数据。')
        }
      }
    )
  }

  register(
    'get_performance_history',
    '按时间倒序分页读取本次启用以来的内存采样记录，每两分钟一次，缺测为 null。',
    page,
    async ({ hours, offset, limit }) => {
      const samples = await windowSamples(hours)
      return {
        intervalMs,
        total: samples.length,
        offset,
        samples: samples.reverse().slice(offset, offset + limit)
      }
    }
  )
  register(
    'get_core_resource_usage',
    '读取内核 CPU、内存、驻留字节和吞吐量，样本复用 10 秒。',
    {},
    async () => {
      const { timestamp, core, network } = await current()
      return { timestamp, ...core, network }
    }
  )
  register(
    'get_renderer_resource_usage',
    '读取所有渲染进程的 CPU、工作集字节数和进程数合计，样本复用 10 秒。',
    {},
    async () => {
      const { timestamp, renderer } = await current()
      return { timestamp, ...renderer }
    }
  )
  register(
    'analyze_memory_growth',
    '计算首末有效样本间的内存变化和每小时变化量。应用及渲染使用工作集，内核分列上报值和驻留值。',
    { ...period, target },
    async ({ hours, target }) => {
      const samples = await windowSamples(hours)
      if (target === 'core')
        return {
          target,
          memory: growth(samples, fields.core_memory_bytes),
          resident: growth(samples, fields.core_resident_bytes)
        }
      return { target, workingSet: growth(samples, (sample) => sample[target].workingSetBytes) }
    }
  )
  register(
    'analyze_cpu_spikes',
    '按 CPU 百分比阈值筛选采样点，按峰值降序分页。短于采样间隔的尖峰可能遗漏。',
    { ...page, target, thresholdPercent: z.number().min(0).max(100000).default(80) },
    async ({ hours, offset, limit, target, thresholdPercent }) => {
      const samples = await windowSamples(hours)
      const spikes = samples
        .flatMap((sample) => {
          const cpuPercent = sample[target].cpuPercent
          return cpuPercent !== null && cpuPercent >= thresholdPercent
            ? [{ timestamp: sample.timestamp, cpuPercent }]
            : []
        })
        .sort((a, b) => b.cpuPercent - a.cpuPercent)
      return {
        target,
        thresholdPercent,
        total: spikes.length,
        offset,
        spikes: spikes.slice(offset, offset + limit)
      }
    }
  )
  register(
    'get_network_throughput_history',
    '按时间倒序读取内核瞬时上下行字节速率，缺测为 null。',
    page,
    async ({ hours, offset, limit }) => {
      const samples = await windowSamples(hours)
      return {
        intervalMs,
        total: samples.length,
        offset,
        samples: samples
          .reverse()
          .slice(offset, offset + limit)
          .map((sample) => ({ sampledAt: sample.timestamp, ...sample.network }))
      }
    }
  )
  register(
    'get_cache_statistics',
    '读取默认会话 HTTP 缓存字节、日志和性能样本数量。',
    {},
    cacheStatistics
  )
  register(
    'get_storage_usage',
    '读取数据目录文件大小及磁盘空间，每分钟最多扫描一次，partial 表示仅统计部分文件。',
    {},
    storageUsage
  )
  register(
    'get_performance_baseline',
    '按指标统计有效样本数、均值、极值及 P50、P95，忽略缺测。',
    period,
    async ({ hours }) => {
      const samples = await windowSamples(hours)
      return {
        hours,
        intervalMs,
        samples: samples.length,
        metrics: Object.fromEntries(
          Object.entries(fields).map(([name, read]) => [name, summarize(samples.map(read))])
        )
      }
    }
  )
  register(
    'export_monitoring_metrics',
    '以 Prometheus 0.0.4 文本格式导出当前性能指标，省略缺测项。',
    {},
    async () => prometheus(await current())
  )
}
