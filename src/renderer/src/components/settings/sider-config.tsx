import { t } from '../../../../shared/i18n'
import React from 'react'
import SettingCard from '../base/base-setting-card'
import SettingItem from '../base/base-setting-item'
import { RadioGroup, Radio } from '@renderer/components/ui'
import { useAppConfig } from '@renderer/hooks/use-app-config'
const titleMap = {
  sysproxyCardStatus: t('系统代理'),
  tunCardStatus: t('虚拟网卡'),
  profileCardStatus: t('订阅管理'),
  proxyCardStatus: t('代理组'),
  ruleCardStatus: t('规则'),
  resourceCardStatus: t('外部资源'),
  overrideCardStatus: t('覆写'),
  connectionCardStatus: t('连接'),
  trafficCardStatus: t('流量统计'),
  mcpCardStatus: 'MCP',
  mihomoCoreCardStatus: t('内核'),
  dnsCardStatus: 'DNS',
  sniffCardStatus: t('域名嗅探'),
  logCardStatus: t('日志'),
  substoreCardStatus: 'Sub-Store'
}
const SiderConfig: React.FC = () => {
  const { appConfig, patchAppConfig } = useAppConfig()
  const {
    sysproxyCardStatus = 'col-span-1',
    tunCardStatus = 'col-span-1',
    profileCardStatus = 'col-span-2',
    proxyCardStatus = 'col-span-2',
    ruleCardStatus = 'col-span-1',
    resourceCardStatus = 'col-span-1',
    overrideCardStatus = 'col-span-1',
    connectionCardStatus = 'col-span-2',
    trafficCardStatus = 'col-span-1',
    mcpCardStatus = 'col-span-1',
    mihomoCoreCardStatus = 'col-span-2',
    dnsCardStatus = 'col-span-1',
    sniffCardStatus = 'col-span-1',
    logCardStatus = 'col-span-1',
    substoreCardStatus = 'col-span-1'
  } = appConfig || {}

  const cardStatus = {
    sysproxyCardStatus,
    tunCardStatus,
    profileCardStatus,
    proxyCardStatus,
    ruleCardStatus,
    resourceCardStatus,
    overrideCardStatus,
    connectionCardStatus,
    trafficCardStatus,
    mcpCardStatus,
    mihomoCoreCardStatus,
    dnsCardStatus,
    sniffCardStatus,
    logCardStatus,
    substoreCardStatus
  }

  return (
    <SettingCard title={t('侧边栏设置')}>
      {Object.keys(cardStatus).map((key, index, array) => {
        return (
          <SettingItem title={titleMap[key]} key={key} divider={index !== array.length - 1}>
            <RadioGroup
              orientation="horizontal"
              value={cardStatus[key]}
              onValueChange={(v) => {
                patchAppConfig({ [key]: v as CardStatus })
              }}
            >
              <Radio value="col-span-2">{t('大')}</Radio>
              <Radio value="col-span-1">{t('小')}</Radio>
              <Radio value="single-row">{t('单行')}</Radio>
              <Radio value="hidden">{t('隐藏')}</Radio>
            </RadioGroup>
          </SettingItem>
        )
      })}
    </SettingCard>
  )
}

export default SiderConfig
