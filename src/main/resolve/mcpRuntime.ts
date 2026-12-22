import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ipcMain, net } from 'electron'
import { z } from 'zod'
import { mainWindow } from '..'
import {
  getAppConfig,
  getControledMihomoConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { restartCoreChecked } from '../core/manager'
import { mihomoConfig, patchMihomoConfig } from '../core/mihomoApi'
import { triggerSysProxy } from '../sys/sysproxy'
import { floatingWindow } from './floatingWindow'
import type { ManagementContext } from './mcpManagement'

const annotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true
}
const modes = z.enum(['rule', 'global', 'direct'])
const toggle = { enabled: z.boolean() }
const revoked = 'MCP 授权已变更，请重新连接。'

function notify(kind: 'mode' | 'tun' | 'proxy'): void {
  const event = kind === 'proxy' ? 'appConfigUpdated' : 'controledMihomoConfigUpdated'
  for (const window of [mainWindow, floatingWindow]) {
    try {
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) continue
      window.webContents.send(event)
      if (kind === 'mode' && window === mainWindow) window.webContents.send('groupsUpdated')
    } catch {
      // A closing window must not turn a completed change into a failed mutation.
    }
  }
  ipcMain.emit('updateTrayMenu')
}

async function change(
  ctx: ManagementContext,
  kind: 'mode' | 'tun' | 'proxy',
  apply: () => Promise<void>,
  rollback: () => Promise<void>,
  data: Record<string, unknown>
): Promise<ReturnType<ManagementContext['result']> | ReturnType<ManagementContext['fail']>> {
  if (!ctx.isAuthorized()) return ctx.fail(revoked)
  try {
    await apply()
    if (!ctx.isAuthorized()) throw new Error(revoked)
    return ctx.result({ ...data, changed: true })
  } catch {
    try {
      await rollback()
    } catch {
      return ctx.fail('切换失败，无法确认已恢复原状态，请检查 Perzike 设置和运行状态。')
    }
    return ctx.fail(ctx.isAuthorized() ? '切换失败，请检查 Perzike 设置和运行状态。' : revoked)
  } finally {
    notify(kind)
  }
}

async function setMode(ctx: ManagementContext, mode: OutboundMode) {
  const [config, core] = await Promise.all([getControledMihomoConfig(), mihomoConfig()])
  const saved = config.mode
  const previous = modes.parse(core.mode)
  if (!ctx.isAuthorized()) return ctx.fail(revoked)
  const data = { previous, current: mode }
  if (saved === mode && previous === mode) return ctx.result({ ...data, changed: false })

  let attempted = false
  return change(
    ctx,
    'mode',
    async () => {
      if (saved !== mode) await patchControledMihomoConfig({ mode })
      if (!ctx.isAuthorized()) throw new Error(revoked)
      if (previous !== mode) {
        attempted = true
        await patchMihomoConfig({ mode })
      }
      if ((await mihomoConfig()).mode !== mode) throw new Error('出站模式未生效')
    },
    async () => {
      try {
        if (config.mode !== saved) await patchControledMihomoConfig({ mode: saved })
      } finally {
        if (attempted && (await mihomoConfig().catch(() => null))?.mode !== previous) {
          await patchMihomoConfig({ mode: previous })
        }
      }
      if (attempted && (await mihomoConfig()).mode !== previous) throw new Error('出站模式恢复失败')
    },
    data
  )
}

async function setSystemProxy(ctx: ManagementContext, enabled: boolean) {
  const { sysProxy, onlyActiveDevice = false } = await getAppConfig()
  const previous = sysProxy.enable
  if (!ctx.isAuthorized()) return ctx.fail(revoked)
  const data = { previous, current: enabled, verifiedBy: 'appConfig' }
  if (previous === enabled) return ctx.result({ ...data, changed: false })
  if (enabled && sysProxy.mode !== 'auto') {
    const port = (await getControledMihomoConfig())['mixed-port'] ?? 7890
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return ctx.fail('请先配置有效的混合代理端口。')
    }
  }
  if (enabled && !net.isOnline()) return ctx.fail('网络离线，无法启用系统代理。')

  let applied = false
  return change(
    ctx,
    'proxy',
    async () => {
      await triggerSysProxy(enabled, onlyActiveDevice)
      applied = true
      if (!ctx.isAuthorized()) throw new Error(revoked)
      await patchAppConfig({ sysProxy: { enable: enabled } })
      if ((await getAppConfig()).sysProxy.enable !== enabled) throw new Error('代理配置保存失败')
    },
    async () => {
      try {
        if (sysProxy.enable !== previous) await patchAppConfig({ sysProxy: { enable: previous } })
      } finally {
        if (applied) await triggerSysProxy(previous, onlyActiveDevice)
      }
    },
    data
  )
}

async function setTun(ctx: ManagementContext, enabled: boolean) {
  const [config, core] = await Promise.all([getControledMihomoConfig(), mihomoConfig()])
  const previous = core.tun?.enable
  const saved = config.tun?.enable
  const dns = config.dns?.enable
  if (!ctx.isAuthorized()) return ctx.fail(revoked)
  if (typeof previous !== 'boolean') return ctx.fail('无法读取内核虚拟网卡状态。')
  const data = { previous, current: enabled }
  const updateDns = enabled && dns !== true && (await getAppConfig()).controlDns !== false
  if (!ctx.isAuthorized()) return ctx.fail(revoked)
  const updateConfig = (saved ?? false) !== enabled || updateDns
  if (!updateConfig && previous === enabled) return ctx.result({ ...data, changed: false })

  let restarted = false
  return change(
    ctx,
    'tun',
    async () => {
      if (updateConfig) {
        await patchControledMihomoConfig({
          tun: { enable: enabled },
          ...(updateDns && { dns: { enable: true } })
        })
      }
      if (!ctx.isAuthorized()) throw new Error(revoked)
      restarted = true
      if (!(await restartCoreChecked())) throw new Error('内核重启失败')
      if ((await mihomoConfig()).tun?.enable !== enabled) throw new Error('虚拟网卡未生效')
    },
    async () => {
      if (config.tun?.enable !== saved || (updateDns && config.dns?.enable !== dns)) {
        await patchControledMihomoConfig({
          tun: { enable: saved },
          ...(updateDns && { dns: { enable: dns } })
        })
      }
      if (restarted) {
        if (!(await restartCoreChecked())) throw new Error('内核恢复失败')
        if ((await mihomoConfig()).tun?.enable !== previous) throw new Error('虚拟网卡恢复失败')
      }
    },
    data
  )
}

export function registerRuntime(mcp: McpServer, ctx: ManagementContext): void {
  if (ctx.enabled('set_mode')) {
    mcp.registerTool(
      'set_mode',
      { description: '切换出站模式并核对内核状态。', inputSchema: { mode: modes }, annotations },
      ({ mode }) => ctx.mutate('set_mode', mode, () => setMode(ctx, mode))
    )
  }
  if (ctx.enabled('set_system_proxy')) {
    mcp.registerTool(
      'set_system_proxy',
      { description: '开关系统代理，核对应用配置。', inputSchema: toggle, annotations },
      ({ enabled }) =>
        ctx.mutate('set_system_proxy', String(enabled), () => setSystemProxy(ctx, enabled))
    )
  }
  if (ctx.enabled('set_tun')) {
    mcp.registerTool(
      'set_tun',
      {
        description: '开关虚拟网卡并重启内核，开启时同步启用由应用接管的 DNS。',
        inputSchema: toggle,
        annotations
      },
      ({ enabled }) => ctx.mutate('set_tun', String(enabled), () => setTun(ctx, enabled))
    )
  }
}
