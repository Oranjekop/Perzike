import { recordEvent } from '../resolve/mcpEvents'

interface ProfileUpdateStatus {
  lastAttemptAt: string
  lastSuccessAt?: string
  failure?: 'timeout' | 'network' | 'http' | 'configuration' | 'other'
}

const statuses = new Map<string, ProfileUpdateStatus>()

export function getProfileUpdateStatus(id: string): ProfileUpdateStatus | undefined {
  return statuses.get(id)
}

export function forgetProfileUpdateStatus(id: string): void {
  statuses.delete(id)
}

export function recordProfileUpdate(id: string, error?: unknown): void {
  recordEvent('profile', error === undefined ? 'update_success' : 'update_failed')
  const now = new Date().toISOString()
  if (error === undefined) {
    statuses.set(id, { lastAttemptAt: now, lastSuccessAt: now })
    return
  }
  const message = String(error).slice(0, 1024)
  const failure = /timeout|timed out|超时/i.test(message)
    ? 'timeout'
    : /status code|HTTP\s*[45]\d\d/i.test(message)
      ? 'http'
      : /econn|enotfound|eai_again|network|certificate/i.test(message)
        ? 'network'
        : /yaml|invalid config|配置|解析/i.test(message)
          ? 'configuration'
          : 'other'
  statuses.set(id, { lastAttemptAt: now, lastSuccessAt: statuses.get(id)?.lastSuccessAt, failure })
}
