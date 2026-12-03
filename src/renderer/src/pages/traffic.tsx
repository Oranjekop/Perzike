import { t } from '../../../shared/i18n'
import {
  Button,
  Card,
  CardBody,
  Divider,
  Tab,
  Tabs,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Spinner,
  Pagination
} from '@renderer/components/ui'
import BasePage from '@renderer/components/base/base-page'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { calcTraffic } from '@renderer/utils/calc'
import { clearTrafficStats, getTrafficStats, getTrafficStatsDetail } from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'
import dayjs from 'dayjs'
import React, { Key, useEffect, useMemo, useState } from 'react'
import useSWR from 'swr'
import { IoChevronForward, IoRefresh, IoTrashOutline } from 'react-icons/io5'

const periods: Array<{ key: TrafficStatsPeriod; label: string }> = [
  { key: 'today', label: t('今日') },
  { key: 'month', label: t('本月') },
  { key: 'lastMonth', label: t('上月') }
]

const groupings: Array<{ key: TrafficStatsGroupBy; label: string }> = [
  { key: 'host', label: t('主机名') },
  { key: 'strategy', label: t('策略') },
  { key: 'interface', label: t('网络接口') }
]

const groupLabels: Record<TrafficStatsGroupBy, string> = {
  host: t('主机名'),
  strategy: t('策略'),
  interface: t('网络接口')
}

const GROUP_PAGE_SIZE = 100

const formatDate = (value: string): string => {
  const date = dayjs(value)
  if (!date.isValid()) return value
  return date.format('MM-DD')
}

const formatUpdatedAt = (value?: string): string => {
  if (!value) return t('尚未同步')
  const date = dayjs(value)
  return date.isValid() ? t('更新于 {0}', date.format('HH:mm:ss')) : t('尚未同步')
}

interface SummaryMetricProps {
  label: string
  value: string
  tone?: 'default' | 'up' | 'down'
  compact?: boolean
}

const SummaryMetric: React.FC<SummaryMetricProps> = ({
  label,
  value,
  tone = 'default',
  compact = false
}) => (
  <div className="min-w-0">
    <div className={compact ? 'text-[11px] text-foreground-500' : 'text-xs text-foreground-500'}>
      {label}
    </div>
    <div
      className={`${compact ? 'mt-0.5 text-base sm:text-lg' : 'mt-1 text-lg'} truncate font-semibold ${
        tone === 'up' ? 'text-success' : tone === 'down' ? 'text-primary' : 'text-foreground'
      }`}
    >
      {value}
    </div>
  </div>
)

