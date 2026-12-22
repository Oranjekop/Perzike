import { getLanguage, t } from '../../../../shared/i18n'
import { useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { Button, Divider, Input, Switch, Select, SelectItem } from '@renderer/components/ui'
import {
  copyMcpConfig,
  getMcpActivity,
  getMcpSettings,
  previewMcpTools,
  saveMcpSettings,
  testMcpConnection,
  type McpCopyFormat
} from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'
import SettingCard from '../base/base-setting-card'
import SettingItem from '../base/base-setting-item'
import { McpToolPanel, type ToolSelection } from './mcp-tool-panel'
import { McpSkills } from './mcp-skills'

const permissionLabels = [
  ['allowDiagnostics', '允许查看网络、连接和日志明细'],
  ['allowPerformance', '允许采样和查看性能历史（需明细权限）'],
  ['allowAutomation', '允许管理自动化任务'],
  ['allowHistory', '允许保存和查询诊断历史'],
  ['allowCapture', '允许记录和导出连接会话（需明细权限）'],
  ['allowDeviceEdit', '允许编辑设备备注（需明细权限）'],
  ['allowSecurity', '允许查看接入安全记录和解除封禁'],
  ['allowNetworkTest', '允许查询 DNS 和测试网站'],
  ['allowDelayTest', '允许主动测速'],
  ['allowBandwidth', '允许上传和下载测速'],
  ['allowProfileSwitch', '允许切换订阅配置'],
  ['allowProxySwitch', '允许切换代理节点'],
  ['allowConfigRead', '允许查看脱敏配置和订阅用量'],
  ['allowRuntime', '允许修改模式、系统代理、TUN 和诊断设置'],
  ['allowMaintenance', '允许断开连接和清理 DNS 缓存'],
  ['allowUpdates', '允许更新订阅、提供者和地理库'],
  ['allowPolicies', '允许临时调整规则和节点避让'],
  ['allowCore', '允许校验、重载配置和重启内核'],
  ['allowOverrides', '允许管理覆写'],
  ['allowConfigEdit', '允许编辑配置段'],
  ['allowRollback', '允许恢复配置历史']
] as const

type DraftClient = McpSettingsUpdate['clients'][number]

function toolSelection(value: Partial<ToolSelection>): ToolSelection {
  return {
    toolGroups: value.toolGroups,
    disabledTools: value.disabledTools ?? [],
    favoriteTools: value.favoriteTools ?? []
  }
}

const toolGroups: [McpToolGroup, string][] = [
  ['basic', '基础查询'],
  ['network', '网络排障'],
  ['rules', '规则分析'],
  ['traffic', '流量分析'],
  ['subscriptions', '订阅管理'],
  ['config', '配置管理'],
  ['management', '管理工具']
]

function ToolGroups({
  groups,
  disabled,
  onChange
}: {
  groups?: McpToolGroup[]
  disabled: boolean
  onChange: (groups?: McpToolGroup[]) => void
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const custom = editing || (groups && groups.length > 1)
  return (
    <SettingItem title={t('工具组')} divider>
      <div className="flex min-w-0 flex-col gap-2">
        <Select
          size="sm"
          className="w-60 max-w-full"
          aria-label={t('工具组')}
          selectedKeys={[custom ? 'custom' : (groups?.[0] ?? 'all')]}
          isDisabled={disabled}
          disallowEmptySelection
          onSelectionChange={({ currentKey }) => {
            setEditing(currentKey === 'custom')
            if (currentKey === 'custom') return
            const group = toolGroups.find(([id]) => id === currentKey)
            onChange(group ? [group[0]] : undefined)
          }}
        >
          <SelectItem key="all">{t('全部工具组')}</SelectItem>
          {toolGroups.map(([id, label]) => (
            <SelectItem key={id}>{t(label)}</SelectItem>
          ))}
          <SelectItem key="custom">{t('自定义工具组')}</SelectItem>
        </Select>
        {custom && (
          <Select
            size="sm"
            selectionMode="multiple"
            className="w-60 max-w-full"
            aria-label={t('自定义工具组')}
            selectedKeys={groups ?? toolGroups.map(([id]) => id)}
            isDisabled={disabled}
            disallowEmptySelection
            onSelectionChange={(keys) => {
              setEditing(true)
              onChange(toolGroups.map(([id]) => id).filter((id) => keys.has(id)))
            }}
          >
            {toolGroups.map(([id, label]) => (
              <SelectItem key={id}>{t(label)}</SelectItem>
            ))}
          </Select>
        )}
      </div>
    </SettingItem>
  )
}

function ToolPreview({
  permissions,
  groups,
  disabledTools
}: {
  permissions: McpPermissions
  groups?: McpToolGroup[]
  disabledTools: string[]
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const { data: names, error } = useSWR(
    open ? ['mcpTools', permissions, groups] : null,
    () => previewMcpTools(permissions, groups),
    { revalidateOnFocus: false }
  )
  const disabled = new Set(disabledTools)
  const data = names?.filter((name) => !disabled.has(name))
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer leading-8">{t('工具权限预览')}</summary>
      {data ? (
        <>
          <p className="text-sm">{t('可用工具 {0} 个', data.length)}</p>
          <ul className="max-h-48 overflow-auto break-all font-mono text-sm select-text">
            {data.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-sm">{t(error ? '无法预览工具' : '正在读取工具')}</p>
      )}
    </details>
  )
}

function ClientActivity({ clients }: { clients: McpClient[] }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const { data, error, mutate, isValidating } = useSWR(open ? 'mcpActivity' : null, getMcpActivity)
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer leading-8">{t('客户端活动')}</summary>
      {data
        ? [{ id: 'local', name: t('本机主密钥') }, ...clients].map(({ id, name }) => {
            const activity = data[id]
            return (
              <div key={id} className="flex flex-wrap justify-between gap-2 text-sm">
                <span className="break-all">{name}</span>
                <span>
                  {activity
                    ? t(
                        '最近访问 {0} · 调用 {1} 次',
                        new Date(activity.lastSeen).toLocaleString(getLanguage()),
                        activity.calls
                      )
                    : t('暂无活动')}
                </span>
              </div>
            )
          })
        : !error && t('正在读取客户端活动')}
      {error && <p className="text-danger text-sm">{t('无法读取客户端活动')}</p>}
      <Button size="sm" variant="flat" isLoading={isValidating} onPress={() => void mutate()}>
        {t('刷新')}
      </Button>
    </details>
  )
}

function permissionsFrom(values: Partial<McpPermissions>, fallback = false): McpPermissions {
  const permissions = {} as McpPermissions
  for (const [key] of permissionLabels) permissions[key] = values[key] ?? fallback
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

function localTime(value?: number): string {
  if (!value) return ''
  const date = new Date(value)
  return new Date(value - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function McpConfigForm({
  initial,
  onSaved
}: {
  initial: McpSettings
  onSaved: (settings: McpSettings) => void
}): React.JSX.Element {
  const { mutate } = useSWRConfig()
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
  const [localTools, setLocalTools] = useState(() => toolSelection(initial))
  const [importing, setImporting] = useState(false)
  const [format, setFormat] = useState<McpCopyFormat>('guide')
  const [testing, setTesting] = useState<boolean | null>(null)
  const [local, setLocal] = useState(() => permissionsFrom(initial))
  const [localKey, setLocalKey] = useState('')
  const [clients, setClients] = useState<DraftClient[]>(initial.clients ?? [])
  const [selected, setSelected] = useState('local')
  const [remote, setRemote] = useState<McpRemote>(
    initial.remote ?? { enabled: false, address: '', certificate: '', privateKey: '' }
  )
  const [saving, setSaving] = useState(false)
  const client = clients.find((item) => item.id === selected)
  const savedClient = settings.clients?.find((item) => item.id === selected)
  const permissions = client?.permissions ?? local
  const selection = client ? toolSelection(client) : localTools
  const groups = selection.toolGroups
  const preset = presets.find((item) =>
    permissionLabels.every(([key]) => item.permissions[key] === permissions[key])
  )
  const key = client ? (client.key ?? '') : localKey
  const hasKey = client ? !!savedClient : settings.hasKey

  const copyDisabled =
    saving ||
    !enabled ||
    JSON.stringify(selection) !== JSON.stringify(toolSelection(savedClient ?? settings)) ||
    Number(port) !== settings.port ||
    (client &&
      (client.name !== savedClient?.name || client.expiresAt !== savedClient?.expiresAt)) ||
    permissionLabels.some(
      ([name]) => !!permissions[name] !== !!(savedClient?.permissions ?? settings)[name]
    )

  function changeClient(change: Partial<DraftClient>): void {
    setClients((current) =>
      current.map((item) => (item.id === selected ? { ...item, ...change } : item))
    )
  }

  function setKey(value: string): void {
    if (client) changeClient({ key: value || undefined })
    else setLocalKey(value)
  }

  function setPermissions(value: McpPermissions): void {
    if (client) changeClient({ permissions: value })
    else setLocal(value)
  }

  function changeTools(value: ToolSelection): void {
    if (client) changeClient(value)
    else setLocalTools(value)
  }

  function candidate(lan: boolean) {
    return client ? { id: client.id, key: key || undefined, remote: lan } : key || undefined
  }

  async function test(lan: boolean): Promise<void> {
    setTesting(lan)
    try {
      const { count, elapsedMs } = await testMcpConnection(candidate(lan))
      notify(t('连接成功，{0} 个工具，耗时 {1} ms', count, elapsedMs), { variant: 'success' })
      void mutate('mcpActivity')
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      setTesting(null)
    }
  }

  async function copy(lan: boolean): Promise<void> {
    try {
      await copyMcpConfig(format === 'skill' ? undefined : candidate(lan), format)
      notify(t(format === 'skill' ? 'Skill 已复制' : '接入配置已复制'), { variant: 'success' })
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
        ...localTools,
        ...local,
        clients: clients.map((item) => ({ ...item, ...toolSelection(item) })),
        remote,
        key: localKey || undefined
      })
      setSettings(saved)
      setLocalTools(toolSelection(saved))
      setPerformanceDays(String(saved.performanceRetentionDays ?? 7))
      setLocal(permissionsFrom(saved))
      setClients(saved.clients)
      setRemote(saved.remote)
      onSaved(saved)
      setLocalKey('')
      notify(t('MCP 设置已保存'), { variant: 'success' })
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <SettingItem title={t('允许本机 MCP 接入')} divider>
        <Switch size="sm" isSelected={enabled} onValueChange={setEnabled} isDisabled={saving} />
      </SettingItem>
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
      <SettingItem title={t('局域网 HTTPS 接入')} divider>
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
            <SettingItem key={field} title={t(label)} divider>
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
          {settings.enabled && settings.remote?.enabled && !settings.remoteRunning && (
            <p role="alert" className="text-danger text-sm">
              {t('局域网接入启动失败，请检查地址和证书')}
            </p>
          )}
        </>
      )}
      <SettingItem title={t('接入客户端')} divider>
        <div className="flex min-w-0 flex-wrap justify-end gap-2">
          <Select
            size="sm"
            aria-label={t('接入客户端')}
            className="w-36"
            selectedKeys={[selected]}
            isDisabled={saving || importing}
            disallowEmptySelection
            onSelectionChange={(keys) => setSelected(String(keys.currentKey))}
          >
            <SelectItem key="local">{t('本机主密钥')}</SelectItem>
            {clients.map((item, index) => (
              <SelectItem key={item.id}>{item.name || t('客户端') + ' ' + (index + 1)}</SelectItem>
            ))}
          </Select>
          <Button
            size="sm"
            color="primary"
            variant="flat"
            isDisabled={saving || importing || clients.length >= 32}
            onPress={() => {
              const id = crypto.randomUUID()
              setClients([
                ...clients,
                {
                  id,
                  name: '',
                  key: newKey(),
                  permissions: permissionsFrom({}),
                  remote: false,
                  ...toolSelection({})
                }
              ])
              setSelected(id)
            }}
          >
            {t('新增')}
          </Button>
          {client && (
            <Button
              size="sm"
              variant="flat"
              color="danger"
              isDisabled={saving || importing}
              onPress={() => {
                setClients(clients.filter((item) => item.id !== selected))
                setSelected('local')
              }}
            >
              {t('删除')}
            </Button>
          )}
        </div>
      </SettingItem>
      {client && (
        <>
          <SettingItem title={t('客户端名称')} divider>
            <Input
              size="sm"
              className="w-52"
              aria-label={t('客户端名称')}
              maxLength={48}
              isDisabled={saving}
              value={client.name}
              onValueChange={(name) => changeClient({ name })}
            />
          </SettingItem>
          <SettingItem title={t('到期时间（可选）')} divider>
            <Input
              size="sm"
              className="w-52"
              type="datetime-local"
              aria-label={t('到期时间（可选）')}
              isDisabled={saving}
              value={localTime(client.expiresAt)}
              onValueChange={(value) =>
                changeClient({ expiresAt: value ? Date.parse(value) : undefined })
              }
            />
          </SettingItem>
          {client.expiresAt && client.expiresAt <= Date.now() && (
            <p className="text-warning text-sm">{t('客户端已过期')}</p>
          )}
          {remote.enabled && (
            <SettingItem title={t('允许此客户端通过局域网接入')} divider>
              <Switch
                size="sm"
                aria-label={t('允许此客户端通过局域网接入')}
                isDisabled={saving}
                isSelected={client.remote}
                onValueChange={(remote) => changeClient({ remote })}
              />
            </SettingItem>
          )}
        </>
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
            placeholder={hasKey ? t('已设置，留空保留') : t('输入或生成密钥')}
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
      <SettingItem title={t('权限预设')} divider>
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
      <ToolGroups
        key={selected + String(importing)}
        groups={groups}
        disabled={saving || importing}
        onChange={(toolGroups) => changeTools({ ...selection, toolGroups })}
      />
      <details>
        <summary className="cursor-pointer leading-8">{t('权限明细')}</summary>
        {permissionLabels.map(([key, title]) => (
          <SettingItem key={key} title={t(title)} divider>
            <Switch
              size="sm"
              aria-label={t(title)}
              isSelected={!!permissions[key]}
              onValueChange={(value) =>
                setPermissions({
                  ...permissions,
                  [key]: value,
                  ...(key === 'allowDiagnostics' && !value
                    ? { allowCapture: false, allowDeviceEdit: false, allowPerformance: false }
                    : {})
                })
              }
              isDisabled={
                saving ||
                ((key === 'allowCapture' ||
                  key === 'allowDeviceEdit' ||
                  key === 'allowPerformance') &&
                  !permissions.allowDiagnostics)
              }
            />
          </SettingItem>
        ))}
      </details>
      <McpToolPanel
        key={selected}
        id={selected}
        permissions={permissions}
        selection={selection}
        groups={toolGroups}
        disabled={saving || importing}
        setImporting={setImporting}
        onChange={changeTools}
      />
      <ToolPreview
        permissions={permissions}
        groups={groups}
        disabledTools={selection.disabledTools}
      />
      <ClientActivity clients={settings.clients ?? []} />
      <McpSkills />
      <Divider className="my-2" />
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
      <SettingItem title={settings.running ? t('接入地址') : t('服务状态')}>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          <span className="min-w-0 break-all text-right text-sm">
            {settings.running
              ? `http://127.0.0.1:${settings.port}/mcp`
              : settings.enabled
                ? t('启动失败')
                : t('已关闭')}
          </span>
          <div className="flex flex-wrap justify-end gap-2">
            {format === 'skill' && (
              <Button size="sm" color="primary" variant="flat" onPress={() => copy(false)}>
                {t('复制 Skill')}
              </Button>
            )}
            {settings.running &&
              hasKey &&
              [false, true].map((lan) => {
                if (lan && !(settings.remoteRunning && savedClient?.remote)) return null
                const disabled =
                  copyDisabled ||
                  (lan &&
                    (!client?.remote ||
                      !remote.enabled ||
                      remote.address !== settings.remote.address ||
                      remote.certificate !== settings.remote.certificate ||
                      remote.privateKey !== settings.remote.privateKey))
                return (
                  <div key={String(lan)} className="flex flex-wrap justify-end gap-2">
                    {format !== 'skill' && (
                      <Button
                        size="sm"
                        color="primary"
                        variant="flat"
                        isDisabled={disabled}
                        onPress={() => copy(lan)}
                      >
                        {t(lan ? '复制局域网配置' : '复制接入配置')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="flat"
                      isLoading={testing === lan}
                      isDisabled={disabled || testing !== null}
                      onPress={() => test(lan)}
                    >
                      {t(lan ? '测试局域网连接' : '测试连接')}
                    </Button>
                  </div>
                )
              })}
            <Button
              size="sm"
              color="primary"
              isDisabled={!validDays || !validPerformanceDays || importing}
              isLoading={saving}
              onPress={save}
            >
              {t('保存')}
            </Button>
          </div>
        </div>
      </SettingItem>
    </>
  )
}

export default function McpConfig(): React.JSX.Element {
  const { data, error, mutate } = useSWR('mcpSettings', getMcpSettings, {
    revalidateOnFocus: false
  })
  return (
    <SettingCard title={t('MCP 接入')}>
      {data ? (
        <McpConfigForm
          initial={data}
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
