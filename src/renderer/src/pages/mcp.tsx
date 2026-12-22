import { t } from '../../../shared/i18n'
import { useState } from 'react'
import useSWR from 'swr'
import { Button, Input, Switch, Select, SelectItem } from '@renderer/components/ui'
import {
  copyMcpConfig,
  getMcpSettings,
  saveMcpSettings,
  testMcpConnection,
  type McpCopyFormat
} from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'
import BasePage from '@renderer/components/base/base-page'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'

const permissionKeys = [
  'allowDiagnostics',
  'allowPerformance',
  'allowAutomation',
  'allowHistory',
  'allowCapture',
  'allowDeviceEdit',
  'allowSecurity',
  'allowNetworkTest',
  'allowDelayTest',
  'allowBandwidth',
  'allowProfileSwitch',
  'allowProxySwitch',
  'allowConfigRead',
  'allowRuntime',
  'allowMaintenance',
  'allowUpdates',
  'allowPolicies',
  'allowCore',
  'allowOverrides',
  'allowConfigEdit',
  'allowRollback'
] as const

type ToolSelection = Pick<McpSettings, 'toolGroups' | 'disabledTools' | 'favoriteTools'>

function toolSelection(value: ToolSelection): ToolSelection {
  return {
    toolGroups: value.toolGroups,
    disabledTools: value.disabledTools ?? [],
    favoriteTools: value.favoriteTools ?? []
  }
}

function permissionsFrom(values: Partial<McpPermissions>, fallback = false): McpPermissions {
  const permissions = {} as McpPermissions
  for (const key of permissionKeys) permissions[key] = values[key] ?? fallback
  return permissions
}

const diagnostics = permissionsFrom({ allowDiagnostics: true, allowConfigRead: true })
const network = {
  ...diagnostics,
  allowNetworkTest: true,
  allowDelayTest: true,
  allowBandwidth: true
}
const presets = [
  { id: 'basic', name: '基础只读', permissions: permissionsFrom({}) },
  { id: 'diagnostics', name: '只读诊断', permissions: diagnostics },
  { id: 'network', name: '网络测试', permissions: network },
  {
    id: 'proxy',
    name: '代理管理',
    permissions: {
      ...network,
      allowProxySwitch: true,
      allowPolicies: true,
      allowRuntime: true,
      allowMaintenance: true
    }
  },
  { id: 'all', name: '完整管理', permissions: permissionsFrom({}, true) }
]

