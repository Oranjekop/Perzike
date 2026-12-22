import { electronApp, optimizer, is } from './utils/electron-utils'
import { registerIpcMainHandlers } from './utils/ipc'
import windowStateKeeper from 'electron-window-state'
import { app, shell, BrowserWindow, Menu, powerMonitor, ipcMain, nativeTheme } from 'electron'
import { addOverrideItem, addProfileItem, getAppConfig, patchControledMihomoConfig } from './config'
import { quitWithoutCore, startCore, stopCore } from './core/manager'
import { disableSysProxySync, triggerSysProxy } from './sys/sysproxy'
import roundedIcon from '../../build/icon-rounded.png?asset'
import icoIcon from '../../build/icon.ico?asset'
import { createTray } from './resolve/tray'
import { createApplicationMenu } from './resolve/menu'
import { resolveLanguage, setLanguage } from '../shared/i18n'
import { init } from './utils/init'
import { join } from 'path'
import { release as osRelease } from 'os'
import { initShortcut } from './resolve/shortcut'
import { spawn } from 'child_process'
import { migrateWindowsAutoRun } from './sys/autoRun'
import { initProfileUpdater } from './core/profileUpdater'
import { exePath } from './utils/dirs'
import { startMonitor } from './resolve/trafficMonitor'
import { showFloatingWindow } from './resolve/floatingWindow'
import { getAppConfigSync } from './config/app'
import {
  initService,
  installService,
  isServiceUninitialized,
  serviceStatus,
  startService
} from './service/manager'
import { getUserAgent } from './utils/userAgent'
import { showNotification } from './utils/notification'
import { initMcp, stopMcp } from './resolve/mcp'
import { closeLogbook } from './resolve/mcpLogStore'
import { flushCaptures } from './resolve/mcpCapture'
import { stopPolicyAvoidance } from './resolve/mcpPolicies'
import { flushTrafficStats } from './resolve/trafficStats'
import { cleanupForExit } from './utils/shutdown'

let quitTimeout: NodeJS.Timeout | null = null
export let mainWindow: BrowserWindow | null = null
let isCreatingWindow = false
let windowShown = false
let createWindowPromiseResolve: (() => void) | null = null
let createWindowPromise: Promise<void> | null = null

const titleBarOverlayColors = {
  dark: {
    color: '#18181b',
    symbolColor: '#f5f5f5'
  },
  light: {
    color: '#f7f7f7',
    symbolColor: '#171717'
  }
}

function getResolvedTitleBarTheme(theme: AppTheme): 'light' | 'dark' {
  if (theme === 'dark' || theme === 'light') {
    return theme
  }
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

function getRuntimeIcon(): string {
  if (app.isPackaged) {
    const iconName = process.platform === 'win32' ? 'icon.ico' : 'icon-rounded.png'
    return join(process.resourcesPath, 'runtime-icons', iconName)
  }

  if (process.platform === 'win32') {
    return icoIcon
  }
  return roundedIcon
}

export function updateRuntimeIcon(): void {
  if (!app.isReady()) return

  if (process.platform === 'win32') {
    mainWindow?.setIcon(getRuntimeIcon())
  }
}

async function scheduleLightweightMode(): Promise<void> {
  const {
    autoLightweight = false,
    autoLightweightDelay = 60,
    autoLightweightMode = 'core'
  } = await getAppConfig()

  if (!autoLightweight) return

  if (quitTimeout) {
    clearTimeout(quitTimeout)
  }

  const enterLightweightMode = async (): Promise<void> => {
    if (autoLightweightMode === 'core') {
      await quitWithoutCore()
    } else if (autoLightweightMode === 'tray') {
      if (mainWindow && !mainWindow.isVisible()) {
        mainWindow.destroy()
        if (process.platform === 'darwin' && app.dock) {
          app.dock.hide()
        }
      }
    }
  }

  quitTimeout = setTimeout(enterLightweightMode, autoLightweightDelay * 1000)
}

const syncConfig = getAppConfigSync()

function exitApp(): void {
  disableSysProxySync()
  app.exit()
}

const shouldDisableTunInDev = process.platform === 'win32' && is.dev

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
}

