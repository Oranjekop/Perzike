import { t } from '../../../../shared/i18n'
import React, { useState } from 'react'
import SettingCard from '../base/base-setting-card'
import SettingItem from '../base/base-setting-item'
import { Button } from '@renderer/components/ui'
import { listLocalBackups, localBackup } from '@renderer/utils/ipc'
import LocalRestoreModal from './local-restore-modal'
import { notify } from '@renderer/utils/notification'

const LocalBackupConfig: React.FC = () => {
  const [backuping, setBackuping] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [backupDir, setBackupDir] = useState('')
  const [filenames, setFilenames] = useState<string[]>([])
  const [restoreOpen, setRestoreOpen] = useState(false)

  const handleBackup = async (): Promise<void> => {
    setBackuping(true)
    try {
      const savedPath = await localBackup()
      notify(t('备份成功'), { body: t('本地备份已保存到：{0}', savedPath), variant: 'success' })
    } catch (e) {
      if (e !== '用户取消操作') {
        notify(t('备份失败'), { body: `${e}`, variant: 'danger' })
      }
    } finally {
      setBackuping(false)
    }
  }

  const handleRestore = async (): Promise<void> => {
    try {
      setRestoring(true)
      const { backupDir, files } = await listLocalBackups()
      setBackupDir(backupDir)
      setFilenames(files)
      if (files.length === 0) {
        notify(t('没有备份'), { body: t('所选目录中没有可恢复的备份文件'), variant: 'warning' })
      } else {
        setRestoreOpen(true)
      }
    } catch (e) {
      if (e !== '用户取消操作') {
        notify(t('读取失败'), { body: `${e}`, variant: 'danger' })
      }
    } finally {
      setRestoring(false)
    }
  }

  return (
    <>
      {restoreOpen && (
        <LocalRestoreModal
          backupDir={backupDir}
          filenames={filenames}
          onClose={() => setRestoreOpen(false)}
        />
      )}
      <SettingCard title={t('本地备份')}>
        <SettingItem title={t('导出 / 恢复配置')}>
          <div className="text-sm text-default-500 w-[60%] text-right">
            {t('可将当前配置导出为 zip，也可从本地备份恢复')}
          </div>
        </SettingItem>
        <div className="flex justify-between">
          <Button
            isLoading={backuping}
            fullWidth
            size="sm"
            color="primary"
            variant="flat"
            className="mr-1"
            onPress={handleBackup}
          >
            {t('备份')}
          </Button>
          <Button
            isLoading={restoring}
            fullWidth
            size="sm"
            color="primary"
            variant="flat"
            className="ml-1"
            onPress={handleRestore}
          >
            {t('恢复')}
          </Button>
        </div>
      </SettingCard>
    </>
  )
}

export default LocalBackupConfig
