import { t } from '../../../shared/i18n'
import { Button, Select, SelectItem, Switch } from '@renderer/components/ui'
import BasePage from '@renderer/components/base/base-page'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import ServiceModal from '@renderer/components/mihomo/service-modal'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import PortSetting from '@renderer/components/mihomo/port-setting'
import { IoMdCloudDownload } from 'react-icons/io'
import PubSub from 'pubsub-js'
import {
  mihomoUpgrade,
  restartCore,
  initService,
  installService,
  startService,
  restartService,
  stopService,
  testServiceConnection,
  uninstallService
} from '@renderer/utils/ipc'
import React, { useState } from 'react'
import ControllerSetting from '@renderer/components/mihomo/controller-setting'
import EnvSetting from '@renderer/components/mihomo/env-setting'
import AdvancedSetting from '@renderer/components/mihomo/advanced-settings'
import LogSetting from '@renderer/components/mihomo/log-setting'
import { notify } from '@renderer/utils/notification'
import useSWR from 'swr'

const Mihomo: React.FC = () => {
  const { appConfig, patchAppConfig } = useAppConfig()
  const { core = 'mihomo', mihomoCpuPriority = 'PRIORITY_NORMAL' } = appConfig || {}
  const { controledMihomoConfig, patchControledMihomoConfig } = useControledMihomoConfig()
  const { ipv6 } = controledMihomoConfig || {}

  const [upgrading, setUpgrading] = useState(false)
  const [switchingCore, setSwitchingCore] = useState(false)
  const [showServiceModal, setShowServiceModal] = useState(false)
  const { data: serviceReady, mutate: refreshService } = useSWR(
    'core-service-ready',
    testServiceConnection,
    {
      refreshInterval: (ready) => (ready === false ? 5000 : 0)
    }
  )

  const onChangeNeedRestart = async (patch: Partial<MihomoConfig>): Promise<void> => {
    await patchControledMihomoConfig(patch)
    await restartCore()
  }

  const handleConfigChangeWithRestart = async (key: string, value: unknown): Promise<void> => {
    try {
      await patchAppConfig({ [key]: value })
      await restartCore()
      PubSub.publish('mihomo-core-changed')
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleCoreUpgrade = async (): Promise<void> => {
    try {
      setUpgrading(true)
      await mihomoUpgrade(core === 'mihomo' ? 'release' : 'alpha')
      setTimeout(() => PubSub.publish('mihomo-core-changed'), 2000)
    } catch (e) {
      if (typeof e === 'string' && e.includes('already using latest version')) {
        notify(t('已经是最新版本'), { variant: 'success' })
      } else {
        notify(e, { variant: 'danger' })
      }
    } finally {
      setUpgrading(false)
    }
  }

  const handleCoreChange = async (newCore: 'mihomo' | 'mihomo-alpha'): Promise<void> => {
    if (!newCore || newCore === core || switchingCore) return
    setSwitchingCore(true)
    try {
      await handleConfigChangeWithRestart('core', newCore)
    } finally {
      setSwitchingCore(false)
    }
  }

  return (
    <BasePage title={t('内核设置')}>
      {showServiceModal && (
        <ServiceModal
          onChange={(open) => {
            setShowServiceModal(open)
            if (!open) void refreshService()
          }}
          onInstall={async () => {
            await installService()
            await initService()
            await restartCore()
          }}
          onInit={async () => {
            await initService()
            await restartCore()
          }}
          onStart={async () => {
            await startService()
            await restartCore()
          }}
          onRestart={async () => {
            await restartService()
            await restartCore()
          }}
          onStop={stopService}
          onUninstall={uninstallService}
        />
      )}
      <SettingCard>
        <SettingItem
          title={t('内核版本')}
          actions={
            core === 'mihomo' || core === 'mihomo-alpha' ? (
              <Button
                size="sm"
                isIconOnly
                title={t('升级内核')}
                variant="light"
                isLoading={upgrading}
                isDisabled={switchingCore}
                onPress={handleCoreUpgrade}
              >
                <IoMdCloudDownload className="text-lg" />
              </Button>
            ) : null
          }
          divider
        >
          <Select
            classNames={{ trigger: 'data-[hovered=true]:bg-default-200' }}
            className="w-37.5"
            size="sm"
            selectedKeys={new Set([core])}
            isDisabled={switchingCore || upgrading}
            disallowEmptySelection={true}
            onSelectionChange={(v) => handleCoreChange(v.currentKey as 'mihomo' | 'mihomo-alpha')}
          >
            <SelectItem key="mihomo">{t('内置稳定版')}</SelectItem>
            <SelectItem key="mihomo-alpha">
              {switchingCore ? t('正在准备内核…') : t('预览版')}
            </SelectItem>
          </Select>
        </SettingItem>
        <SettingItem title={t('内核进程优先级')} divider>
          <Select
            classNames={{ trigger: 'data-[hovered=true]:bg-default-200' }}
            className="w-37.5"
            size="sm"
            selectedKeys={new Set([mihomoCpuPriority])}
            disallowEmptySelection={true}
            onSelectionChange={async (v) => {
              try {
                await patchAppConfig({
                  mihomoCpuPriority: v.currentKey as Priority
                })
                await restartCore()
                PubSub.publish('mihomo-core-changed')
              } catch (e) {
                notify(e, { variant: 'danger' })
              }
            }}
          >
            <SelectItem key="PRIORITY_HIGHEST">{t('实时')}</SelectItem>
            <SelectItem key="PRIORITY_HIGH">{t('高')}</SelectItem>
            <SelectItem key="PRIORITY_ABOVE_NORMAL">{t('高于正常')}</SelectItem>
            <SelectItem key="PRIORITY_NORMAL">{t('正常')}</SelectItem>
            <SelectItem key="PRIORITY_BELOW_NORMAL">{t('低于正常')}</SelectItem>
            <SelectItem key="PRIORITY_LOW">{t('低')}</SelectItem>
          </Select>
        </SettingItem>
        {serviceReady === false && (
          <SettingItem title={t('系统服务未就绪')} divider>
            <Button size="sm" color="primary" onPress={() => setShowServiceModal(true)}>
              {t('修复')}
            </Button>
          </SettingItem>
        )}
        <SettingItem title="IPv6">
          <Switch
            size="sm"
            isSelected={ipv6}
            onValueChange={(v) => onChangeNeedRestart({ ipv6: v })}
          />
        </SettingItem>
      </SettingCard>
      <LogSetting />
      <PortSetting />
      <ControllerSetting />
      <EnvSetting />
      <AdvancedSetting />
    </BasePage>
  )
}

export default Mihomo
