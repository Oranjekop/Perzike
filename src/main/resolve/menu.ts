import { t } from '../../shared/i18n'
import { app, Menu, shell, dialog } from 'electron'
import { mainWindow } from '..'
import { getAppConfig } from '../config'
import { quitWithoutCore } from '../core/manager'
import { dataDir, logDir, mihomoCoreDir, mihomoWorkDir } from '../utils/dirs'

export async function createApplicationMenu(): Promise<void> {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null)
    return
  }

  const { quitWithoutCoreShortcut = '', restartAppShortcut = '' } = await getAppConfig()

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.getName(),
      submenu: [
        {
          label: t('关于 ') + app.getName(),
          role: 'about'
        },
        { type: 'separator' },
        {
          label: t('隐藏 {0}', app.getName()),
          accelerator: 'Command+H',
          role: 'hide'
        },
        {
          label: t('隐藏其他'),
          accelerator: 'Command+Alt+H',
          role: 'hideOthers'
        },
        {
          label: t('显示全部'),
          role: 'unhide'
        },
        { type: 'separator' },
        {
          label: t('保留内核退出'),
          accelerator: quitWithoutCoreShortcut,
          click: () => {
            quitWithoutCore()
          }
        },
        {
          label: t('重启应用'),
          accelerator: restartAppShortcut,
          click: () => {
            app.relaunch()
            app.quit()
          }
        },
        {
          label: t('退出应用'),
          accelerator: 'Command+Q',
          click: () => {
            app.quit()
          }
        }
      ]
    },
    {
      label: t('编辑'),
      submenu: [
        {
          label: t('撤销'),
          accelerator: 'CmdOrCtrl+Z',
          role: 'undo'
        },
        {
          label: t('重做'),
          accelerator: 'Shift+CmdOrCtrl+Z',
          role: 'redo'
        },
        { type: 'separator' },
        {
          label: t('剪切'),
          accelerator: 'CmdOrCtrl+X',
          role: 'cut'
        },
        {
          label: t('复制'),
          accelerator: 'CmdOrCtrl+C',
          role: 'copy'
        },
        {
          label: t('粘贴'),
          accelerator: 'CmdOrCtrl+V',
          role: 'paste'
        },
        {
          label: t('删除'),
          accelerator: 'CmdOrCtrl+Backspace',
          role: 'delete'
        },
        {
          label: t('全选'),
          accelerator: 'CmdOrCtrl+A',
          role: 'selectAll'
        }
      ]
    },
    {
      label: t('工具'),
      submenu: [
        {
          label: t('打开目录'),
          submenu: [
            {
              label: t('应用目录'),
              click: () => shell.openPath(dataDir())
            },
            {
              label: t('工作目录'),
              click: () => shell.openPath(mihomoWorkDir())
            },
            {
              label: t('内核目录'),
              click: () => shell.openPath(mihomoCoreDir())
            },
            {
              label: t('日志目录'),
              click: () => shell.openPath(logDir())
            }
          ]
        },
        { type: 'separator' },
        {
          label: t('重新加载'),
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow) {
              mainWindow.reload()
            }
          }
        },
        {
          label: t('开发者工具'),
          click: () => {
            if (mainWindow) {
              mainWindow.webContents.toggleDevTools()
            }
          }
        }
      ]
    },
    {
      label: t('窗口'),
      submenu: [
        {
          label: t('最小化'),
          accelerator: 'CmdOrCtrl+M',
          role: 'minimize'
        },
        {
          label: t('关闭'),
          accelerator: 'CmdOrCtrl+W',
          role: 'close'
        },
        { type: 'separator' },
        {
          label: t('前置所有窗口'),
          role: 'front'
        }
      ]
    },
    {
      label: t('帮助'),
      submenu: [
        {
          label: t('了解更多'),
          click: () => {
            shell.openExternal('https://github.com/Oranjekop/Perzike')
          }
        },
        {
          label: t('报告问题'),
          click: () => {
            shell.openExternal('https://github.com/Oranjekop/Perzike/issues')
          }
        },
        { type: 'separator' },
        {
          label: t('关于'),
          click: () => {
            dialog.showMessageBox(mainWindow!, {
              type: 'info',
              title: t('关于 Perzike'),
              message: 'Perzike',
              detail: t('版本：{0}\n一个基于 Electron 的代理工具', app.getVersion()),
              buttons: [t('确定')]
            })
          }
        }
      ]
    }
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

export async function updateApplicationMenu(): Promise<void> {
  if (process.platform === 'darwin') {
    await createApplicationMenu()
  }
}