export function customRelaunch(): void {
  const script = `while kill -0 ${process.pid} 2>/dev/null; do
  sleep 0.1
done
${process.argv.join(' ')} & disown
exit
`
  spawn('sh', ['-c', `"${script}"`], {
    shell: true,
    detached: true,
    stdio: 'ignore'
  })
}

if (process.platform === 'linux') {
  app.relaunch = customRelaunch
}

const electronMajor = parseInt(process.versions.electron.split('.')[0], 10) || 0

if (process.platform === 'win32' && !exePath().startsWith('C') && electronMajor < 38) {
  // https://github.com/electron/electron/issues/43278
  // https://github.com/electron/electron/issues/36698
  app.commandLine.appendSwitch('in-process-gpu')
}

const initPromise = init()

if (syncConfig.disableGPU) {
  app.disableHardwareAcceleration()
}

app.on('second-instance', async (_event, commandline) => {
  showMainWindow()
  const url = commandline.pop()
  if (url) {
    await handleDeepLink(url)
  }
})

app.on('open-url', async (_event, url) => {
  showMainWindow()
  await handleDeepLink(url)
})

let isQuitting = false,
  notQuitDialog = false

let lastQuitAttempt = 0

export function setNotQuitDialog(): void {
  notQuitDialog = true
}

function showWindow(): number {
  if (mainWindow) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    } else if (!mainWindow.isVisible()) {
      mainWindow.show()
    }
    mainWindow.focusOnWebView()
    mainWindow.setAlwaysOnTop(true, 'pop-up-menu')
    mainWindow.focus()
    mainWindow.setAlwaysOnTop(false)

    if (!mainWindow.isMinimized()) {
      return 100
    }
  }
  return 500
}

function showQuitConfirmDialog(): Promise<boolean> {
  return new Promise((resolve) => {
    if (!mainWindow) {
      resolve(true)
      return
    }

    const delay = showWindow()
    setTimeout(() => {
      mainWindow?.webContents.send('show-quit-confirm')
      const handleQuitConfirm = (_event: Electron.IpcMainEvent, confirmed: boolean): void => {
        ipcMain.off('quit-confirm-result', handleQuitConfirm)
        resolve(confirmed)
      }
      ipcMain.once('quit-confirm-result', handleQuitConfirm)
    }, delay)
  })
}

app.on('window-all-closed', () => {
  // Don't quit app when all windows are closed
})

async function quitApplication(useRegistry = false): Promise<void> {
  if (isQuitting) return
  isQuitting = true
  stopMcp()
  if (quitTimeout) {
    clearTimeout(quitTimeout)
    quitTimeout = null
  }
  try {
    await cleanupForExit(
      [
        { name: 'traffic stats', timeoutMs: 17000, run: flushTrafficStats },
        { name: 'MCP policy', timeoutMs: 2000, run: stopPolicyAvoidance },
        {
          name: 'system proxy',
          timeoutMs: 5000,
          run: () => triggerSysProxy(false, false, useRegistry)
        },
        { name: 'core', timeoutMs: 12000, run: () => stopCore() },
        {
          name: 'MCP history',
          timeoutMs: 2500,
          run: async () => {
            const results = await Promise.allSettled([closeLogbook(), flushCaptures()])
            for (const result of results) if (result.status === 'rejected') throw result.reason
          }
        }
      ],
      (name, error) => console.error('[Shutdown] ' + name, error)
    )
  } finally {
    exitApp()
  }
}

let quitConfirmPending = false
app.on('before-quit', async (e) => {
  // Keep windows alive until cleanup completes; repeated requests share this shutdown.
  e.preventDefault()
  if (isQuitting) return

  const now = Date.now()
  if (notQuitDialog || now - lastQuitAttempt < 500) {
    await quitApplication()
    return
  }
  if (quitConfirmPending) return
  lastQuitAttempt = now
  quitConfirmPending = true
  try {
    if (await showQuitConfirmDialog()) await quitApplication()
  } finally {
    quitConfirmPending = false
  }
})

powerMonitor.on('shutdown', () => {
  void quitApplication(true)
})

