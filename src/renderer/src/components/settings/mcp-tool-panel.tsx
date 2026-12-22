import { useState } from 'react'
import { IoStar, IoStarOutline } from 'react-icons/io5'
import useSWR from 'swr'
import { Button, Input, Select, SelectItem, Switch } from '@renderer/components/ui'
import { getMcpToolPanel, type McpPanelTool } from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'
import { t } from '../../../../shared/i18n'

export type ToolSelection = Required<McpToolSelection> & { toolGroups?: McpToolGroup[] }

interface PanelProps {
  id: string
  permissions: McpPermissions
  selection: ToolSelection
  groups: [McpToolGroup, string][]
  disabled: boolean
  setImporting: (busy: boolean) => void
  onChange: (selection: ToolSelection) => void
}

const combinations: [string, McpToolGroup[]][] = [
  ['网络与规则', ['basic', 'network', 'rules']],
  ['网络与流量', ['basic', 'network', 'traffic']],
  ['订阅与配置', ['basic', 'subscriptions', 'config']]
]

function validNames(names: unknown): names is string[] {
  return (
    Array.isArray(names) &&
    names.length <= 512 &&
    names.every((name) => typeof name === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(name))
  )
}

function parsePreset(text: string, groups: PanelProps['groups']): ToolSelection {
  const value = JSON.parse(text)
  const { toolGroups, disabledTools, favoriteTools } = value
  if (
    Object.keys(value).some(
      (key) => !['toolGroups', 'disabledTools', 'favoriteTools'].includes(key)
    ) ||
    (toolGroups !== undefined &&
      (!Array.isArray(toolGroups) ||
        !toolGroups.length ||
        toolGroups.length > groups.length ||
        toolGroups.some((id) => !groups.some(([group]) => group === id)))) ||
    !validNames(disabledTools) ||
    !validNames(favoriteTools)
  )
    throw new Error()
  return {
    toolGroups: toolGroups && Array.from(new Set<McpToolGroup>(toolGroups)),
    disabledTools: Array.from(new Set(disabledTools)),
    favoriteTools: Array.from(new Set(favoriteTools))
  }
}

function toggle(names: string[], name: string): string[] {
  return names.includes(name) ? names.filter((item) => item !== name) : [...names, name]
}

function errorRate(tool: McpPanelTool): number {
  return tool.calls ? (tool.failed / tool.calls) * 100 : 0
}

const rankings = {
  calls: (tool: McpPanelTool) => tool.calls,
  errors: errorRate,
  time: (tool: McpPanelTool) => tool.averageMs
}

