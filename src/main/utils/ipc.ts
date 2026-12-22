import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { resolveLanguage, setLanguage, t } from '../../shared/i18n'
import { createApplicationMenu } from '../resolve/menu'
import {
  mihomoChangeProxy,
  mihomoCloseConnections,
  mihomoCloseConnection,
  mihomoGroupDelay,
  mihomoGroups,
  mihomoProxies,
  mihomoProxyDelay,
  mihomoProxyProviders,
  mihomoRuleProviders,
  mihomoRules,
  mihomoUnfixedProxy,
  mihomoUpdateProxyProviders,
  mihomoUpdateRuleProviders,
  mihomoUpgrade,
  mihomoUpgradeUI,
  mihomoUpgradeGeo,
  mihomoVersion,
  mihomoConfig,
  patchMihomoConfig,
  restartMihomoLogs,
  restartMihomoConnections,
  mihomoRulesDisable
} from '../core/mihomoApi'
import { checkAutoRun, disableAutoRun, enableAutoRun } from '../sys/autoRun'
import {
  getAppConfig,
  patchAppConfig,
  updateProxyGroupState,
  getControledMihomoConfig,
  patchControledMihomoConfig,
  getProfileConfig,
  getCurrentProfileItem,
  getProfileItem,
  addProfileItem,
  removeProfileItem,
  changeCurrentProfile,
  getProfileStr,
  getFileStr,
  getFilePreviewStr,
  setFileStr,
  saveFileStrWithElevation,
  setProfileStr,
  updateProfileItem,
  setProfileConfig,
  getOverrideConfig,
  setOverrideConfig,
  getOverrideItem,
  addOverrideItem,
  removeOverrideItem,
  getOverride,
  setOverride,
  updateOverrideItem
} from '../config'
import {
  startSubStoreFrontendServer,
  startSubStoreBackendServer,
  stopSubStoreFrontendServer,
  stopSubStoreBackendServer,
  downloadSubStore,
  subStoreFrontendPort,
  subStorePort
} from '../resolve/server'
import {
  manualGrantCorePermition,
  quitWithoutCore,
  restartCore,
  startNetworkDetection,
  stopCore,
  stopNetworkDetection,
  revokeCorePermission,
  checkCorePermission
} from '../core/manager'
import { triggerSysProxy } from '../sys/sysproxy'
import {
  checkUpdate,
  downloadAndInstallUpdate,
  cancelUpdate,
  hasUpdateToken,
  saveUpdateToken
} from '../resolve/autoUpdater'
import {
  checkElevateTask,
  deleteElevateTask,
  getFilePath,
  openFile,
  openUWPTool,
  readTextFile,
  resetAppConfig,
  setNativeTheme,
  setupFirewall
} from '../sys/misc'
import {
  serviceStatus,
  installService,
  uninstallService,
  startService,
  stopService,
  initService,
  testServiceConnection,
  restartService
} from '../service/manager'
import { patchCoreProfile } from '../service/api'
import { coreLogPath, findSystemMihomo, logDir } from '../utils/dirs'
import {
  getRuntimeConfig,
  getRuntimeConfigStr,
  getRawProfileStr,
  getCurrentProfileStr,
  getOverrideProfileStr
} from '../core/factory'
import {
  listLocalBackups,
  listWebdavBackups,
  localBackup,
  localDelete,
  localRestore,
  webdavBackup,
  webdavDelete,
  webdavRestore
} from '../resolve/backup'
import { getInterfaces } from '../sys/interface'
import {
  copyMcpConfig,
  getMcpSettings,
  saveMcpSettings,
  previewMcpTools,
  getMcpToolPanel,
  testMcpConnection
} from '../resolve/mcp'
import { getMcpActivity } from '../resolve/mcpCatalog'
import { mcpSkill } from '../resolve/mcpSkill'
import {
  buildContextMenu,
  closeTrayIcon,
  copyEnv,
  setDockVisible,
  showTrayIcon,
  tray
} from '../resolve/tray'
import { registerShortcut } from '../resolve/shortcut'
import { uninstallMacApp } from '../resolve/mac-uninstall'
import {
  closeMainWindow,
  mainWindow,
  setNotQuitDialog,
  showMainWindow,
  triggerMainWindow
} from '..'
import { subStoreCollections, subStoreSubs } from '../core/subStoreApi'
import path from 'path'
import v8 from 'v8'
import { getGistUrl } from '../resolve/gistApi'
import { getIconDataURL, getImageDataURL } from './icon'
import { startMonitor } from '../resolve/trafficMonitor'
import { closeFloatingWindow, showContextMenu, showFloatingWindow } from '../resolve/floatingWindow'
import { getAppName } from './appName'
import { getUserAgent } from './userAgent'
import { appendAppLog, clearCachedMihomoLogs, getCachedMihomoLogs } from './log'
import { showNotification } from './notification'
import { clearTrafficStats, getTrafficStats, getTrafficStatsDetail } from '../resolve/trafficStats'

