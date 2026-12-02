import { exePath, homeDir } from '../utils/dirs'
import { app } from 'electron'
import { execWithElevation } from '../utils/elevation'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { promisify } from 'util'
import path from 'path'

const appName = 'perzike'

const execFilePromise = promisify(execFile)
const windowsLoginItem = { path: process.execPath, args: [] }

async function hasLegacyAutoRun(): Promise<boolean> {
  try {
    const { stdout } = await execFilePromise('schtasks.exe', ['/query', '/tn', appName, '/xml'], {
      windowsHide: true
    })
    return /<Command>[^<]*[\\/]perzike-run\.exe(?:&quot;|")?\s*<\/Command>/i.test(
      stdout.replace(/\0/g, '')
    )
  } catch {
    return false
  }
}

function setWindowsAutoRun(openAtLogin: boolean): void {
  app.setLoginItemSettings({
    ...windowsLoginItem,
    name: 'Perzike',
    openAtLogin,
    enabled: openAtLogin
  })
  if (app.getLoginItemSettings(windowsLoginItem).openAtLogin !== openAtLogin) {
    throw new Error('无法更新当前用户的登录启动设置')
  }
}

export async function migrateWindowsAutoRun(): Promise<void> {
  if (process.platform !== 'win32' || !(await hasLegacyAutoRun())) return
  try {
    setWindowsAutoRun(true)
    await execFilePromise('schtasks.exe', ['/delete', '/tn', appName, '/f'], { windowsHide: true })
  } catch (error) {
    // A protected legacy task can be removed explicitly from Settings.
    console.warn('Windows login startup migration:', error)
  }
}

export async function checkAutoRun(): Promise<boolean> {
  if (process.platform === 'win32') {
    return app.getLoginItemSettings(windowsLoginItem).openAtLogin || (await hasLegacyAutoRun())
  }

  if (process.platform === 'darwin') {
    const execFilePromise = promisify(execFile)
    const { stdout } = await execFilePromise('osascript', [
      '-e',
      `tell application "System Events" to get the name of every login item`
    ])
    return stdout.includes(exePath().split('.app')[0].replace('/Applications/', ''))
  }

  if (process.platform === 'linux') {
    return existsSync(path.join(homeDir, '.config', 'autostart', `${appName}.desktop`))
  }
  return false
}

export async function enableAutoRun(): Promise<void> {
  if (process.platform === 'win32') {
    setWindowsAutoRun(true)
  }
  if (process.platform === 'darwin') {
    const execFilePromise = promisify(execFile)
    await execFilePromise('osascript', [
      '-e',
      `tell application "System Events" to make login item at end with properties {path:"${exePath().split('.app')[0]}.app", hidden:false}`
    ])
  }
  if (process.platform === 'linux') {
    let desktop = `
[Desktop Entry]
Name=perzike
Exec=${exePath()} %U
Terminal=false
Type=Application
Icon=perzike
StartupWMClass=perzike
Comment=Perzike
Categories=Utility;
`

    if (existsSync(`/usr/share/applications/${appName}.desktop`)) {
      desktop = await readFile(`/usr/share/applications/${appName}.desktop`, 'utf8')
    }
    const autostartDir = path.join(homeDir, '.config', 'autostart')
    if (!existsSync(autostartDir)) {
      await mkdir(autostartDir, { recursive: true })
    }
    const desktopFilePath = path.join(autostartDir, `${appName}.desktop`)
    await writeFile(desktopFilePath, desktop)
  }
}

export async function disableAutoRun(): Promise<void> {
  if (process.platform === 'win32') {
    if (await hasLegacyAutoRun()) {
      await execWithElevation('schtasks.exe', ['/delete', '/tn', appName, '/f'])
    }
    setWindowsAutoRun(false)
  }
  if (process.platform === 'darwin') {
    const execFilePromise = promisify(execFile)
    await execFilePromise('osascript', [
      '-e',
      `tell application "System Events" to delete login item "${exePath().split('.app')[0].replace('/Applications/', '')}"`
    ])
  }
  if (process.platform === 'linux') {
    const desktopFilePath = path.join(homeDir, '.config', 'autostart', `${appName}.desktop`)
    await rm(desktopFilePath, { force: true })
  }
}
