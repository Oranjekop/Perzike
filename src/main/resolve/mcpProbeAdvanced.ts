import { addAbortSignal } from 'node:stream'
import tls from 'node:tls'
import { ProbeTimer, proxyPort, requestPinned, resolveAddress } from './mcpProbe'
import { policyPath, withPolicy } from './mcpProbePolicy'
import { normalizeDomain } from './mcpDns'

async function destination(
  domain: string,
  timer: ProbeTimer,
  authorized: () => boolean,
  family?: 4 | 6
) {
  const host = normalizeDomain(domain)
  if (!host || !authorized()) throw new Error()
  const address = await resolveAddress(host, timer, authorized, family)
  timer.signal.throwIfAborted()
  if (!address || !authorized()) throw new Error()
  return { host, address }
}

function certificateChain(socket: tls.TLSSocket) {
  const chain: Record<string, unknown>[] = []
  const seen = new Set<string>()
  let cert: tls.DetailedPeerCertificate | undefined = socket.getPeerCertificate(true)
  const now = Date.now()
  while (cert?.fingerprint256 && !seen.has(cert.fingerprint256) && chain.length < 12) {
    seen.add(cert.fingerprint256)
    const expires = Date.parse(cert.valid_to)
    chain.push({
      subject: cert.subject?.CN?.toString()
        .replace(/[\p{C}]/gu, '')
        .slice(0, 128),
      issuer: cert.issuer?.CN?.toString()
        .replace(/[\p{C}]/gu, '')
        .slice(0, 128),
      validFrom: cert.valid_from,
      validTo: cert.valid_to,
      daysRemaining: Math.floor((expires - now) / 86400000),
      validNow: Date.parse(cert.valid_from) <= now && now <= expires,
      fingerprint256: cert.fingerprint256
    })
    cert = cert.issuerCertificate
  }
  return chain
}

export async function handshake(
  domain: string,
  timer: ProbeTimer,
  authorized: () => boolean,
  protocolOnly: boolean | 'chain'
) {
  const { host, address } = await destination(domain, timer, authorized)
  timer.enter('tcp')
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = tls.connect({
      host: address,
      port: 443,
      servername: host,
      rejectUnauthorized: true,
      ALPNProtocols: ['h2', 'http/1.1']
    })
    socket.once('connect', () => timer.enter('tls'))
    socket.once('error', reject)
    addAbortSignal(timer.signal, socket)
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate()
      const result = { host, address, alpn: socket.alpnProtocol || null, ...timer.report() }
      if (protocolOnly === 'chain') {
        resolve({ ...result, authorized: socket.authorized, chain: certificateChain(socket) })
        socket.destroy()
        return
      }
      resolve(
        protocolOnly
          ? result
          : {
              ...result,
              protocol: socket.getProtocol(),
              cipher: socket.getCipher().name,
              authorized: socket.authorized,
              certificate: {
                subject: cert.subject?.CN,
                issuer: cert.issuer?.CN,
                validFrom: cert.valid_from,
                validTo: cert.valid_to,
                fingerprint256: cert.fingerprint256
              }
            }
      )
      socket.destroy()
    })
  })
}

export async function connectivity(
  domain: string,
  dual: boolean,
  parent: ProbeTimer,
  authorized: () => boolean
) {
  const signal = parent.partialSignal()
  async function check(family: 4 | 6) {
    const timer = new ProbeTimer(parent.timeoutMs, signal)
    try {
      const { host, address } = await destination(domain, timer, authorized, family)
      const { status } = await requestPinned(new URL('https://' + host + '/'), address, timer)
      return { family, address, status, reachable: true, ...timer.report() }
    } catch {
      return { family, reachable: false, ...timer.report(true) }
    }
  }
  const [ipv6, ipv4] = await Promise.all([check(6), dual ? check(4) : null])
  return { domain, ipv6, ...(ipv4 && { ipv4, dualStack: ipv4.reachable && ipv6.reachable }) }
}

export async function jitter(
  policy: string,
  domain: string,
  count: number,
  parent: ProbeTimer,
  authorized: () => boolean
) {
  const { host, address } = await destination(domain, parent, authorized)
  parent.enter('config')
  const path = await policyPath(policy, true)
  if (!path || !authorized()) throw new Error()
  return withPolicy(path.node, address, 443, parent.signal, async (endpoint) => {
    const signal = parent.partialSignal()
    const samplesMs: (number | null)[] = []
    const target = new URL('https://' + host + '/')
    while (samplesMs.length < count && !signal.aborted && authorized()) {
      const sample = new ProbeTimer(Math.min(3000, parent.timeoutMs), signal)
      try {
        await requestPinned(target, address, sample, endpoint)
        samplesMs.push(sample.report().elapsedMs)
      } catch {
        samplesMs.push(null)
      }
    }
    const values = samplesMs.filter((v): v is number => v !== null)
    const differences = values.slice(1).map((v, index) => Math.abs(v - values[index]))
    function mean(data: number[]) {
      return data.length ? Number((data.reduce((a, b) => a + b, 0) / data.length).toFixed(2)) : null
    }
    return {
      ...path,
      host,
      address,
      requested: count,
      samplesMs,
      successes: values.length,
      averageMs: mean(values),
      jitterMs: mean(differences)
    }
  })
}

export async function benchmark(bytes: number, parent: ProbeTimer, authorized: () => boolean) {
  const target = new URL('https://speed.cloudflare.com/__down?bytes=' + bytes)
  const { address } = await destination(target.hostname, parent, authorized)
  const signal = parent.partialSignal()
  async function measure(current: boolean, timeout: number) {
    const timer = new ProbeTimer(timeout, signal)
    try {
      timer.enter('config')
      const endpoint = current ? await proxyPort() : undefined
      timer.signal.throwIfAborted()
      if (!authorized()) throw new Error()
      const response = await requestPinned(target, address, timer, endpoint, undefined, bytes)
      const { elapsedMs, timingsMs } = timer.report()
      if (!response.bytes) throw new Error()
      return {
        bytes: response.bytes,
        elapsedMs,
        timingsMs,
        mbps: Number(((response.bytes * 8) / Math.max(1, elapsedMs) / 1000).toFixed(2))
      }
    } catch {
      return { failed: true, ...timer.report(true) }
    }
  }
  const current = await measure(true, Math.floor(parent.timeoutMs / 2))
  const direct = await measure(false, parent.timeoutMs)
  return { host: target.hostname, address, byteLimitPerRun: bytes, current, direct }
}