const TrafficStats: React.FC = () => {
  const { appConfig } = useAppConfig()
  const { disableAnimation = false } = appConfig || {}
  const [period, setPeriod] = useState<TrafficStatsPeriod>('today')
  const [groupBy, setGroupBy] = useState<TrafficStatsGroupBy>('host')
  const [selectedKey, setSelectedKey] = useState<string>()
  const [clearing, setClearing] = useState(false)
  const [groupPage, setGroupPage] = useState(1)

  const { data, error, isLoading, mutate } = useSWR<TrafficStatsResult>(
    ['trafficStats', period, groupBy],
    () => getTrafficStats(period, groupBy),
    { refreshInterval: 5000, revalidateOnFocus: false }
  )
  const { data: detail, isLoading: detailLoading } = useSWR<TrafficStatsDetailResult>(
    selectedKey ? ['trafficStatsDetail', period, groupBy, selectedKey] : null,
    () => getTrafficStatsDetail(period, groupBy, selectedKey as string),
    { refreshInterval: 5000, revalidateOnFocus: false }
  )

  const maxDailyTotal = useMemo(
    () => Math.max(...(data?.daily.map((item) => item.total) || [0]), 1),
    [data?.daily]
  )
  const daily = useMemo(() => data?.daily.slice(-31) || [], [data?.daily])
  const groupCount = data?.groups.length || 0
  const groupPageCount = Math.max(1, Math.ceil(groupCount / GROUP_PAGE_SIZE))
  const currentGroupPage = Math.min(groupPage, groupPageCount)
  const pagedGroups = useMemo(() => {
    const start = (currentGroupPage - 1) * GROUP_PAGE_SIZE
    return data?.groups.slice(start, start + GROUP_PAGE_SIZE) || []
  }, [currentGroupPage, data?.groups])

  useEffect(() => {
    setGroupPage((page) => Math.min(page, groupPageCount))
  }, [groupPageCount])

  const handleClear = async (): Promise<void> => {
    if (clearing || !window.confirm(t('确定清空已保存的流量历史吗？此操作不可撤销。'))) return

    try {
      setClearing(true)
      await clearTrafficStats()
      setSelectedKey(undefined)
      setGroupPage(1)
      await mutate()
      notify(t('流量历史已清空'), { variant: 'success' })
    } catch (clearError) {
      notify(clearError, { variant: 'danger' })
    } finally {
      setClearing(false)
    }
  }

  return (
    <BasePage
      title={t('流量统计')}
      contentClassName="overflow-y-hidden"
      header={
        <>
          <Button
            size="sm"
            isIconOnly
            className="app-nodrag"
            variant="light"
            title={t('刷新统计')}
            onPress={() => void mutate()}
          >
            <IoRefresh className="text-lg" />
          </Button>
          <Button
            size="sm"
            isIconOnly
            className="app-nodrag"
            variant="light"
            title={t('清空历史')}
            isLoading={clearing}
            onPress={() => void handleClear()}
          >
            <IoTrashOutline className="text-lg" />
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 w-full flex-col gap-2 pt-2">
        <div className="shrink-0 px-2">
          <Card fullWidth className="border border-default-200/70 bg-content1">
            <CardBody className="gap-1.5 px-4 py-2">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-sm font-semibold">{t('时间段')}</span>
                  <p
                    className="truncate text-xs text-foreground-500"
                    title={t('数据按本地日期保存，最多保留 400 天')}
                  >
                    {t('数据按本地日期保存，最多保留 400 天')}
                  </p>
                </div>
                <Tabs
                  aria-label={t('时间段')}
                  size="sm"
                  color="primary"
                  selectedKey={period}
                  className="w-fit shrink-0"
                  classNames={{
                    cursor: 'bg-primary',
                    tabContent: 'group-data-[selected=true]:text-primary-foreground'
                  }}
                  onSelectionChange={(key: Key) => {
                    setPeriod(key as TrafficStatsPeriod)
                    setSelectedKey(undefined)
                    setGroupPage(1)
                  }}
                >
                  {periods.map((item) => (
                    <Tab key={item.key} title={item.label} />
                  ))}
                </Tabs>
              </div>
              <Divider />
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-sm font-semibold">{t('分组方式')}</span>
                  <p
                    className="truncate text-xs text-foreground-500"
                    title={t('点击列表项可查看该分组的三维明细')}
                  >
                    {t('点击列表项可查看该分组的三维明细')}
                  </p>
                </div>
                <Tabs
                  aria-label={t('分组方式')}
                  size="sm"
                  color="primary"
                  selectedKey={groupBy}
                  className="w-fit shrink-0"
                  classNames={{
                    cursor: 'bg-primary',
                    tabContent: 'group-data-[selected=true]:text-primary-foreground'
                  }}
                  onSelectionChange={(key: Key) => {
                    setGroupBy(key as TrafficStatsGroupBy)
                    setSelectedKey(undefined)
                    setGroupPage(1)
                  }}
                >
                  {groupings.map((item) => (
                    <Tab key={item.key} title={item.label} />
                  ))}
                </Tabs>
              </div>
            </CardBody>
          </Card>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar">
          <div className="flex flex-col gap-2 px-2 pb-2">
            {error && (
              <Card fullWidth shadow="none" className="border border-danger/30 bg-danger/10">
                <CardBody className="p-4 text-sm text-danger">
                  {t('流量统计读取失败：')}
                  {String(error)}
                </CardBody>
              </Card>
            )}

            <Card fullWidth className="border border-default-200/70 bg-content1">
              <CardBody className="p-4">
                <div className="grid gap-4 md:grid-cols-[minmax(250px,0.8fr)_minmax(0,1.2fr)] md:gap-5">
                  <div className="min-w-0">
                    <div className="flex items-end justify-between gap-3">
                      <div>
                        <div className="text-xs text-foreground-500">{t('总流量')}</div>
                        <div className="mt-0.5 text-2xl font-bold tracking-tight">
                          {isLoading ? '—' : calcTraffic(data?.total || 0)}
                        </div>
                      </div>
                      <div className="shrink-0 text-right text-[11px] text-foreground-500">
                        {formatUpdatedAt(data?.updatedAt)}
                      </div>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2">
                      <SummaryMetric
                        label={t('上传')}
                        value={calcTraffic(data?.upload || 0)}
                        tone="up"
                        compact
                      />
                      <SummaryMetric
                        label={t('下载')}
                        value={calcTraffic(data?.download || 0)}
                        tone="down"
                        compact
                      />
                      <SummaryMetric label={t('请求数')} value={`${data?.requests || 0}`} compact />
                      <SummaryMetric
                        label={t('统计范围')}
                        value={periods.find((item) => item.key === period)?.label || ''}
                        compact
                      />
                    </div>
                  </div>

                  <div className="min-w-0 border-t border-divider pt-4 md:border-l md:border-t-0 md:pl-5 md:pt-0">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-sm font-semibold">{t('每日流量')}</div>
                        <div className="mt-0.5 text-[11px] text-foreground-500">
                          {t('上传与下载合计')}
                        </div>
                      </div>
                      <div className="text-[11px] text-foreground-500">
                        {daily.length} {t('天')}
                      </div>
                    </div>
                    <div className="mt-3 flex h-24 items-end gap-1.5 overflow-hidden sm:h-28">
                      {daily.map((item) => {
                        const height = Math.max(5, Math.round((item.total / maxDailyTotal) * 100))
                        return (
                          <div
                            key={item.date}
                            className="group flex h-full min-w-0 flex-1 flex-col justify-end"
                          >
                            <div
                              className="w-full rounded-t-md bg-primary/75 transition-all group-hover:bg-primary"
                              style={{ height: `${height}%` }}
                              title={`${item.date}: ${calcTraffic(item.total)}`}
                            />
                          </div>
                        )
                      })}
                      {daily.length === 0 && (
                        <div className="flex h-full w-full items-center justify-center rounded-lg bg-content2/60 text-xs text-foreground-500">
                          {t('暂无历史数据')}
                        </div>
                      )}
                    </div>
                    {daily.length > 0 && (
                      <div className="mt-1.5 flex justify-between text-[10px] text-foreground-400">
                        <span>{formatDate(daily[0].date)}</span>
                        <span>{formatDate(daily[daily.length - 1].date)}</span>
                      </div>
                    )}
                  </div>
                </div>
              </CardBody>
            </Card>

            <Card fullWidth className="border border-default-200/70 bg-content1">
              <CardBody className="p-0">
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div>
                    <div className="text-sm font-semibold">
                      {t('按 {0} 统计', groupLabels[groupBy])}
                    </div>
                    <div className="mt-1 text-xs text-foreground-500">
                      {t('共 {0} 个分组', data?.groups.length || 0)}
                    </div>
                  </div>
                  {isLoading && <Spinner size="sm" />}
                </div>
                <Divider />
                {(data?.groups.length || 0) > 0 ? (
                  <div className="divide-y divide-divider">
                    {pagedGroups.map((group) => (
                      <button
                        key={group.key}
                        type="button"
                        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-content2/70"
                        onClick={() => setSelectedKey(group.key)}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{group.key}</div>
                          <div className="mt-1 truncate text-xs text-foreground-500">
                            {group.requests} {t('请求 · ↑')} {calcTraffic(group.upload)} · ↓{' '}
                            {calcTraffic(group.download)}
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="text-sm font-semibold">{calcTraffic(group.total)}</div>
                          <div className="mt-1 text-xs text-foreground-400">{t('查看详情')}</div>
                        </div>
                        <IoChevronForward className="shrink-0 text-lg text-foreground-400" />
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="flex min-h-36 items-center justify-center px-4 py-8 text-sm text-foreground-500">
                    {t('还没有统计数据，产生连接后会自动记录。')}
                  </div>
                )}
                {groupPageCount > 1 && (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-divider px-4 py-3">
                    <span className="text-xs text-foreground-500">
                      {t(
                        '第 {0} / {1} 页，每页 {2} 条',
                        currentGroupPage,
                        groupPageCount,
                        GROUP_PAGE_SIZE
                      )}
                    </span>
                    <Pagination
                      aria-label={t('分组列表分页')}
                      size="sm"
                      color="primary"
                      variant="flat"
                      total={groupPageCount}
                      page={currentGroupPage}
                      onChange={setGroupPage}
                      showControls
                      disableAnimation={disableAnimation}
                    />
                  </div>
                )}
              </CardBody>
            </Card>
          </div>
        </div>
      </div>

      <Modal
        isOpen={selectedKey !== undefined}
        onOpenChange={() => setSelectedKey(undefined)}
        size="lg"
        scrollBehavior="inside"
        disableAnimation={disableAnimation}
        backdrop={disableAnimation ? 'transparent' : 'blur'}
        hideCloseButton
        classNames={{ backdrop: 'top-[48px]' }}
      >
        <ModalContent>
          <ModalHeader className="flex flex-col gap-1 app-drag">
            <span className="truncate">{detail?.key || selectedKey || t('流量详情')}</span>
            <span className="text-xs font-normal text-foreground-500">
              {t(
                '{0} · 按 {1} 分组',
                periods.find((item) => item.key === period)?.label ?? '',
                groupLabels[groupBy]
              )}
            </span>
          </ModalHeader>
          <ModalBody>
            {detailLoading && !detail ? (
              <div className="flex justify-center py-10">
                <Spinner />
              </div>
            ) : detail ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <SummaryMetric label={t('总流量')} value={calcTraffic(detail.total)} />
                  <SummaryMetric label={t('上传')} value={calcTraffic(detail.upload)} tone="up" />
                  <SummaryMetric
                    label={t('下载')}
                    value={calcTraffic(detail.download)}
                    tone="down"
                  />
                  <SummaryMetric label={t('请求数')} value={`${detail.requests}`} />
                </div>
                <Divider />
                {(['host', 'strategy', 'interface'] as TrafficStatsGroupBy[]).map((dimension) => (
                  <div key={dimension}>
                    <div className="mb-2 text-sm font-semibold">{groupLabels[dimension]}</div>
                    <div className="space-y-1.5">
                      {detail.breakdowns[dimension].map((item) => (
                        <div
                          key={item.key}
                          className="flex items-center justify-between gap-3 rounded-lg bg-content2/60 px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-sm">{item.key}</div>
                            <div className="mt-0.5 text-xs text-foreground-500">
                              {item.requests} {t('请求 · ↑')} {calcTraffic(item.upload)} · ↓{' '}
                              {calcTraffic(item.download)}
                            </div>
                          </div>
                          <div className="shrink-0 text-sm font-semibold">
                            {calcTraffic(item.total)}
                          </div>
                        </div>
                      ))}
                      {detail.breakdowns[dimension].length === 0 && (
                        <div className="rounded-lg bg-content2/60 px-3 py-2 text-sm text-foreground-500">
                          {t('暂无数据')}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-8 text-center text-sm text-foreground-500">
                {t('暂无详情数据')}
              </div>
            )}
          </ModalBody>
          <ModalFooter>
            <Button className="app-nodrag" onPress={() => setSelectedKey(undefined)}>
              {t('关闭')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </BasePage>
  )
}

export default TrafficStats