function ipcErrorWrapper<T>( // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (...args: any[]) => Promise<T> // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (...args: any[]) => Promise<T | { invokeError: unknown }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (...args: any[]) => {
    try {
      return await fn(...args)
    } catch (e) {
      if (e && typeof e === 'object') {
        if ('message' in e) {
          return { invokeError: e.message }
        } else {
          return { invokeError: JSON.stringify(e) }
        }
      }
      if (e instanceof Error || typeof e === 'string') {
        return { invokeError: e }
      }
      return { invokeError: 'Unknown Error' }
    }
  }
}

async function patchAppConfigWithServiceSync(patch: Partial<AppConfig>): Promise<void> {
  if (patch.core === 'mihomo-alpha') {
    const { ensurePreviewCore } = await import('../core/preview')
    await ensurePreviewCore()
  }
  await patchAppConfig(patch)
  if ('appLanguage' in patch) {
    const language = resolveLanguage(patch.appLanguage, app.getPreferredSystemLanguages())
    setLanguage(language)
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('appLanguageChanged', language)
    }
    await createApplicationMenu()
    if (tray && process.platform === 'linux') {
      tray.setContextMenu(await buildContextMenu())
    }
  }

  if (!('saveLogs' in patch || 'maxLogFileSizeMB' in patch)) {
    return
  }

  const {
    corePermissionMode = 'elevated',
    saveLogs = true,
    maxLogFileSizeMB = 20
  } = await getAppConfig()
  if (corePermissionMode !== 'service') {
    return
  }

  void patchCoreProfile({
    log_path: coreLogPath(),
    save_logs: saveLogs,
    max_log_file_size_mb: maxLogFileSizeMB
  }).catch((error) => {
    void appendAppLog(`[Service]: sync core log config failed, ${error}\n`)
  })
}

