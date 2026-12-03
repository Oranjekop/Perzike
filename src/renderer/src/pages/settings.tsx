import { t } from '../../../shared/i18n'
import { Button } from '@renderer/components/ui'
import BasePage from '@renderer/components/base/base-page'
// import { CgWebsite } from 'react-icons/cg'
import { IoLogoGithub } from 'react-icons/io5'
import WebdavConfig from '@renderer/components/settings/webdav-config'
import LocalBackupConfig from '@renderer/components/settings/local-backup-config'
import GeneralConfig from '@renderer/components/settings/general-config'
import AdvancedSettings from '@renderer/components/settings/advanced-settings'
import Actions from '@renderer/components/settings/actions'
import ShortcutConfig from '@renderer/components/settings/shortcut-config'
import SiderConfig from '@renderer/components/settings/sider-config'
import SubStoreConfig from '@renderer/components/settings/substore-config'
import AppearanceConfig from '@renderer/components/settings/appearance-confis'
import McpConfig from '@renderer/components/settings/mcp-config'

const Settings: React.FC = () => {
  return (
    <BasePage
      title={t('应用设置')}
      header={
        <>
          {/* <Button
            isIconOnly
            size="sm"
            variant="light"
            title={t('官方文档')}
            className="app-nodrag"
            onPress={() => {
              window.open('https://')
            }}
          >
            <CgWebsite className="text-lg" />
          </Button> */}
          <Button
            isIconOnly
            size="sm"
            variant="light"
            className="app-nodrag"
            title={t('GitHub 仓库')}
            onPress={() => {
              window.open('https://github.com/Oranjekop/Perzike')
            }}
          >
            <IoLogoGithub className="text-lg" />
          </Button>
        </>
      }
    >
      <GeneralConfig />
      <AppearanceConfig />
      <SubStoreConfig />
      <McpConfig />
      <SiderConfig />
      <LocalBackupConfig />
      <WebdavConfig />
      <AdvancedSettings />
      <ShortcutConfig />
      <Actions />
    </BasePage>
  )
}

export default Settings