function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function McpConfigForm({
  initial,
  onSaved
}: {
  initial: McpSettings
  onSaved: (settings: McpSettings) => void
}): React.JSX.Element {
  const [settings, setSettings] = useState(initial)
  const [enabled, setEnabled] = useState(initial.enabled)
  const [port, setPort] = useState(String(initial.port))
  const [retention, setRetention] = useState(String(initial.trafficRetentionDays ?? 62))
  const days = Number(retention)
  const validDays = Number.isInteger(days) && days >= 1 && days <= 90
  const [performanceDays, setPerformanceDays] = useState(
    String(initial.performanceRetentionDays ?? 7)
  )
  const performanceRetentionDays = Number(performanceDays)
  const validPerformanceDays =
    Number.isInteger(performanceRetentionDays) &&
    performanceRetentionDays >= 1 &&
    performanceRetentionDays <= 30
  const [format, setFormat] = useState<McpCopyFormat>('guide')
  const [testing, setTesting] = useState(false)
  const [permissions, setPermissions] = useState(() => permissionsFrom(initial))
  const [key, setKey] = useState('')
  const [remote, setRemote] = useState<McpRemote>(
    initial.remote ?? { enabled: false, address: '', certificate: '', privateKey: '' }
  )
  const [saving, setSaving] = useState(false)
  const preset = presets.find((item) =>
    permissionKeys.every((key) => item.permissions[key] === permissions[key])
  )
  const copyDisabled =
    saving ||
    !enabled ||
    Number(port) !== settings.port ||
    permissionKeys.some((name) => !!permissions[name] !== !!settings[name])

  async function test(): Promise<void> {
    setTesting(true)
    try {
      const { count, elapsedMs } = await testMcpConnection(key || undefined)
      notify(t('连接成功，{0} 个工具，耗时 {1} ms', count, elapsedMs), { variant: 'success' })
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      setTesting(false)
    }
  }

  async function copy(output: McpCopyFormat): Promise<void> {
    try {
      await copyMcpConfig(output === 'skill' ? undefined : key || undefined, output)
      notify(t(output === 'skill' ? 'Skill 已复制' : '接入配置已复制'), { variant: 'success' })
    } catch (error) {
      notify(error, { variant: 'danger' })
    }
  }

  async function save(): Promise<void> {
    setSaving(true)
    try {
      const saved = await saveMcpSettings({
        enabled,
        port: Number(port),
        trafficRetentionDays: days,
        performanceRetentionDays,
        ...toolSelection(settings),
        ...permissions,
        remote,
        key: key || undefined
      })
      setSettings(saved)
      setPerformanceDays(String(saved.performanceRetentionDays ?? 7))
      setPermissions(permissionsFrom(saved))
      setRemote(saved.remote)
      onSaved(saved)
      setKey('')
      notify(t('MCP 设置已保存'), { variant: 'success' })
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      setSaving(false)
    }
  }

  const showOfflineCopy = !settings.running || !enabled
  const copySkill = (
    <Button size="sm" color="primary" variant="flat" onPress={() => copy('skill')}>
      {t('复制 Skill')}
    </Button>
  )

  return (
    <BasePage
      title={t('MCP 接入')}
      header={
        <Button
          size="sm"
          className="app-nodrag"
          color="primary"
          isDisabled={!validDays || !validPerformanceDays}
          isLoading={saving}
          onPress={save}
        >
          {t('保存')}
        </Button>
      }
    >
      <SettingCard>
        <SettingItem title={t('允许本机 MCP 接入')} divider>
          <Switch
            aria-label={t('允许本机 MCP 接入')}
            size="sm"
            isSelected={enabled}
            onValueChange={setEnabled}
            isDisabled={saving}
          />
        </SettingItem>

        {settings.enabled && !settings.running && (
          <p role="alert" className="text-danger text-sm">
            {t('MCP 启动失败')}
          </p>
        )}
        {settings.enabled && settings.remote?.enabled && !settings.remoteRunning && (
          <p role="alert" className="text-danger text-sm">
            {t('局域网接入启动失败，请检查地址和证书')}
          </p>
        )}

        <SettingItem title={t('接入密钥')} divider>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <Input
              size="sm"
              className="w-44 max-w-full"
              aria-label={t('MCP 接入密钥')}
              type="password"
              autoComplete="off"
              maxLength={128}
              placeholder={settings.hasKey ? t('已设置，留空保留') : t('输入或生成密钥')}
              value={key}
              onValueChange={setKey}
              isDisabled={saving}
            />
            <Button
              size="sm"
              color="primary"
              variant="flat"
              isDisabled={saving}
              onPress={() => setKey(newKey())}
            >
              {t('生成')}
            </Button>
          </div>
        </SettingItem>
        <SettingItem title={t('权限预设')}>
          <Select
            size="sm"
            aria-label={t('权限预设')}
            className="w-48"
            selectedKeys={[preset?.id ?? 'custom']}
            isDisabled={saving}
            disallowEmptySelection
            onSelectionChange={(keys) => {
              const item = presets.find((item) => item.id === keys.currentKey)
              if (item) setPermissions(item.permissions)
            }}
          >
            {presets.map((item) => (
              <SelectItem key={item.id}>{t(item.name)}</SelectItem>
            ))}
            <SelectItem key="custom" isDisabled>
              {t('自定义权限')}
            </SelectItem>
          </Select>
        </SettingItem>
      </SettingCard>
      {settings.running && enabled && (
        <SettingCard>
          <SettingItem title={t('复制格式')} divider>
            <Select
              size="sm"
              className="w-48"
              aria-label={t('复制格式')}
              selectedKeys={[format]}
              disallowEmptySelection
              onSelectionChange={({ currentKey }) => setFormat(currentKey as McpCopyFormat)}
            >
              <SelectItem key="guide">{t('接入指南')}</SelectItem>
              <SelectItem key="codex">Codex</SelectItem>
              <SelectItem key="claude">Claude</SelectItem>
              <SelectItem key="cursor">Cursor</SelectItem>
              <SelectItem key="json">JSON</SelectItem>
              <SelectItem key="skill">Skill</SelectItem>
            </Select>
          </SettingItem>
          <SettingItem title={t('接入地址')}>
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
              <span className="min-w-0 break-all text-right text-sm">
                {`http://127.0.0.1:${settings.port}/mcp`}
              </span>
              <div className="flex flex-wrap justify-end gap-2">
                {format === 'skill' && copySkill}
                {settings.hasKey && format !== 'skill' && (
                  <Button
                    size="sm"
                    color="primary"
                    variant="flat"
                    isDisabled={copyDisabled}
                    onPress={() => copy(format)}
                  >
                    {t('复制接入配置')}
                  </Button>
                )}
                {settings.hasKey && (
                  <Button
                    size="sm"
                    variant="flat"
                    isLoading={testing}
                    isDisabled={copyDisabled || testing}
                    onPress={test}
                  >
                    {t('测试连接')}
                  </Button>
                )}
              </div>
            </div>
          </SettingItem>
        </SettingCard>
      )}
      <SettingCard title={t('高级设置')}>
        <SettingItem title={t('端口')} divider>
          <Input
            size="sm"
            className="w-28"
            aria-label={t('MCP 端口')}
            type="number"
            min={1024}
            max={65535}
            value={port}
            onValueChange={setPort}
            isDisabled={saving}
          />
        </SettingItem>
        <SettingItem title={t('流量保留天数（1–90）')} divider>
          <Input
            size="sm"
            className="w-28"
            aria-label={t('流量保留天数（1–90）')}
            type="number"
            min={1}
            max={90}
            value={retention}
            onValueChange={setRetention}
            aria-invalid={!validDays}
            classNames={{ input: validDays ? '' : 'text-danger' }}
            isDisabled={saving}
          />
        </SettingItem>
        <SettingItem title={t('性能保留天数（1–30）')} divider>
          <Input
            size="sm"
            className="w-28"
            aria-label={t('性能保留天数（1–30）')}
            type="number"
            min={1}
            max={30}
            value={performanceDays}
            onValueChange={setPerformanceDays}
            aria-invalid={!validPerformanceDays}
            classNames={{ input: validPerformanceDays ? '' : 'text-danger' }}
            isDisabled={saving}
          />
        </SettingItem>
        <SettingItem title={t('局域网 HTTPS 接入')} divider={remote.enabled || showOfflineCopy}>
          <Switch
            size="sm"
            aria-label={t('局域网 HTTPS 接入')}
            isDisabled={saving}
            isSelected={remote.enabled}
            onValueChange={(enabled) => setRemote({ ...remote, enabled })}
          />
        </SettingItem>
        {remote.enabled && (
          <>
            {(
              [
                ['address', '局域网 IPv4 地址'],
                ['certificate', 'PEM 证书路径'],
                ['privateKey', 'PEM 私钥路径']
              ] as const
            ).map(([field, label]) => (
              <SettingItem
                key={field}
                title={t(label)}
                divider={field !== 'privateKey' || showOfflineCopy}
              >
                <Input
                  size="sm"
                  className="w-60 max-w-[56%]"
                  aria-label={t(label)}
                  value={remote[field]}
                  isDisabled={saving}
                  onValueChange={(value) => setRemote({ ...remote, [field]: value })}
                />
              </SettingItem>
            ))}
          </>
        )}

        {showOfflineCopy && copySkill}
      </SettingCard>
    </BasePage>
  )
}

export default function Mcp(): React.JSX.Element {
  const { data, error, mutate } = useSWR('mcpSettings', getMcpSettings, {
    revalidateOnFocus: false
  })
  if (!data) {
    return (
      <BasePage title={t('MCP 接入')}>
        <SettingCard>
          <SettingItem title={error ? t('无法读取 MCP 设置') : t('正在读取 MCP 设置')} />
        </SettingCard>
      </BasePage>
    )
  }
  return (
    <McpConfigForm
      initial={data}
      onSaved={(settings) => {
        void mutate(settings, false)
      }}
    />
  )
}