export function registerIpcMainHandlers(): void {
  ipcMain.handle('getMcpSettings', (event) =>
    ipcErrorWrapper(async () => {
      if (event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 设置仅可在主窗口访问')
      return getMcpSettings()
    })()
  )
  ipcMain.handle('saveMcpSettings', (event, update: unknown) =>
    ipcErrorWrapper(() => {
      if (event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 设置仅可在主窗口修改')
      return saveMcpSettings(update)
    })()
  )
  ipcMain.handle('mcpSkill', (event, target: unknown, action: unknown) =>
    ipcErrorWrapper(async () => {
      if (!event.senderFrame || event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 设置仅可在主窗口访问')
      return mcpSkill(target, action)
    })()
  )
  ipcMain.handle('getMcpToolPanel', (event, permissions: unknown, groups: unknown, id: unknown) =>
    ipcErrorWrapper(async () => {
      if (!event.senderFrame || event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 设置仅可在主窗口访问')
      return getMcpToolPanel(permissions, groups, id)
    })()
  )
  ipcMain.handle('getMcpActivity', (event) =>
    ipcErrorWrapper(async () => {
      if (event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 设置仅可在主窗口访问')
      return getMcpActivity()
    })()
  )
  ipcMain.handle('previewMcpTools', (event, permissions: unknown, groups: unknown) =>
    ipcErrorWrapper(async () => {
      if (event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 设置仅可在主窗口访问')
      return previewMcpTools(permissions, groups)
    })()
  )
  ipcMain.handle('testMcpConnection', (event, candidate: unknown) =>
    ipcErrorWrapper(async () => {
      if (event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 设置仅可在主窗口访问')
      return testMcpConnection(candidate)
    })()
  )
  ipcMain.handle('copyMcpConfig', (event, candidate: unknown, format: unknown) =>
    ipcErrorWrapper(async () => {
      if (event.senderFrame !== mainWindow?.webContents.mainFrame)
        throw new Error('MCP 配置仅可在主窗口复制')
      copyMcpConfig(candidate, format)
    })()
  )
  ipcMain.handle('mihomoVersion', ipcErrorWrapper(mihomoVersion))
  ipcMain.handle('mihomoConfig', ipcErrorWrapper(mihomoConfig))
  ipcMain.handle('mihomoCloseConnection', (_e, id) => ipcErrorWrapper(mihomoCloseConnection)(id))
  ipcMain.handle('mihomoCloseConnections', (_e, name) =>
    ipcErrorWrapper(mihomoCloseConnections)(name)
  )
  ipcMain.handle('mihomoRules', ipcErrorWrapper(mihomoRules))
  ipcMain.handle('mihomoProxies', ipcErrorWrapper(mihomoProxies))
  ipcMain.handle('mihomoGroups', ipcErrorWrapper(mihomoGroups))
  ipcMain.handle('mihomoProxyProviders', ipcErrorWrapper(mihomoProxyProviders))
  ipcMain.handle('mihomoUpdateProxyProviders', (_e, name) =>
    ipcErrorWrapper(mihomoUpdateProxyProviders)(name)
  )
  ipcMain.handle('mihomoRuleProviders', ipcErrorWrapper(mihomoRuleProviders))
  ipcMain.handle('mihomoUpdateRuleProviders', (_e, name) =>
    ipcErrorWrapper(mihomoUpdateRuleProviders)(name)
  )
  ipcMain.handle('mihomoChangeProxy', (_e, group, proxy) =>
    ipcErrorWrapper(mihomoChangeProxy)(group, proxy)
  )
  ipcMain.handle('mihomoUnfixedProxy', (_e, group) => ipcErrorWrapper(mihomoUnfixedProxy)(group))
  ipcMain.handle('mihomoUpgradeGeo', ipcErrorWrapper(mihomoUpgradeGeo))
  ipcMain.handle('mihomoUpgradeUI', ipcErrorWrapper(mihomoUpgradeUI))
  ipcMain.handle('mihomoUpgrade', (_e, channel) => ipcErrorWrapper(mihomoUpgrade)(channel))
  ipcMain.handle('mihomoProxyDelay', (_e, proxy, url) =>
    ipcErrorWrapper(mihomoProxyDelay)(proxy, url)
  )
  ipcMain.handle('mihomoGroupDelay', (_e, group, url) =>
    ipcErrorWrapper(mihomoGroupDelay)(group, url)
  )
  ipcMain.handle('mihomoRulesDisable', (_e, rules) => ipcErrorWrapper(mihomoRulesDisable)(rules))
  ipcMain.handle('patchMihomoConfig', (_e, patch) => ipcErrorWrapper(patchMihomoConfig)(patch))
  ipcMain.handle('restartMihomoLogs', ipcErrorWrapper(restartMihomoLogs))
  ipcMain.handle('checkAutoRun', ipcErrorWrapper(checkAutoRun))
  ipcMain.handle('enableAutoRun', ipcErrorWrapper(enableAutoRun))
  ipcMain.handle('disableAutoRun', ipcErrorWrapper(disableAutoRun))
  ipcMain.handle('getAppConfig', (_e, force) => ipcErrorWrapper(getAppConfig)(force))
  ipcMain.handle('getAppLanguage', async () =>
    resolveLanguage((await getAppConfig()).appLanguage, app.getPreferredSystemLanguages())
  )
  ipcMain.handle('getCachedMihomoLogs', () => getCachedMihomoLogs())
  ipcMain.handle('clearCachedMihomoLogs', () => clearCachedMihomoLogs())
  ipcMain.handle('patchAppConfig', (_e, config) =>
    ipcErrorWrapper(patchAppConfigWithServiceSync)(config)
  )
  ipcMain.handle('updateProxyGroupState', (_e, profileId, state) =>
    ipcErrorWrapper(updateProxyGroupState)(profileId, state)
  )
  ipcMain.handle('getControledMihomoConfig', (_e, force) =>
    ipcErrorWrapper(getControledMihomoConfig)(force)
  )
  ipcMain.handle('patchControledMihomoConfig', (_e, config) =>
    ipcErrorWrapper(patchControledMihomoConfig)(config)
  )
  ipcMain.handle('getProfileConfig', (_e, force) => ipcErrorWrapper(getProfileConfig)(force))
  ipcMain.handle('setProfileConfig', (_e, config) => ipcErrorWrapper(setProfileConfig)(config))
  ipcMain.handle('getCurrentProfileItem', ipcErrorWrapper(getCurrentProfileItem))
  ipcMain.handle('getProfileItem', (_e, id) => ipcErrorWrapper(getProfileItem)(id))
  ipcMain.handle('getProfileStr', (_e, id) => ipcErrorWrapper(getProfileStr)(id))
  ipcMain.handle('getFileStr', (_e, path) => ipcErrorWrapper(getFileStr)(path))
  ipcMain.handle('getFilePreviewStr', (_e, path, format) =>
    ipcErrorWrapper(getFilePreviewStr)(path, format)
  )
  ipcMain.handle('setFileStr', (_e, path, str) => ipcErrorWrapper(setFileStr)(path, str))
  ipcMain.handle('saveFileStrWithElevation', (_e, path, str) =>
    ipcErrorWrapper(saveFileStrWithElevation)(path, str)
  )
  ipcMain.handle('setProfileStr', (_e, id, str) => ipcErrorWrapper(setProfileStr)(id, str))
  ipcMain.handle('updateProfileItem', (_e, item) => ipcErrorWrapper(updateProfileItem)(item))
  ipcMain.handle('changeCurrentProfile', (_e, id) => ipcErrorWrapper(changeCurrentProfile)(id))
  ipcMain.handle('addProfileItem', (_e, item) => ipcErrorWrapper(addProfileItem)(item))
  ipcMain.handle('removeProfileItem', (_e, id) => ipcErrorWrapper(removeProfileItem)(id))
  ipcMain.handle('getOverrideConfig', (_e, force) => ipcErrorWrapper(getOverrideConfig)(force))
  ipcMain.handle('setOverrideConfig', (_e, config) => ipcErrorWrapper(setOverrideConfig)(config))
  ipcMain.handle('getOverrideItem', (_e, id) => ipcErrorWrapper(getOverrideItem)(id))
  ipcMain.handle('addOverrideItem', (_e, item) => ipcErrorWrapper(addOverrideItem)(item))
  ipcMain.handle('removeOverrideItem', (_e, id) => ipcErrorWrapper(removeOverrideItem)(id))
  ipcMain.handle('updateOverrideItem', (_e, item) => ipcErrorWrapper(updateOverrideItem)(item))
  ipcMain.handle('getOverride', (_e, id, ext) => ipcErrorWrapper(getOverride)(id, ext))
  ipcMain.handle('setOverride', (_e, id, ext, str) => ipcErrorWrapper(setOverride)(id, ext, str))
  ipcMain.handle('restartCore', ipcErrorWrapper(restartCore))
  ipcMain.handle('stopCore', ipcErrorWrapper(stopCore))
  ipcMain.handle('restartMihomoConnections', ipcErrorWrapper(restartMihomoConnections))
  ipcMain.handle('getTrafficStats', (_e, period, groupBy) =>
    ipcErrorWrapper(async () => getTrafficStats(period, groupBy))()
  )
  ipcMain.handle('getTrafficStatsDetail', (_e, period, groupBy, key) =>
    ipcErrorWrapper(async () => getTrafficStatsDetail(period, groupBy, key))()
  )
  ipcMain.handle('clearTrafficStats', ipcErrorWrapper(clearTrafficStats))
  ipcMain.handle('startMonitor', (_e, detached) => ipcErrorWrapper(startMonitor)(detached))
  ipcMain.handle('triggerSysProxy', (_e, enable, onlyActiveDevice, useRegistry) =>
    ipcErrorWrapper(triggerSysProxy)(enable, onlyActiveDevice, useRegistry)
  )
  ipcMain.handle('manualGrantCorePermition', (_e, cores?: ('mihomo' | 'mihomo-alpha')[]) =>
    ipcErrorWrapper(manualGrantCorePermition)(cores)
  )
  ipcMain.handle('checkCorePermission', () => ipcErrorWrapper(checkCorePermission)())
  ipcMain.handle('revokeCorePermission', (_e, cores?: ('mihomo' | 'mihomo-alpha')[]) =>
    ipcErrorWrapper(revokeCorePermission)(cores)
  )
  ipcMain.handle('checkElevateTask', () => ipcErrorWrapper(checkElevateTask)())
  ipcMain.handle('deleteElevateTask', () => ipcErrorWrapper(deleteElevateTask)())
  ipcMain.handle('serviceStatus', () => ipcErrorWrapper(serviceStatus)())
  ipcMain.handle('testServiceConnection', () => ipcErrorWrapper(testServiceConnection)())
  ipcMain.handle('initService', () => ipcErrorWrapper(initService)())
  ipcMain.handle('installService', () => ipcErrorWrapper(installService)())
  ipcMain.handle('uninstallService', () => ipcErrorWrapper(uninstallService)())
  ipcMain.handle('startService', () => ipcErrorWrapper(startService)())
  ipcMain.handle('restartService', () => ipcErrorWrapper(restartService)())
  ipcMain.handle('stopService', () => ipcErrorWrapper(stopService)())
  ipcMain.handle('findSystemMihomo', () => findSystemMihomo())
  ipcMain.handle('getFilePath', (_e, ext) => getFilePath(ext))
  ipcMain.handle('readTextFile', (_e, filePath) => ipcErrorWrapper(readTextFile)(filePath))
  ipcMain.handle('getRuntimeConfigStr', ipcErrorWrapper(getRuntimeConfigStr))
  ipcMain.handle('getRawProfileStr', ipcErrorWrapper(getRawProfileStr))
  ipcMain.handle('getCurrentProfileStr', ipcErrorWrapper(getCurrentProfileStr))
  ipcMain.handle('getOverrideProfileStr', ipcErrorWrapper(getOverrideProfileStr))
  ipcMain.handle('getRuntimeConfig', ipcErrorWrapper(getRuntimeConfig))
  ipcMain.handle('downloadAndInstallUpdate', (_e, version) =>
    ipcErrorWrapper(downloadAndInstallUpdate)(version)
  )
  ipcMain.handle('checkUpdate', ipcErrorWrapper(checkUpdate))
  ipcMain.handle('hasUpdateToken', (event) => {
    if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) return false
    return hasUpdateToken()
  })
  ipcMain.handle('saveUpdateToken', (event, input: unknown) =>
    ipcErrorWrapper(() => {
      if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame)
        throw new Error('更新令牌仅可在主窗口设置')
      return saveUpdateToken(input)
    })()
  )
  ipcMain.handle('cancelUpdate', ipcErrorWrapper(cancelUpdate))
  ipcMain.handle('getVersion', () => app.getVersion())
  ipcMain.handle('platform', () => process.platform)
  ipcMain.handle('openUWPTool', ipcErrorWrapper(openUWPTool))
  ipcMain.handle('setupFirewall', ipcErrorWrapper(setupFirewall))
  ipcMain.handle('getInterfaces', getInterfaces)
  ipcMain.handle('webdavBackup', ipcErrorWrapper(webdavBackup))
  ipcMain.handle('webdavRestore', (_e, filename) => ipcErrorWrapper(webdavRestore)(filename))
  ipcMain.handle('listWebdavBackups', ipcErrorWrapper(listWebdavBackups))
  ipcMain.handle('webdavDelete', (_e, filename) => ipcErrorWrapper(webdavDelete)(filename))
  ipcMain.handle(
    'localBackup',
    ipcErrorWrapper(async () => {
      const result = await dialog.showOpenDialog({
        properties: ['openDirectory'],
        title: t('选择备份位置')
      })
      if (result.canceled || !result.filePaths.length) {
        throw new Error('用户取消操作')
      }
      return await localBackup(result.filePaths[0])
    })
  )
  ipcMain.handle('localRestore', (_e, backupDir, filename) =>
    ipcErrorWrapper(localRestore)(path.join(backupDir, filename))
  )
  ipcMain.handle(
    'listLocalBackups',
    ipcErrorWrapper(async () => {
      const result = await dialog.showOpenDialog({
        properties: ['openDirectory'],
        title: t('选择备份目录')
      })
      if (result.canceled || !result.filePaths.length) {
        throw new Error('用户取消操作')
      }
      const backupDir = result.filePaths[0]
      const files = await listLocalBackups(backupDir)
      return { backupDir, files }
    })
  )
  ipcMain.handle('localDelete', (_e, backupDir, filename) =>
    ipcErrorWrapper(localDelete)(backupDir, filename)
  )
  ipcMain.handle('registerShortcut', (_e, oldShortcut, newShortcut, action) =>
    ipcErrorWrapper(registerShortcut)(oldShortcut, newShortcut, action)
  )
  ipcMain.handle('startSubStoreFrontendServer', () =>
    ipcErrorWrapper(startSubStoreFrontendServer)()
  )
  ipcMain.handle('stopSubStoreFrontendServer', () => ipcErrorWrapper(stopSubStoreFrontendServer)())
  ipcMain.handle('startSubStoreBackendServer', () => ipcErrorWrapper(startSubStoreBackendServer)())
  ipcMain.handle('stopSubStoreBackendServer', () => ipcErrorWrapper(stopSubStoreBackendServer)())
  ipcMain.handle('downloadSubStore', () => ipcErrorWrapper(downloadSubStore)())

  ipcMain.handle('subStorePort', () => subStorePort)
  ipcMain.handle('subStoreFrontendPort', () => subStoreFrontendPort)
  ipcMain.handle('subStoreSubs', () => ipcErrorWrapper(subStoreSubs)())
  ipcMain.handle('subStoreCollections', () => ipcErrorWrapper(subStoreCollections)())
  ipcMain.handle('getGistUrl', ipcErrorWrapper(getGistUrl))
  ipcMain.handle('setNativeTheme', (_e, theme) => {
    setNativeTheme(theme)
  })
  ipcMain.handle('setTitleBarOverlay', (_e, overlay) =>
    ipcErrorWrapper(async (overlay): Promise<void> => {
      if (typeof mainWindow?.setTitleBarOverlay === 'function') {
        mainWindow.setTitleBarOverlay(overlay)
      }
    })(overlay)
  )
  ipcMain.handle('setAlwaysOnTop', (_e, alwaysOnTop) => {
    mainWindow?.setAlwaysOnTop(alwaysOnTop)
  })
  ipcMain.handle('isAlwaysOnTop', () => {
    return mainWindow?.isAlwaysOnTop()
  })
  ipcMain.handle('showTrayIcon', () => ipcErrorWrapper(showTrayIcon)())
  ipcMain.handle('closeTrayIcon', () => ipcErrorWrapper(closeTrayIcon)())
  ipcMain.handle('setDockVisible', (_e, visible: boolean) => setDockVisible(visible))
  ipcMain.handle('showMainWindow', showMainWindow)
  ipcMain.handle('closeMainWindow', closeMainWindow)
  ipcMain.handle('triggerMainWindow', triggerMainWindow)
  ipcMain.handle('showFloatingWindow', () => ipcErrorWrapper(showFloatingWindow)())
  ipcMain.handle('closeFloatingWindow', () => ipcErrorWrapper(closeFloatingWindow)())
  ipcMain.handle('showContextMenu', () => ipcErrorWrapper(showContextMenu)())
  ipcMain.handle('openFile', (_e, type, id, ext) => openFile(type, id, ext))
  ipcMain.handle('openDevTools', () => {
    mainWindow?.webContents.openDevTools()
  })
  ipcMain.handle('createHeapSnapshot', () => {
    v8.writeHeapSnapshot(path.join(logDir(), `${Date.now()}.heapsnapshot`))
  })
  ipcMain.handle('getUserAgent', () => ipcErrorWrapper(getUserAgent)())
  ipcMain.handle('getAppName', (_e, appPath) => ipcErrorWrapper(getAppName)(appPath))
  ipcMain.handle('getImageDataURL', (_e, url) => ipcErrorWrapper(getImageDataURL)(url))
  ipcMain.handle('getIconDataURL', (_e, appPath) => ipcErrorWrapper(getIconDataURL)(appPath))
  ipcMain.handle('copyEnv', (_e, type) => ipcErrorWrapper(copyEnv)(type))
  ipcMain.handle('alert', (_e, msg) => {
    void showNotification({ title: 'Perzike', body: msg, variant: 'danger' })
  })
  ipcMain.handle('resetAppConfig', resetAppConfig)
  ipcMain.handle('relaunchApp', () => {
    setNotQuitDialog()
    app.relaunch()
    app.quit()
  })
  ipcMain.handle('quitWithoutCore', ipcErrorWrapper(quitWithoutCore))
  ipcMain.handle('startNetworkDetection', ipcErrorWrapper(startNetworkDetection))
  ipcMain.handle('stopNetworkDetection', ipcErrorWrapper(stopNetworkDetection))
  ipcMain.handle('quitApp', () => app.quit())
  ipcMain.handle('uninstallMacApp', (event) => {
    if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) return
    return uninstallMacApp(mainWindow)
  })
  ipcMain.handle('notDialogQuit', () => {
    setNotQuitDialog()
    app.quit()
  })
}