export function McpToolPanel(props: PanelProps): React.JSX.Element {
  const { id, permissions, selection, groups, disabled, onChange, setImporting } = props
  const { toolGroups, disabledTools, favoriteTools } = selection
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [sort, setSort] = useState<keyof typeof rankings>('calls')
  const [limit, setLimit] = useState(20)
  const { data, error, mutate, isValidating } = useSWR(
    open ? ['mcpToolPanel', permissions, toolGroups, id] : null,
    () => getMcpToolPanel(permissions, toolGroups, id),
    { revalidateOnFocus: false }
  )

  async function importPreset(): Promise<void> {
    setImporting(true)
    try {
      onChange(parsePreset(await navigator.clipboard.readText(), groups))
      notify(t('已导入工具预设，保存后生效'), { variant: 'success' })
    } catch {
      notify(t('无法读取剪贴板中的工具预设'), { variant: 'danger' })
    } finally {
      setImporting(false)
    }
  }

  async function exportPreset(): Promise<void> {
    try {
      await navigator.clipboard.writeText(
        JSON.stringify({ toolGroups, disabledTools, favoriteTools })
      )
      notify(t('工具预设已复制'), { variant: 'success' })
    } catch {
      notify(t('无法复制工具预设'), { variant: 'danger' })
    }
  }

  const blocked = new Set(disabledTools)
  const favorites = new Set(favoriteTools)
  const tools = data?.tools ?? []
  const active = tools.filter((tool) => !blocked.has(tool.name))
  const bytes =
    active.reduce((sum, tool) => sum + tool.bytes, 0) +
    Math.max(0, active.length - 1) +
    '{"tools":[]}'.length
  const keyword = query.trim().toLowerCase()
  const rank = rankings[sort]
  const results = tools
    .filter(
      (tool) =>
        (!favoritesOnly || favorites.has(tool.name)) &&
        (!keyword ||
          [tool.name, tool.description, ...tool.parameters].some((text) =>
            text.toLowerCase().includes(keyword)
          ))
    )
    .sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name))

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer leading-8">{t('工具清单')}</summary>
      {open && (
        <div className="flex min-w-0 flex-col gap-2 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            {t('常用组合')}
            {combinations.map(([label, ids]) => (
              <Button
                key={label}
                size="sm"
                variant="flat"
                isDisabled={disabled}
                onPress={() => onChange({ ...selection, toolGroups: ids })}
              >
                {t(label)}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="flat" isDisabled={disabled} onPress={importPreset}>
              {t('从剪贴板导入预设')}
            </Button>
            <Button size="sm" variant="flat" isDisabled={disabled} onPress={exportPreset}>
              {t('复制工具预设')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {data
              ? t(
                  '已启用 {0}/{1} 个工具 · {2} KiB',
                  active.length,
                  tools.length,
                  (bytes / 1024).toFixed(1)
                )
              : t(error ? '无法预览工具' : '正在读取工具')}
            <Button size="sm" variant="flat" isLoading={isValidating} onPress={() => void mutate()}>
              {t('刷新')}
            </Button>
          </div>
          {data && (
            <>
              <Input
                size="sm"
                aria-label={t('搜索名称、描述或参数')}
                placeholder={t('搜索名称、描述或参数')}
                value={query}
                onValueChange={(value) => {
                  setQuery(value)
                  setLimit(20)
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  size="sm"
                  className="w-40"
                  aria-label={t('工具排行')}
                  selectedKeys={[sort]}
                  disallowEmptySelection
                  onSelectionChange={({ currentKey }) =>
                    setSort(currentKey as keyof typeof rankings)
                  }
                >
                  <SelectItem key="calls">{t('调用次数')}</SelectItem>
                  <SelectItem key="errors">{t('错误率')}</SelectItem>
                  <SelectItem key="time">{t('平均耗时')}</SelectItem>
                </Select>
                <Button
                  size="sm"
                  variant="flat"
                  color={favoritesOnly ? 'primary' : 'default'}
                  aria-pressed={favoritesOnly}
                  onPress={() => setFavoritesOnly(!favoritesOnly)}
                >
                  {t('仅看收藏')}
                </Button>
              </div>
              <ul
                className="max-h-80 overflow-auto select-text"
                key={JSON.stringify([query, sort, favoritesOnly, toolGroups])}
              >
                {results.slice(0, limit).map((tool) => (
                  <li key={tool.name} className="flex items-start gap-2 py-2">
                    <div className="min-w-0 flex-1 break-all">
                      <div className="font-mono">{tool.name}</div>
                      <p className="break-normal [overflow-wrap:anywhere]">{tool.description}</p>
                      {!!tool.parameters.length && (
                        <p>{t('参数：{0}', tool.parameters.join(', '))}</p>
                      )}
                      <p className="text-default-500">
                        {t(
                          '调用 {0} 次 · 错误率 {1}% · 平均 {2} ms',
                          tool.calls,
                          errorRate(tool).toFixed(1),
                          tool.averageMs.toFixed(1)
                        )}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      isIconOnly
                      variant="light"
                      isDisabled={disabled}
                      aria-label={t(
                        favorites.has(tool.name) ? '取消收藏 {0}' : '收藏 {0}',
                        tool.name
                      )}
                      onPress={() =>
                        onChange({ ...selection, favoriteTools: toggle(favoriteTools, tool.name) })
                      }
                    >
                      {favorites.has(tool.name) ? <IoStar /> : <IoStarOutline />}
                    </Button>
                    <Switch
                      size="sm"
                      aria-label={t('启用 {0}', tool.name)}
                      isDisabled={disabled}
                      isSelected={!blocked.has(tool.name)}
                      onValueChange={() =>
                        onChange({ ...selection, disabledTools: toggle(disabledTools, tool.name) })
                      }
                    />
                  </li>
                ))}
                {!results.length && <li>{t('没有匹配的工具')}</li>}
                {results.length > limit && (
                  <li>
                    <Button size="sm" variant="flat" onPress={() => setLimit(limit + 20)}>
                      {t('加载更多')}
                    </Button>
                  </li>
                )}
              </ul>
            </>
          )}
        </div>
      )}
    </details>
  )
}
