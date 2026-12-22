import { execFile } from 'node:child_process'
import { getServers } from 'node:dns'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

const execute = promisify(execFile)
const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'
const powershell = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
)

async function command(file: string, args: string[], target?: string) {
  const { stdout } = await execute(file, args, {
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 1024 * 1024,
    env: windows
      ? { ...process.env, PERZIKE_DNS_TARGET: target }
      : { LC_ALL: 'C', PATH: '/usr/sbin:/sbin:/usr/bin:/bin', SYSTEMD_COLORS: '0' }
  })
  return stdout.replace(/^\uFEFF/, '')
}

function shell(script: string, target?: string) {
  return command(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " + script
    ],
    target
  )
}

const link = z.object({
  interface: z.string().min(1).max(256).nullable(),
  index: z.number().int().nullable(),
  family: z.enum(['IPv4', 'IPv6']).optional(),
  metric: z.number().nullable().optional(),
  order: z.number().nullable().optional(),
  servers: z.array(z.string())
})

async function readLinks(): Promise<z.infer<typeof link>[] | null> {
  if (windows) {
    const data = await shell(String.raw`
      $metrics=@{}
      Get-NetIPInterface | ForEach-Object { $metrics["$($_.InterfaceIndex)/$($_.AddressFamily)"]=$_.InterfaceMetric }
      $items=@(Get-DnsClientServerAddress | ForEach-Object {
        $family=if($_.AddressFamily -eq 2){'IPv4'}else{'IPv6'}
        [pscustomobject]@{interface=$_.InterfaceAlias;index=$_.InterfaceIndex;family=$family;metric=$metrics["$($_.InterfaceIndex)/$family"];servers=@($_.ServerAddresses)}
      })
      ConvertTo-Json -Compress -InputObject $items
    `)
    return link.array().parse(JSON.parse(data))
  }
  if (mac) {
    const output = await command('/usr/sbin/scutil', ['--dns'])
    return output
      .split(/^resolver #\d+/m)
      .slice(1)
      .map((block) => {
        const device = block.match(/if_index\s*:\s*(\d+)\s+\(([^)]+)\)/)
        const order = block.match(/order\s*:\s*(\d+)/)
        return {
          interface: device?.[2] ?? null,
          index: device ? Number(device[1]) : null,
          order: order ? Number(order[1]) : null,
          servers: Array.from(block.matchAll(/nameserver\[\d+\]\s*:\s*(\S+)/g), (m) => m[1])
        }
      })
      .filter((item) => item.servers.length)
  }
  if (process.platform !== 'linux') return null
  const output = await command('resolvectl', ['dns'])
  return Array.from(output.matchAll(/^Link (\d+) \(([^)]+)\):[ \t]*(.*)$/gm), (m) => ({
    interface: m[2],
    index: Number(m[1]),
    servers: m[3]
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((value) => value.split('#')[0])
  }))
}

let snapshot: Promise<Awaited<ReturnType<typeof sample>>> | undefined
async function sample() {
  const sampledAt = Date.now()
  const system = getServers()
  const links = await readLinks().catch(() => null)
  const interfaces =
    links?.slice(0, 128).map(({ servers, ...device }) => ({
      ...device,
      servers: servers.slice(0, 16).map((value, i) => {
        const host =
          value.match(/^\[([^\]]+)\](?::\d+)?$/)?.[1] ??
          value.replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1')
        const address = host.split('%')[0]
        return { priority: i + 1, address: isIP(address) ? address : null }
      }),
      truncated: servers.length > 16
    })) ?? null
  return {
    platform: process.platform,
    sampledAt,
    system,
    interfaces,
    truncated: (links?.length ?? 0) > 128,
    available: !!interfaces?.length,
    source: windows
      ? 'Get-DnsClientServerAddress'
      : mac
        ? 'scutil'
        : process.platform === 'linux'
          ? 'resolvectl'
          : null,
    scope:
      'priority 为网卡或解析器内的配置顺序，metric 为接口跃点，order 为解析器顺序。系统列表来自 Node DNS。缺失项表示系统未提供或格式不支持，实际选择还受分域策略影响。'
  }
}

export function systemDnsConfig() {
  if (!snapshot) {
    snapshot = sample()
    const expire = () =>
      setTimeout(() => {
        snapshot = undefined
      }, 5000).unref()
    void snapshot.then(expire, expire)
  }
  return snapshot
}

const route = z.object({
  interface: z.string().max(256).nullable(),
  gateway: z.string().nullable(),
  source: z.string().nullable()
})
async function lookup(target: string) {
  if (!isIP(target) || target.includes('%')) return null
  if (windows) {
    const data = await shell(
      String.raw`
      $items=@(Find-NetRoute -RemoteIPAddress $env:PERZIKE_DNS_TARGET)
      $route=$items | Where-Object { $_.DestinationPrefix } | Select-Object -First 1
      $addr=$items | Where-Object { $_.IPAddress } | Select-Object -First 1
      if($route){ [pscustomobject]@{interface=$route.InterfaceAlias;gateway=$route.NextHop;source=$addr.IPAddress} | ConvertTo-Json -Compress }
    `,
      target
    )
    return route.parse(JSON.parse(data))
  }
  if (mac) {
    const data = await command('/sbin/route', [
      '-n',
      'get',
      isIP(target) === 6 ? '-inet6' : '-inet',
      target
    ])
    return {
      interface: data.match(/interface:\s*(\S+)/)?.[1] ?? null,
      gateway: data.match(/gateway:\s*(\S+)/)?.[1] ?? null,
      source: null
    }
  }
  if (process.platform !== 'linux') return null
  const data = await command('ip', ['-j', 'route', 'get', target])
  const [row] = JSON.parse(data)
  return route.parse({
    interface: row.dev ?? null,
    gateway: row.gateway ?? null,
    source: row.prefsrc ?? null
  })
}

export async function dnsRoute(target: string) {
  const row = await lookup(target).catch(() => null)
  const ip = (value?: string | null) => (value && isIP(value) ? value : null)
  return {
    target,
    available: !!row?.interface,
    interface: row?.interface ?? null,
    source: ip(row?.source),
    gateway: ip(row?.gateway),
    platform: process.platform,
    scope:
      '系统对目标 IP 的路由查询。缺失表示平台或命令未提供结果。未观测 DNS 流量或重定向后的路径。'
  }
}