app.on('will-quit', () => {
  disableSysProxySync()
})

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  setLanguage(resolveLanguage(syncConfig.appLanguage, app.getPreferredSystemLanguages()))
  // Set app user model id for windows
  electronApp.setAppUserModelId('perzike.app')
  try {
    await initPromise
    if (gotTheLock && app.isPackaged) await migrateWindowsAutoRun()
    if (shouldDisableTunInDev) {
      await patchControledMihomoConfig({ tun: { enable: false } })
    }
  } catch (e) {
    void showNotification({ title: '应用初始化失败', body: `${e}`, variant: 'danger' })
    app.quit()
    return
  }

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })
  const appConfig = await getAppConfig()
  setLanguage(resolveLanguage(appConfig.appLanguage, app.getPreferredSystemLanguages()))
  nativeTheme.themeSource = appConfig.appTheme ?? 'system'
  await initMcp().catch(() => {
    void showNotification({
      title: 'MCP 启动失败',
      body: '请在侧栏的 MCP 页面检查端口和密钥。',
      variant: 'danger'
    })
  })
  const { showFloatingWindow: showFloating = false, disableTray = false } = appConfig
  registerIpcMainHandlers()

  const createWindowPromise = createWindow(appConfig)

  let coreStarted = false

  const coreStartPromise = (async (): Promise<void> => {
    try {
      const status = app.isPackaged ? await serviceStatus() : undefined
      const serviceMissing = status === 'not-installed'
      if (serviceMissing) {
        await installService()
      } else if (status === 'stopped') {
        await startService()
      }
      if (
        serviceMissing ||
        ((status === 'need-init' || status === 'stopped') && (await isServiceUninitialized()))
      ) {
        await initService()
      }
      const [startPromise] = await startCore()
      startPromise.then(async () => {
        if (status && status !== 'running' && appConfig.sysProxy.enable) {
          await triggerSysProxy(true, appConfig.onlyActiveDevice ?? false).catch((error) => {
            void showNotification({
              title: '系统代理启用失败',
              body: String(error),
              variant: 'danger'
            })
          })
        }
        await initProfileUpdater()
      })
      coreStarted = true
    } catch (e) {
      if (e instanceof Error && e.name === 'UserCancelledError') return
      void showNotification({ title: '内核启动出错', body: `${e}`, variant: 'danger' })
    }
  })()

  const monitorPromise = (async (): Promise<void> => {
    try {
      await startMonitor()
    } catch {
      // ignore
    }
  })()

  await createWindowPromise

  const uiTasks: Promise<void>[] = [initShortcut()]

  if (showFloating) {
    uiTasks.push(Promise.resolve(showFloatingWindow()))
  }
  if (!disableTray) {
    uiTasks.push(createTray())
  }

  await Promise.all(uiTasks)

  await Promise.all([coreStartPromise, monitorPromise])

  if (coreStarted) {
    mainWindow?.webContents.send('core-started')
  }

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    showMainWindow()
  })
})

async function handleDeepLink(url: string): Promise<void> {
  if (!url.startsWith('clash://') && !url.startsWith('mihomo://') && !url.startsWith('perzike://'))
    return

  const urlObj = new URL(url)
  switch (urlObj.host) {
    case 'install-config': {
      try {
        const profileUrl = urlObj.searchParams.get('url')
        const profileName = urlObj.searchParams.get('name')
        if (!profileUrl) {
          throw new Error('缺少参数 url')
        }

        const confirmed = await showProfileInstallConfirm(profileUrl, profileName)

        if (confirmed) {
          await addProfileItem({
            type: 'remote',
            name: profileName ?? undefined,
            url: profileUrl
          })
          mainWindow?.webContents.send('profileConfigUpdated')
          void showNotification({ title: '订阅导入成功', variant: 'success' })
        }
      } catch (e) {
        void showNotification({
          title: '订阅导入失败',
          body: `${url}\n${e}`,
          variant: 'danger'
        })
      }
      break
    }
    case 'install-override': {
      try {
        const urlParam = urlObj.searchParams.get('url')
        const profileName = urlObj.searchParams.get('name')
        if (!urlParam) {
          throw new Error('缺少参数 url')
        }

        const confirmed = await showOverrideInstallConfirm(urlParam, profileName)

        if (confirmed) {
          const url = new URL(urlParam)
          const name = url.pathname.split('/').pop()
          await addOverrideItem({
            type: 'remote',
            name: profileName ?? (name ? decodeURIComponent(name) : undefined),
            url: urlParam,
            ext: url.pathname.endsWith('.js') ? 'js' : 'yaml'
          })
          mainWindow?.webContents.send('overrideConfigUpdated')
          void showNotification({ title: '覆写导入成功', variant: 'success' })
        }
      } catch (e) {
        void showNotification({
          title: '覆写导入失败',
          body: `${url}\n${e}`,
          variant: 'danger'
        })
      }
      break
    }
  }
}

