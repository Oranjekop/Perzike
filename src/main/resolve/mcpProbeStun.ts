import { randomBytes } from 'node:crypto'
import { createSocket, type Socket } from 'node:dgram'
import { bounded, publicAddress } from './mcpDns'
import { policyPath, withPolicy } from './mcpProbePolicy'
import { ProbeTimer, resolveAddress } from './mcpProbe'

const cookie = 0x2112a442
const targets = [
  { host: 'stun.cloudflare.com', port: 3478 },
  { host: 'stun.l.google.com', port: 19302 }
]

// Accept only a complete Binding Success response to our IPv4 transaction.
function mapping(packet: Buffer, transaction: Buffer) {
  if (
    packet.length < 20 ||
    packet.readUInt16BE() !== 0x101 ||
    packet.readUInt16BE(2) !== packet.length - 20 ||
    packet.readUInt32BE(4) !== cookie ||
    !packet.subarray(8, 20).equals(transaction)
  )
    return
  let mapped
  let alternate
  for (let offset = 20; offset < packet.length; ) {
    if (offset + 4 > packet.length) return
    const type = packet.readUInt16BE(offset)
    const size = packet.readUInt16BE(offset + 2)
    const start = offset + 4
    offset = start + ((size + 3) & ~3)
    if (offset > packet.length) return
    if (![0x20, 1, 0x802c].includes(type) || size !== 8 || packet[start + 1] !== 1) continue
    const mask = type === 0x20 ? cookie : 0
    const port = packet.readUInt16BE(start + 2) ^ (mask >>> 16)
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE((packet.readUInt32BE(start + 4) ^ mask) >>> 0)
    const ip = bytes.join('.')
    if (!port || !publicAddress(ip)) continue
    if (type === 0x802c) alternate = { ip, port }
    else if (!mapped || type === 0x20) mapped = { ip, port }
  }
  return mapped && { ...mapped, alternate }
}

type Endpoint = { ip: string; port: number }
function binding(
  socket: Socket,
  address: string,
  port: number,
  signal: AbortSignal,
  expected?: Endpoint
) {
  const request = Buffer.alloc(expected ? 28 : 20)
  request.writeUInt16BE(1)
  if (expected) {
    // RFC 5780 CHANGE-REQUEST. Send only to the original server.
    request.writeUInt16BE(8, 2)
    request.writeUInt16BE(3, 20)
    request.writeUInt16BE(4, 22)
    request.writeUInt32BE(expected.ip === address ? 2 : 6, 24)
  }
  request.writeUInt32BE(cookie, 4)
  const transaction = randomBytes(12)
  transaction.copy(request, 8)
  const start = performance.now()
  return new Promise<{ ip: string; port: number; elapsedMs: number; alternate?: Endpoint }>(
    (resolve, reject) => {
      signal.throwIfAborted()
      function cleanup() {
        signal.removeEventListener('abort', fail)
        socket.off('message', receive)
        socket.off('error', fail)
      }
      function fail() {
        cleanup()
        reject(new Error())
      }
      function receive(packet: Buffer, remote: { address: string; port: number }) {
        if (
          remote.address !== (expected?.ip ?? address) ||
          remote.port !== (expected?.port ?? port)
        )
          return
        const result = mapping(packet, transaction)
        if (!result) return
        cleanup()
        resolve({ ...result, elapsedMs: Math.round(performance.now() - start) })
      }
      signal.addEventListener('abort', fail, { once: true })
      socket.on('message', receive)
      socket.on('error', fail)
      socket.send(request, port, address, (error) => {
        if (error) fail()
      })
    }
  )
}

