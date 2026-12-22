import { BrowserWindow } from 'electron'
import { z } from 'zod'
import {
  getAppConfig,
  getControledMihomoConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { mihomoConfig, patchMihomoConfig, restartMihomoLogs } from '../core/mihomoApi'
import { patchCoreProfile } from '../service/api'
import { coreLogPath } from '../utils/dirs'
import type { ManagementContext } from './mcpManagement'

const level = z.enum(['debug', 'info', 'warning', 'error', 'silent'])
export const diagnosticPatch = z.object({
  logLevel: level.optional(),
  realtimeLogLevel: level.nullable().optional().describe('传 null 恢复跟随内核日志等级'),
  saveLogs: z.boolean().optional(),
  maxLogDays: z.number().int().min(1).max(365).optional(),
  maxLogFileSizeMB: z.number().int().min(1).max(1024).optional(),
  maxLogEntries: z.number().int().min(1).max(100000).optional()
})

export async function diagnosticSettings() {
  const [app, config, live] = await Promise.all([
    getAppConfig(),
    getControledMihomoConfig(),
    mihomoConfig().catch(() => null)
  ])
  return {
    logLevel: config['log-level'] ?? 'info',
    activeLogLevel: live?.['log-level'] ?? null,
    realtimeLogLevel: app.realtimeLogLevel ?? null,
    saveLogs: app.saveLogs ?? true,
    maxLogDays: app.maxLogDays ?? 7,
    maxLogFileSizeMB: app.maxLogFileSizeMB ?? 20,
    maxLogEntries: app.maxLogEntries ?? 500
  }
}

export async function changeDiagnostics(
  ctx: ManagementContext,
  input: z.infer<typeof diagnosticPatch>
) {
  if (!Object.keys(input).length) return ctx.fail('请至少指定一个诊断选项。')
  const before = await diagnosticSettings()
  const { logLevel, ...options } = input
  const app = await getAppConfig()
  const patch: Partial<AppConfig> = {}
  const restore: Partial<AppConfig> = {}
  for (const key of Object.keys(options) as (keyof typeof options)[]) {
    if (options[key] === before[key]) continue
    Object.assign(patch, { [key]: options[key] ?? undefined })
    Object.assign(restore, { [key]: app[key] })
  }
  const undo: (() => Promise<unknown>)[] = []
  const check = () => {
    if (!ctx.isAuthorized()) throw new Error('revoked')
  }
  const syncService = (settings: Pick<typeof before, 'saveLogs' | 'maxLogFileSizeMB'>) =>
    patchCoreProfile({
      log_path: coreLogPath(),
      save_logs: settings.saveLogs,
      max_log_file_size_mb: settings.maxLogFileSizeMB
    })
  let reconnect = false
  try {
    check()
    if (logLevel && !before.activeLogLevel) return ctx.fail('内核不可用，无法更新日志等级。')
    if (Object.keys(patch).length) {
      undo.push(() => patchAppConfig(restore))
      await patchAppConfig(patch)
      check()
      if (
        app.corePermissionMode === 'service' &&
        ('saveLogs' in patch || 'maxLogFileSizeMB' in patch)
      ) {
        undo.push(() => syncService(before))
        await syncService({ ...before, ...options })
        check()
      }
    }
    if (logLevel && logLevel !== before.logLevel) {
      undo.push(() => patchControledMihomoConfig({ 'log-level': before.logLevel }))
      await patchControledMihomoConfig({ 'log-level': logLevel })
      check()
    }
    const previous = before.activeLogLevel
    if (logLevel && previous && logLevel !== previous) {
      undo.push(() => patchMihomoConfig({ 'log-level': previous }))
      await patchMihomoConfig({ 'log-level': logLevel })
      check()
    }
    reconnect =
      'realtimeLogLevel' in patch ||
      Boolean(logLevel && logLevel !== before.logLevel && !before.realtimeLogLevel)
    if (reconnect) await restartMihomoLogs()
    const current = await diagnosticSettings()
    check()
    if (
      (logLevel && current.activeLogLevel !== logLevel) ||
      Object.entries(input).some(([key, value]) => current[key] !== value)
    )
      throw new Error('not applied')
    return ctx.result({ changed: undo.length > 0, previous: before, current })
  } catch {
    let failed = false
    for (const rollback of undo.reverse()) {
      await rollback().catch(() => {
        failed = true
      })
    }
    if (reconnect)
      await restartMihomoLogs().catch(() => {
        failed = true
      })
    return ctx.fail(
      failed ? '诊断设置更新失败，恢复未完成，请核对设置。' : '诊断设置更新失败，已恢复原设置。'
    )
  } finally {
    if (undo.length) {
      for (const window of BrowserWindow.getAllWindows()) {
        try {
          if (window.isDestroyed() || window.webContents.isDestroyed()) continue
          window.webContents.send('appConfigUpdated')
          if (logLevel) window.webContents.send('controledMihomoConfigUpdated')
        } catch {
          // The window may have closed while settings were applied.
        }
      }
    }
  }
}
