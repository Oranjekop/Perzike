import { useState } from 'react'
import useSWR from 'swr'
import { t } from '../../../../shared/i18n'
import { Button } from '@renderer/components/ui'
import { mcpSkill, type McpSkillTarget, type McpSkillAction } from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'

const labels = {
  missing: '未安装',
  current: '已是最新版本',
  outdated: '可更新',
  conflict: '同名 Skill 冲突'
}

function SkillRow({ target, open }: { target: McpSkillTarget; open: boolean }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const { data, error, mutate, isValidating } = useSWR(
    open ? ['mcpSkill', target] : null,
    () => mcpSkill(target, 'status'),
    { revalidateOnFocus: false }
  )
  async function run(action: McpSkillAction): Promise<void> {
    setBusy(true)
    try {
      await mutate(mcpSkill(target, action), { revalidate: false })
    } catch (error) {
      notify(error, { variant: 'danger' })
      void mutate()
    } finally {
      setBusy(false)
    }
  }
  const disabled = busy || isValidating
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
      <span className="break-all">
        {target === 'codex' ? 'Codex' : 'Claude'} ·{' '}
        {data ? t(labels[data.state]) : t(error ? '无法读取 Skill 状态' : '正在读取 Skill 状态')}
        {data &&
          ' ' +
            (data.installedVersion && data.installedVersion !== data.version
              ? data.installedVersion + ' → '
              : '') +
            data.version}
      </span>
      <div className="flex flex-wrap gap-2">
        {data?.state === 'missing' && (
          <Button size="sm" variant="flat" isDisabled={disabled} onPress={() => run('install')}>
            {t('安装')}
          </Button>
        )}
        {data?.state === 'outdated' && (
          <Button size="sm" variant="flat" isDisabled={disabled} onPress={() => run('update')}>
            {t('更新')}
          </Button>
        )}
        {(data?.state === 'current' || data?.state === 'outdated') && (
          <Button
            size="sm"
            variant="flat"
            color="danger"
            isDisabled={disabled}
            onPress={() => run('uninstall')}
          >
            {t('卸载')}
          </Button>
        )}
        <Button size="sm" variant="flat" isLoading={disabled} onPress={() => void mutate()}>
          {t('刷新')}
        </Button>
      </div>
    </div>
  )
}

export function McpSkills(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer leading-8">{t('Skill 管理')}</summary>
      <SkillRow target="codex" open={open} />
      <SkillRow target="claude" open={open} />
    </details>
  )
}