async function filteringBehavior(
  socket: Socket,
  primary: Endpoint,
  alternate: Endpoint,
  signal: AbortSignal
) {
  if (primary.ip === alternate.ip || primary.port === alternate.port) return 'unknown'
  for (const expected of [alternate, { ip: primary.ip, port: alternate.port }]) {
    const timeout = AbortSignal.timeout(1200)
    try {
      await binding(socket, primary.ip, primary.port, AbortSignal.any([signal, timeout]), expected)
      return expected.ip === primary.ip ? 'address-dependent' : 'endpoint-independent'
    } catch {
      if (signal.aborted || !timeout.aborted) return 'unknown'
    }
  }
  // A valid control response helps distinguish a filtered reply from a dead path.
  try {
    await binding(socket, primary.ip, primary.port, signal)
    return 'likely-address-and-port-dependent'
  } catch {
    return 'unknown'
  }
}

export async function stunProbe(
  policy: string,
  nat: boolean,
  timer: ProbeTimer,
  authorized: () => boolean,
  count = 1
) {
  const path =
    policy === 'DIRECT' ? { node: policy, chain: [policy] } : await policyPath(policy, true)
  if (!path || !authorized()) throw new Error()
  const signal = timer.partialSignal()
  const socket = createSocket('udp4')
  try {
    const samples = await Promise.all(
      targets.slice(0, nat ? 2 : 1).map(async ({ host, port }) => {
        try {
          signal.throwIfAborted()
          const address = await bounded(
            signal,
            resolveAddress(host, new ProbeTimer(timer.timeoutMs, signal), authorized, 4)
          )
          if (!address || !authorized()) throw new Error()
          const attempts = await withPolicy(
            path.node,
            address,
            port,
            signal,
            async (endpoint) => {
              const results: (Awaited<ReturnType<typeof binding>> | null)[] = []
              for (let i = 0; i < count; i++) {
                if (!authorized()) throw new Error()
                if (signal.aborted) break
                const remaining = timer.timeoutMs - timer.report().elapsedMs - 100
                const timeout = Math.max(1, Math.floor(remaining / (count - i)))
                const attempt =
                  count === 1 ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)])
                results.push(
                  await binding(
                    socket,
                    endpoint ? '127.0.0.1' : address,
                    endpoint?.port ?? port,
                    attempt
                  ).catch(() => null)
                )
              }
              return results
            },
            true
          )
          const mapped = attempts.find((item) => item !== null)
          const delays = attempts.map((item) => item?.elapsedMs ?? null)
          const changes: number[] = []
          for (let i = 1; i < delays.length; i++) {
            const previous = delays[i - 1],
              current = delays[i]
            if (previous !== null && current !== null) changes.push(Math.abs(current - previous))
          }
          return {
            host,
            address,
            port,
            mapped,
            delaysMs: delays,
            unansweredRatio: delays.length
              ? delays.filter((value) => value === null).length / delays.length
              : null,
            jitterMs: changes.length
              ? changes.reduce((sum, value) => sum + value, 0) / changes.length
              : null,
            error: mapped ? undefined : '未获得有效 STUN 响应'
          }
        } catch {
          return { host, error: signal.aborted ? '超时' : '未获得有效 STUN 响应' }
        }
      })
    )
    const [first, second] = samples
    let natType = 'unknown'
    if (
      nat &&
      path.node === 'DIRECT' &&
      first.mapped &&
      second?.mapped &&
      first.address !== second.address
    ) {
      natType =
        first.mapped.ip === second.mapped.ip && first.mapped.port === second.mapped.port
          ? 'stable-mapping'
          : 'destination-dependent-mapping'
    }
    const server = samples.find((row) => row.mapped?.alternate)
    const filtering =
      nat && server?.address && server.mapped?.alternate && authorized()
        ? await filteringBehavior(
            socket,
            { ip: server.address, port: server.port },
            server.mapped.alternate,
            signal
          )
        : 'unknown'
    return {
      ...path,
      samples,
      reachable: samples.some((s) => !!s.mapped),
      ...(nat && { natType, filtering }),
      scope: nat
        ? '比较两个 STUN 服务的 IPv4 映射。仅在服务公布备用地址时测试过滤行为，超时推断可能受丢包、TUN 或多出口影响。'
        : '仅验证指定路径到 Cloudflare STUN 的 IPv4 UDP 往返，失败也可能源于服务或节点限制。'
    }
  } finally {
    socket.close()
  }
}
