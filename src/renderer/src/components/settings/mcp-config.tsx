import { t } from '../../../../shared/i18n'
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
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'

const emptyRemote = { enabled: false, address: '', certificate: '', privateKey: '' }

function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function NumberSetting({
  title,
  label = title,
  value,
  min,
  max,
  onCommit
}: {
  title: string
  label?: string
  value: number
  min: number
  max: number
  onCommit: (value: number) => Promise<void>
}): React.JSX.Element {
  const [draft, setDraft] = useState<string>()
  const [pending, setPending] = useState(false)
  const number = draft === undefined ? value : Number(draft)
  const valid = Number.isInteger(number) && number >= min && number <= max

  async function commit(): Promise<void> {
    if (!valid || number === value) {
      setDraft(undefined)
      return
    }
    setPending(true)
    try {
      await onCommit(number)
    } finally {
      setDraft(undefined)
      setPending(false)
    }
  }

  return (
    <SettingItem title={title} divider>
      <Input
        size="sm"
        className="w-28"
        aria-label={label}
        type="number"
        min={min}
        max={max}
        value={draft ?? String(value)}
        onValueChange={setDraft}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
        isDisabled={pending}
        aria-invalid={!valid}
        classNames={{ input: valid ? '' : 'text-danger' }}
      />
    </SettingItem>
  )
}

function McpConfigForm({
  settings,
  onSaved
}: {
  settings: McpSettings
  onSaved: (settings: McpSettings) => void
}): React.JSX.Element {
  const [format, setFormat] = useState<McpCopyFormat>('guide')
  const [testing, setTesting] = useState(false)
  const [key, setKey] = useState('')
  const [enableWithKey, setEnableWithKey] = useState(false)
  const [savingKey, setSavingKey] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [remoteDraft, setRemoteDraft] = useState<McpRemote>()
  const [remoteError, setRemoteError] = useState(false)
  const savedRemote = settings.remote ?? emptyRemote
  const remote = remoteDraft ?? savedRemote
  const enabled = settings.enabled || enableWithKey
  const copyDisabled = savingKey || switching

  async function update(patch: McpSettingsUpdate): Promise<void> {
    try {
      onSaved(await saveMcpSettings(patch))
    } catch (error) {
      notify(error, { variant: 'danger' })
    }
  }

  async function toggleEnabled(next: boolean): Promise<void> {
    if (next && !settings.hasKey) {
      if (!key) setKey(newKey())
      setEnableWithKey(true)
      return
    }
    setEnableWithKey(false)
    if (next === settings.enabled) return
    setSwitching(true)
    try {
      await update({ enabled: next })
    } finally {
      setSwitching(false)
    }
  }

  async function saveKey(): Promise<void> {
    if (!key || savingKey) return
    setSavingKey(true)
    try {
      const saved = await saveMcpSettings(enableWithKey ? { enabled: true, key } : { key })
      onSaved(saved)
      setEnableWithKey(false)
      setKey('')
      notify(t('MCP 设置已保存'), { variant: 'success' })
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      setSavingKey(false)
    }
  }

  async function commitRemote(next: McpRemote): Promise<void> {
    setRemoteDraft(next)
    setRemoteError(false)
    if (
      next.enabled &&
      (!next.address.trim() || !next.certificate.trim() || !next.privateKey.trim())
    )
      return
    if (
      next.enabled !== savedRemote.enabled ||
      next.address !== savedRemote.address ||
      next.certificate !== savedRemote.certificate ||
      next.privateKey !== savedRemote.privateKey
    ) {
      try {
        onSaved(await saveMcpSettings({ remote: next }))
      } catch (error) {
        notify(error, { variant: 'danger' })
        if (next.enabled) {
          setRemoteError(true)
          return
        }
      }
    }
    setRemoteDraft((draft) => (draft === next ? undefined : draft))
  }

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

  const showOfflineCopy = !settings.running || !enabled
  const copySkill = (
    <Button size="sm" color="primary" variant="flat" onPress={() => copy('skill')}>
      {t('复制 Skill')}
    </Button>
  )

  return (
    <>
      <SettingItem title={t('允许本机 MCP 接入')} divider>
        <Switch
          aria-label={t('允许本机 MCP 接入')}
          size="sm"
          isSelected={enabled}
          onValueChange={toggleEnabled}
          isDisabled={savingKey || switching}
        />
      </SettingItem>

      {settings.enabled && !settings.running && (
        <p role="alert" className="text-danger text-sm">
          {t('MCP 启动失败')}
        </p>
      )}
      {settings.enabled && settings.remote?.enabled && !settings.remoteRunning && !remoteError && (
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
            onValueChange={(value) => {
              setKey(value)
              if (!value) setEnableWithKey(false)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void saveKey()
            }}
            isDisabled={savingKey}
          />
          <Button
            size="sm"
            color="primary"
            variant="flat"
            isDisabled={savingKey}
            onPress={() => setKey(newKey())}
          >
            {t('生成')}
          </Button>
          {key && (
            <Button
              size="sm"
              color="primary"
              isLoading={savingKey}
              isDisabled={switching}
              onPress={saveKey}
            >
              {t('保存')}
            </Button>
          )}
        </div>
      </SettingItem>
      {settings.running && enabled && (
        <>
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
          <SettingItem title={t('接入地址')} divider>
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
        </>
      )}
      <NumberSetting
        title={t('端口')}
        label={t('MCP 端口')}
        value={settings.port}
        min={1024}
        max={65535}
        onCommit={(port) => update({ port })}
      />
      <NumberSetting
        title={t('流量保留天数（1–90）')}
        value={settings.trafficRetentionDays ?? 62}
        min={1}
        max={90}
        onCommit={(trafficRetentionDays) => update({ trafficRetentionDays })}
      />
      <NumberSetting
        title={t('性能保留天数（1–30）')}
        value={settings.performanceRetentionDays ?? 7}
        min={1}
        max={30}
        onCommit={(performanceRetentionDays) => update({ performanceRetentionDays })}
      />
      <SettingItem title={t('局域网 HTTPS 接入')} divider={remote.enabled || showOfflineCopy}>
        <Switch
          size="sm"
          aria-label={t('局域网 HTTPS 接入')}
          isSelected={remote.enabled}
          onValueChange={(enabled) => commitRemote({ ...remote, enabled })}
        />
      </SettingItem>
      {remote.enabled && (
        <>
          {remoteError && (
            <p role="alert" className="text-danger text-sm">
              {t('局域网设置未保存，请检查地址和证书')}
            </p>
          )}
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
                onValueChange={(value) => setRemoteDraft({ ...remote, [field]: value })}
                onBlur={() => commitRemote(remote)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur()
                }}
              />
            </SettingItem>
          ))}
        </>
      )}

      {showOfflineCopy && copySkill}
    </>
  )
}

export default function McpConfig(): React.JSX.Element {
  const { data, error, mutate } = useSWR('mcpSettings', getMcpSettings, {
    revalidateOnFocus: false
  })
  return (
    <SettingCard title={t('MCP 设置')}>
      {data ? (
        <McpConfigForm
          settings={data}
          onSaved={(settings) => {
            void mutate(settings, false)
          }}
        />
      ) : (
        <SettingItem title={error ? t('无法读取 MCP 设置') : t('正在读取 MCP 设置')} />
      )}
    </SettingCard>
  )
}