async function showProfileInstallConfirm(url: string, name?: string | null): Promise<boolean> {
  if (!mainWindow) {
    await createWindow()
  }
  let extractedName = name

  if (!extractedName) {
    try {
      const axios = (await import('axios')).default
      const response = await axios.head(url, {
        headers: {
          'User-Agent': await getUserAgent()
        },
        timeout: 5000
      })

      if (response.headers['content-disposition']) {
        extractedName = parseFilename(response.headers['content-disposition'])
      }
    } catch (error) {
      // ignore
    }
  }

  return new Promise((resolve) => {
    const delay = showWindow()
    setTimeout(() => {
      mainWindow?.webContents.send('show-profile-install-confirm', {
        url,
        name: extractedName || name
      })
      const handleConfirm = (_event: Electron.IpcMainEvent, confirmed: boolean): void => {
        ipcMain.off('profile-install-confirm-result', handleConfirm)
        resolve(confirmed)
      }
      ipcMain.once('profile-install-confirm-result', handleConfirm)
    }, delay)
  })
}

function parseFilename(str: string): string {
  if (str.match(/filename\*=.*''/)) {
    const filename = decodeURIComponent(str.split(/filename\*=.*''/)[1])
    return filename
  } else {
    const filename = str.split('filename=')[1]
    return filename?.replace(/"/g, '') || ''
  }
}

async function showOverrideInstallConfirm(url: string, name?: string | null): Promise<boolean> {
  if (!mainWindow) {
    await createWindow()
  }
  return new Promise((resolve) => {
    let finalName = name
    if (!finalName) {
      const urlObj = new URL(url)
      const pathName = urlObj.pathname.split('/').pop()
      finalName = pathName ? decodeURIComponent(pathName) : undefined
    }

    const delay = showWindow()
    setTimeout(() => {
      mainWindow?.webContents.send('show-override-install-confirm', {
        url,
        name: finalName
      })
      const handleConfirm = (_event: Electron.IpcMainEvent, confirmed: boolean): void => {
        ipcMain.off('override-install-confirm-result', handleConfirm)
        resolve(confirmed)
      }
      ipcMain.once('override-install-confirm-result', handleConfirm)
    }, delay)
  })
}

export async function createWindow(appConfig?: AppConfig): Promise<void> {
  if (isCreatingWindow) {
    if (createWindowPromise) {
      await createWindowPromise
    }
    return
  }
  isCreatingWindow = true
  createWindowPromise = new Promise<void>((resolve) => {
    createWindowPromiseResolve = resolve
  })
  try {
    const config = appConfig ?? (await getAppConfig())
    const { useWindowFrame = false } = config
    const nativeAcrylicEnabled =
      process.platform === 'win32' &&
      !useWindowFrame &&
      Number(osRelease().split('.').at(-1)) >= 22621
    const nativeVibrancyEnabled = process.platform === 'darwin' && !useWindowFrame
    const nativeBackdropEnabled = nativeAcrylicEnabled || nativeVibrancyEnabled
    const titleBarOverlayTheme = getResolvedTitleBarTheme(config.appTheme ?? 'system')

    const [mainWindowState] = await Promise.all([
      Promise.resolve(
        windowStateKeeper({
          defaultWidth: 900,
          defaultHeight: 700,
          file: 'window-state.json'
        })
      ),
      process.platform === 'darwin'
        ? createApplicationMenu()
        : Promise.resolve(Menu.setApplicationMenu(null))
    ])
    mainWindow = new BrowserWindow({
      minWidth: 900,
      minHeight: 700,
      width: mainWindowState.width,
      height: mainWindowState.height,
      x: mainWindowState.x,
      y: mainWindowState.y,
      show: false,
      frame: useWindowFrame,
      backgroundColor: nativeBackdropEnabled ? '#00000000' : undefined,
      backgroundMaterial: nativeAcrylicEnabled ? 'acrylic' : undefined,
      vibrancy: nativeVibrancyEnabled ? 'under-window' : undefined,
      visualEffectState: nativeVibrancyEnabled ? 'active' : undefined,
      title: process.platform === 'win32' ? 'Perzike' : '',
      fullscreenable: false,
      titleBarStyle: useWindowFrame ? 'default' : 'hidden',
      titleBarOverlay: useWindowFrame
        ? false
        : {
            height: 48,
            ...titleBarOverlayColors[titleBarOverlayTheme],
            ...(nativeAcrylicEnabled ? { color: '#00000000' } : {})
          },
      autoHideMenuBar: true,
      ...(process.platform === 'win32' ? { icon: getRuntimeIcon() } : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        additionalArguments: [
          ...(app.isPackaged && process.platform === 'darwin' ? ['--perzike-can-uninstall'] : []),
          '--perzike-acrylic',
          ...(nativeBackdropEnabled ? ['--perzike-native-backdrop'] : [])
        ],
        spellcheck: false,
        sandbox: false,
        ...(is.dev ? { webSecurity: false } : {})
      }
    })
    updateRuntimeIcon()
    mainWindowState.manage(mainWindow)
    mainWindow.on('ready-to-show', async () => {
      updateRuntimeIcon()
      if (nativeAcrylicEnabled) {
        mainWindow?.setBackgroundMaterial('acrylic')
      }
      const { silentStart = false } = await getAppConfig()
      if (!silentStart) {
        if (quitTimeout) {
          clearTimeout(quitTimeout)
        }
        windowShown = true
        mainWindow?.show()
        mainWindow?.focusOnWebView()
        mainWindow?.focus()
      } else {
        await scheduleLightweightMode()
      }
    })
    mainWindow.webContents.on('did-fail-load', () => {
      mainWindow?.webContents.reload()
    })
    mainWindow.webContents.on('page-title-updated', (event) => {
      if (process.platform !== 'win32') {
        event.preventDefault()
        mainWindow?.setTitle('')
      }
    })

    mainWindow.on('close', async (event) => {
      event.preventDefault()
      mainWindow?.hide()
      if (windowShown) {
        await scheduleLightweightMode()
      }
    })

    mainWindow.on('closed', () => {
      mainWindow = null
    })

    mainWindow.on('resized', () => {
      if (mainWindow) mainWindowState.saveState(mainWindow)
    })

    mainWindow.on('unmaximize', () => {
      if (mainWindow) mainWindowState.saveState(mainWindow)
    })

    mainWindow.on('move', () => {
      if (mainWindow) mainWindowState.saveState(mainWindow)
    })

    mainWindow.on('session-end', async () => {
      await triggerSysProxy(false, false, true)
      await stopCore()
    })

    mainWindow.webContents.setWindowOpenHandler((details) => {
      shell.openExternal(details.url)
      return { action: 'deny' }
    })
    // HMR for renderer base on electron-vite cli.
    // Load the remote URL for development or the local html file for production.
    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
    }
  } finally {
    isCreatingWindow = false
    if (createWindowPromiseResolve) {
      createWindowPromiseResolve()
      createWindowPromiseResolve = null
    }
    createWindowPromise = null
  }
}

export async function triggerMainWindow(): Promise<void> {
  if (mainWindow && mainWindow.isVisible()) {
    closeMainWindow()
  } else {
    await showMainWindow()
  }
}

export async function showMainWindow(): Promise<void> {
  if (quitTimeout) {
    clearTimeout(quitTimeout)
  }
  if (process.platform === 'darwin' && app.dock) {
    const { useDockIcon = true } = await getAppConfig()
    if (!useDockIcon) {
      app.dock.hide()
    }
  }
  if (mainWindow) {
    windowShown = true
    mainWindow.show()
    mainWindow.focusOnWebView()
    mainWindow.focus()
  } else {
    await createWindow()
    if (mainWindow !== null) {
      windowShown = true
      ;(mainWindow as BrowserWindow).show()
      ;(mainWindow as BrowserWindow).focusOnWebView()
      ;(mainWindow as BrowserWindow).focus()
    }
  }
}

export function closeMainWindow(): void {
  if (mainWindow) {
    mainWindow.close()
  }
}
