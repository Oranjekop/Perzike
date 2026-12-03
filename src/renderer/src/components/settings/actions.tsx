import { t } from '../../../../shared/i18n'
import { Button, Input, Tooltip } from '@renderer/components/ui'
import SettingCard from '../base/base-setting-card'
import SettingItem from '../base/base-setting-item'
import {
  checkUpdate,
  createHeapSnapshot,
  quitApp,
  quitWithoutCore,
  resetAppConfig,
  cancelUpdate,
  hasUpdateToken,
  saveUpdateToken
} from '@renderer/utils/ipc'
import { useState, useEffect } from 'react'
import UpdaterModal from '../updater/updater-modal'
import { version } from '@renderer/utils/init'
import { IoIosHelpCircle } from 'react-icons/io'
import { startTour } from '@renderer/utils/driver'
import { useNavigate } from 'react-router-dom'
import ConfirmModal from '../base/base-confirm'
import { notify } from '@renderer/utils/notification'
import useSWR from 'swr'

const Actions: React.FC = () => {
  const navigate = useNavigate()
  const [newVersion, setNewVersion] = useState('')
  const [changelog, setChangelog] = useState('')
  const [openUpdate, setOpenUpdate] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [updateToken, setUpdateToken] = useState('')
  const [savingToken, setSavingToken] = useState(false)
  const { data: tokenConfigured, mutate: refreshToken } = useSWR(
    'update-token-configured',
    hasUpdateToken
  )

  const changeUpdateToken = async (token: string): Promise<void> => {
    setSavingToken(true)
    try {
      await saveUpdateToken(token)
      setUpdateToken('')
      await refreshToken()
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      setSavingToken(false)
    }
  }
  const [updateStatus, setUpdateStatus] = useState<{
    downloading: boolean
    progress: number
    error?: string
  }>({
    downloading: false,
    progress: 0
  })

  useEffect(() => {
    const handleUpdateStatus = (
      _: Electron.IpcRendererEvent,
      status: typeof updateStatus
    ): void => {
      setUpdateStatus(status)
    }

    window.electron.ipcRenderer.on('update-status', handleUpdateStatus)

    return (): void => {
      window.electron.ipcRenderer.removeAllListeners('update-status')
    }
  }, [])

  const handleCancelUpdate = async (): Promise<void> => {
    try {
      await cancelUpdate()
      setUpdateStatus({ downloading: false, progress: 0 })
    } catch (e) {
      // ignore
    }
  }

  return (
    <>
      {openUpdate && (
        <UpdaterModal
          onClose={() => setOpenUpdate(false)}
          version={newVersion}
          changelog={changelog}
          updateStatus={updateStatus}
          onCancel={handleCancelUpdate}
        />
      )}
      {confirmOpen && (
        <ConfirmModal
          onChange={setConfirmOpen}
          title={t('确认删除配置？')}
          description={
            <>
              {t('⚠️ 删除配置，')}
              <span className="text-red-500">{t('操作不可撤销')}</span>
            </>
          }
          confirmText={t('确认删除')}
          cancelText={t('取消')}
          onConfirm={resetAppConfig}
        />
      )}
      <SettingCard>
        <SettingItem title={t('打开引导页面')} divider>
          <Button size="sm" color="primary" onPress={() => startTour(navigate)}>
            {t('打开引导页面')}
          </Button>
        </SettingItem>
        <SettingItem
          title={t('GitHub 更新令牌')}
          actions={
            <Tooltip
              content={t(
                '可选。用于验证 GitHub 更新请求，减少限流。创建经典令牌时无需勾选权限，生成后粘贴到此处并保存。'
              )}
            >
              <Button isIconOnly size="sm" variant="light" aria-label={t('GitHub 更新令牌帮助')}>
                <IoIosHelpCircle className="text-lg" />
              </Button>
            </Tooltip>
          }
          divider
        >
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <Input
              aria-label={t('GitHub 更新令牌')}
              size="sm"
              type="password"
              autoComplete="off"
              placeholder={tokenConfigured ? t('已配置') : t('可选')}
              value={updateToken}
              onValueChange={setUpdateToken}
              className="w-36 max-w-full"
            />
            <Button
              size="sm"
              onPress={() =>
                window.open(
                  'https://github.com/settings/tokens/new?description=Perzike%20Updates',
                  '_blank',
                  'noopener,noreferrer'
                )
              }
            >
              {t('生成')}
            </Button>
            {tokenConfigured && (
              <Button size="sm" isDisabled={savingToken} onPress={() => changeUpdateToken('')}>
                {t('清除')}
              </Button>
            )}
            <Button
              size="sm"
              color="primary"
              isDisabled={!updateToken.trim() || savingToken}
              onPress={() => changeUpdateToken(updateToken)}
            >
              {t('保存')}
            </Button>
          </div>
        </SettingItem>
        <SettingItem title={t('检查更新')} divider>
          <Button
            size="sm"
            color="primary"
            isLoading={checkingUpdate}
            onPress={async () => {
              try {
                setCheckingUpdate(true)
                const version = await checkUpdate()
                if (version) {
                  setNewVersion(version.version)
                  setChangelog(version.changelog)
                  setOpenUpdate(true)
                } else {
                  notify(t('当前已是最新版本'), { body: t('无需更新'), variant: 'success' })
                }
              } catch (e) {
                notify(e, { variant: 'danger' })
              } finally {
                setCheckingUpdate(false)
              }
            }}
          >
            {t('检查更新')}
          </Button>
        </SettingItem>
        <SettingItem
          title={t('重置软件')}
          actions={
            <Tooltip content={t('删除所有配置，将软件恢复初始状态')}>
              <Button isIconOnly size="sm" variant="light">
                <IoIosHelpCircle className="text-lg" />
              </Button>
            </Tooltip>
          }
          divider
        >
          <Button size="sm" color="primary" onPress={() => setConfirmOpen(true)}>
            {t('重置软件')}
          </Button>
        </SettingItem>
        <SettingItem
          title={t('清除缓存')}
          actions={
            <Tooltip content={t('清除软件渲染进程缓存')}>
              <Button isIconOnly size="sm" variant="light">
                <IoIosHelpCircle className="text-lg" />
              </Button>
            </Tooltip>
          }
          divider
        >
          <Button size="sm" color="primary" onPress={() => localStorage.clear()}>
            {t('清除缓存')}
          </Button>
        </SettingItem>
        <SettingItem
          title={t('创建堆快照')}
          actions={
            <Tooltip content={t('创建主进程堆快照，用于排查内存问题')}>
              <Button isIconOnly size="sm" variant="light">
                <IoIosHelpCircle className="text-lg" />
              </Button>
            </Tooltip>
          }
          divider
        >
          <Button size="sm" color="primary" onPress={createHeapSnapshot}>
            {t('创建堆快照')}
          </Button>
        </SettingItem>
        <SettingItem
          title={t('保留内核退出')}
          actions={
            <Tooltip content={t('完全退出软件，只保留内核进程')}>
              <Button isIconOnly size="sm" variant="light">
                <IoIosHelpCircle className="text-lg" />
              </Button>
            </Tooltip>
          }
          divider
        >
          <Button size="sm" color="primary" onPress={quitWithoutCore}>
            {t('退出')}
          </Button>
        </SettingItem>
        <SettingItem title={t('退出应用')} divider>
          <Button size="sm" color="primary" onPress={quitApp}>
            {t('退出应用')}
          </Button>
        </SettingItem>
        {window.api.canUninstall && (
          <SettingItem title={t('卸载 Perzike')} divider>
            <Button
              size="sm"
              color="danger"
              onPress={async () => {
                try {
                  await window.electron.ipcRenderer.invoke('uninstallMacApp')
                } catch (error) {
                  notify(error, { variant: 'danger' })
                }
              }}
            >
              {t('卸载…')}
            </Button>
          </SettingItem>
        )}
        <SettingItem title={t('应用版本')}>
          <div>v{version}</div>
        </SettingItem>
      </SettingCard>
    </>
  )
}

export default Actions
