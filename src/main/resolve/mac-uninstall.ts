import { t } from '../../shared/i18n'
import { app, dialog, shell } from 'electron'
import path from 'node:path'
import { setNotQuitDialog } from '..'
import { getAppConfig } from '../config'
import { checkAutoRun, disableAutoRun } from '../sys/autoRun'
import { triggerSysProxy } from '../sys/sysproxy'
import { execWithElevation } from '../utils/elevation'

let uninstalling = false
let serviceRemoved = false

export async function uninstallMacApp(window: Electron.BrowserWindow): Promise<void> {
  if (process.platform !== 'darwin' || !app.isPackaged || uninstalling) return
  uninstalling = true
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      message: t('卸载 Perzike？'),
      detail: t('系统服务和登录启动项将被移除，应用将移到废纸篓。订阅与配置会保留。'),
      buttons: [t('取消'), t('卸载')],
      defaultId: 0,
      cancelId: 0
    })
    if (response !== 1) return

    const bundle = path.resolve(process.resourcesPath, '../..')
    if (path.basename(bundle) !== 'Perzike.app') throw new Error(t('无法确认 Perzike 应用包的位置'))

    const { sysProxy, onlyActiveDevice = false } = await getAppConfig()
    if (!serviceRemoved && sysProxy.enable) await triggerSysProxy(false, onlyActiveDevice)

    try {
      if (!serviceRemoved) {
        await execWithElevation('/bin/sh', [
          path.join(process.resourcesPath, 'perzike-uninstall.command'),
          '--service-only'
        ])
        serviceRemoved = true
      }
    } catch (error) {
      if (!String(error).includes('(-128)')) throw error
      if (sysProxy.enable) {
        await triggerSysProxy(true, onlyActiveDevice).catch((restoreError) => {
          console.error(t('恢复系统代理失败'), restoreError)
        })
      }
      return
    }

    try {
      if (await checkAutoRun()) await disableAutoRun()
    } catch (error) {
      dialog.showErrorBox(
        t('系统服务已清理'),
        `登录启动项清理失败。应用仍保留，可再次点击卸载重试。\n${String(error)}`
      )
      return
    }
    try {
      await shell.trashItem(bundle)
    } catch {
      await dialog.showMessageBox({
        type: 'warning',
        message: t('系统服务已清理'),
        detail: t('无法自动将应用移到废纸篓。退出后，请在 Finder 中手动移除 Perzike。')
      })
    }
    setNotQuitDialog()
    app.quit()
  } catch (error) {
    dialog.showErrorBox(t('卸载未完成'), error instanceof Error ? error.message : String(error))
  } finally {
    uninstalling = false
  }
}
