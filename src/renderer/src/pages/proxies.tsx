import { t } from '../../../shared/i18n'
import { Button, Card, CardBody, Chip } from '@renderer/components/ui'
import BasePage from '@renderer/components/base/base-page'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import {
  getImageDataURL,
  mihomoChangeProxy,
  mihomoCloseConnections,
  mihomoGroupDelay,
  mihomoProxyDelay
} from '@renderer/utils/ipc'
import { FaLocationCrosshairs } from 'react-icons/fa6'
import { useEffect, useMemo, useRef, useState, useCallback, useLayoutEffect } from 'react'
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso'
import ProxyItem from '@renderer/components/proxies/proxy-item'
import ProxySettingModal from '@renderer/components/proxies/proxy-setting-modal'
import { IoIosArrowBack } from 'react-icons/io'
import {
  MdDoubleArrow,
  MdOutlineSpeed,
  MdTune,
  MdVisibility,
  MdVisibilityOff
} from 'react-icons/md'
import { useGroups } from '@renderer/hooks/use-groups'
import { useProxiesState } from '@renderer/hooks/use-proxies-state'
import CollapseInput from '@renderer/components/base/collapse-input'
import { includesIgnoreCase } from '@renderer/utils/includes'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { getGroupTypeName } from '@renderer/utils/group-type'
import { cancelFrame, frame, motion, useReducedMotion } from 'framer-motion'

const calcAutoProxyCols = (): number => {
  if (window.matchMedia('(min-width: 1536px)').matches) {
    return 5
  } else if (window.matchMedia('(min-width: 1280px)').matches) {
    return 4
  } else if (window.matchMedia('(min-width: 1024px)').matches) {
    return 3
  } else {
    return 2
  }
}

// Keep trailing space independent of which group is open during height transitions.
const ProxyListFooter = (): React.JSX.Element => <div className="h-2" />

type ProxyListRow =
  | {
      type: 'group'
      groupIndex: number
    }
  | {
      type: 'proxies'
      groupIndex: number
      rowIndex: number
    }

const Proxies: React.FC = () => {
  const { controledMihomoConfig } = useControledMihomoConfig()
  const { mode = 'rule' } = controledMihomoConfig || {}
  const { groups = [], mutate } = useGroups()
  const { isOpenMap, searchValueMap, setIsOpen, setSearchValue, syncGroups } = useProxiesState()
  const { appConfig, patchAppConfig } = useAppConfig()
  const {
    proxyDisplayLayout = 'double',
    groupDisplayLayout = 'double',
    proxyDisplayOrder = 'default',
    proxyGroupDisplayMode = 'list',
    autoCloseConnection = true,
    closeMode = 'all',
    proxyCols = 'auto',
    showGlobalByMode = false,
    showHiddenProxyGroups = false,
    delayTestUrlScope = 'group',
    delayTestConcurrency = 50,
    disableAnimation = false
  } = appConfig || {}
  const isCardMode = proxyGroupDisplayMode === 'card'
  const reducedMotion = useReducedMotion()
  const animateGroups = !disableAnimation && !reducedMotion
  const [closingGroups, setClosingGroups] = useState<Set<string>>(new Set())
  const [openingGroups, setOpeningGroups] = useState<Set<string>>(new Set())
  const [pressedGroup, setPressedGroup] = useState<string>()
  const [hoverSuppressedGroup, setHoverSuppressedGroup] = useState<string>()
  const closingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(
    () => () => {
      closingTimers.current.forEach(clearTimeout)
    },
    []
  )
  const [cols, setCols] = useState(() =>
    proxyCols !== 'auto' ? parseInt(proxyCols) : calcAutoProxyCols()
  )
  const [delaying, setDelaying] = useState<Map<string, boolean>>(new Map())
  const [isSettingModalOpen, setIsSettingModalOpen] = useState(false)
  const [pendingScrollIndex, setPendingScrollIndex] = useState<number | null>(null)
  const [iconCacheVersion, setIconCacheVersion] = useState(0)
  const virtuosoRef = useRef<VirtuosoHandle>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const cardListRef = useRef<HTMLDivElement>(null)
  const visibleGroups = useMemo(() => {
    if (!showGlobalByMode) return groups
    if (mode === 'global') return groups.filter((group) => group.name === 'GLOBAL')
    if (mode === 'rule') return groups.filter((group) => group.name !== 'GLOBAL')
    return groups
  }, [groups, mode, showGlobalByMode])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || (!openingGroups.size && !closingGroups.size)) return
    const animatedIndices = visibleGroups.flatMap(({ name }, index) =>
      openingGroups.has(name) || closingGroups.has(name) ? [index] : []
    )
    const clipped = new Set<HTMLElement>()
    const updateCorners = (): void => {
      const clips = new Map<HTMLElement, string>()
      for (const index of animatedIndices) {
        const parts = list.querySelectorAll<HTMLElement>(`[data-proxy-list-group="${index}"]`)
        const heading = parts[0]
        const last = parts[parts.length - 1]
        if (heading?.dataset.opening === 'true' && parts.length > 1) {
          clips.set(heading, '-14px')
        }
        if (last?.dataset.lastRow !== 'true') continue
        const bottom = last.getBoundingClientRect().bottom
        for (let i = parts.length - 1; i >= 0; i--) {
          const part = parts[i]
          const tail = Math.max(0, bottom - part.getBoundingClientRect().bottom)
          if (tail >= 14) break
          clips.set(part, `${-tail}px`)
        }
      }
      for (const part of clipped) {
        if (!clips.has(part)) {
          part.style.removeProperty('--proxy-corner-inset')
          clipped.delete(part)
        }
      }
      for (const [part, inset] of clips) {
        part.style.setProperty('--proxy-corner-inset', inset)
        clipped.add(part)
      }
    }
    updateCorners()
    frame.postRender(updateCorners, true)
    return () => {
      cancelFrame(updateCorners)
      for (const part of clipped) part.style.removeProperty('--proxy-corner-inset')
    }
  }, [openingGroups, closingGroups, visibleGroups])

  useEffect(() => {
    syncGroups(visibleGroups.map((g) => g.name))
  }, [visibleGroups, syncGroups])
  const { groupCounts, allProxies } = useMemo(() => {
    const counts: number[] = []
    const proxiesByGroup: (ControllerProxiesDetail | ControllerGroupDetail)[][] = []
    visibleGroups.forEach((group) => {
      const isGroupOpen =
        isCardMode || closingGroups.has(group.name) || (isOpenMap.get(group.name) ?? false)
      const groupSearchValue = searchValueMap.get(group.name) ?? ''
      if (isGroupOpen) {
        let groupProxies = group.all.filter(
          (proxy) => proxy && includesIgnoreCase(proxy.name, groupSearchValue)
        )
        const rowCount = Math.ceil(groupProxies.length / cols)
        counts.push(rowCount)
        if (proxyDisplayOrder === 'delay') {
          groupProxies = groupProxies.sort((a, b) => {
            if (a.history.length === 0) return -1
            if (b.history.length === 0) return 1
            if (a.history[a.history.length - 1].delay === 0) return 1
            if (b.history[b.history.length - 1].delay === 0) return -1
            return a.history[a.history.length - 1].delay - b.history[b.history.length - 1].delay
          })
        }
        if (proxyDisplayOrder === 'name') {
          groupProxies = groupProxies.sort((a, b) => a.name.localeCompare(b.name))
        }
        proxiesByGroup.push(groupProxies)
      } else {
        counts.push(0)
        proxiesByGroup.push([])
      }
    })
    return { groupCounts: counts, allProxies: proxiesByGroup }
  }, [visibleGroups, isOpenMap, searchValueMap, proxyDisplayOrder, cols, isCardMode, closingGroups])
  const rows = useMemo<ProxyListRow[]>(() => {
    return visibleGroups.flatMap((_, groupIndex) => {
      const groupRows: ProxyListRow[] = [{ type: 'group', groupIndex }]
      for (let rowIndex = 0; rowIndex < groupCounts[groupIndex]; rowIndex++) {
        groupRows.push({ type: 'proxies', groupIndex, rowIndex })
      }
      return groupRows
    })
  }, [visibleGroups, groupCounts])

  const onChangeProxy = useCallback(
    async (group: string, proxy: string): Promise<void> => {
      await mihomoChangeProxy(group, proxy)
      if (autoCloseConnection) {
        if (closeMode === 'all') {
          await mihomoCloseConnections()
        } else if (closeMode === 'group') {
          await mihomoCloseConnections(group)
        }
      }
      mutate()
    },
    [autoCloseConnection, closeMode, mutate]
  )

  const getDelayTestUrl = useCallback(
    (group?: ControllerMixedGroup): string | undefined => {
      if (delayTestUrlScope === 'global') return undefined
      return group?.testUrl
    },
    [delayTestUrlScope]
  )

  const onProxyDelay = useCallback(
    async (proxy: string, group?: ControllerMixedGroup): Promise<ControllerProxiesDelay> => {
      try {
        return await mihomoProxyDelay(proxy, getDelayTestUrl(group))
      } catch (error) {
        if (!group) throw error
        const delays = await mihomoGroupDelay(group.name, getDelayTestUrl(group))
        const delay = delays[proxy]
        if (typeof delay === 'number') {
          return { delay }
        }
        throw error
      }
    },
    [getDelayTestUrl]
  )

  const onGroupDelay = useCallback(
    async (index: number): Promise<void> => {
      const group = visibleGroups[index]
      if (!group) return
      if (allProxies[index].length === 0) {
        setIsOpen(group.name, true)
      }
      setDelaying((prev) => {
        const next = new Map(prev)
        next.set(group.name, true)
        return next
      })
      try {
        try {
          await mihomoGroupDelay(group.name, getDelayTestUrl(group))
          mutate()
        } catch {
          const proxies = allProxies[index].length > 0 ? allProxies[index] : group.all
          const result: Promise<void>[] = []
          const runningList: Promise<void>[] = []
          for (const proxy of proxies) {
            const promise = Promise.resolve().then(async () => {
              try {
                await mihomoProxyDelay(proxy.name, getDelayTestUrl(group))
              } catch {
                // ignore
              } finally {
                mutate()
              }
            })
            result.push(promise)
            const running = promise.then(() => {
              runningList.splice(runningList.indexOf(running), 1)
            })
            runningList.push(running)
            if (runningList.length >= (delayTestConcurrency || 50)) {
              await Promise.race(runningList)
            }
          }
          await Promise.all(result)
        }
      } finally {
        setDelaying((prev) => {
          const next = new Map(prev)
          next.set(group.name, false)
          return next
        })
      }
    },
    [allProxies, visibleGroups, delayTestConcurrency, mutate, getDelayTestUrl, setIsOpen]
  )

  const toggleOpen = useCallback(
    (index: number) => {
      const group = visibleGroups[index]
      if (!group) return
      const oldTimer = closingTimers.current.get(group.name)
      if (oldTimer) clearTimeout(oldTimer)
      closingTimers.current.delete(group.name)
      const closing = animateGroups && (isOpenMap.get(group.name) ?? false)
      setOpeningGroups((previous) => {
        const next = new Set(previous)
        if (animateGroups && !closing) next.add(group.name)
        else next.delete(group.name)
        return next
      })
      setClosingGroups((previous) => {
        const next = new Set(previous)
        if (closing) next.add(group.name)
        else next.delete(group.name)
        return next
      })
      if (animateGroups) {
        closingTimers.current.set(
          group.name,
          setTimeout(() => {
            closingTimers.current.delete(group.name)
            setOpeningGroups((previous) => {
              const next = new Set(previous)
              next.delete(group.name)
              return next
            })
            setClosingGroups((previous) => {
              const next = new Set(previous)
              next.delete(group.name)
              return next
            })
          }, 240)
        )
      }
      setIsOpen(group.name, !(isOpenMap.get(group.name) ?? false))
    },
    [visibleGroups, isOpenMap, setIsOpen, animateGroups]
  )

  const updateSearchValue = useCallback(
    (index: number, value: string) => {
      const group = visibleGroups[index]
      if (!group) return
      setSearchValue(group.name, value)
    },
    [visibleGroups, setSearchValue]
  )

  const scrollToCurrentProxy = useCallback(
    (targetIndex: number) => {
      const group = visibleGroups[targetIndex]
      if (!group) return

      let rowIndex = 0
      for (let i = 0; i < targetIndex; i++) {
        rowIndex += 1 + groupCounts[i]
      }
      const currentProxyIndex = allProxies[targetIndex].findIndex(
        (proxy) => proxy.name === group.now
      )
      rowIndex += 1 + Math.max(0, Math.floor(currentProxyIndex / cols))
      virtuosoRef.current?.scrollToIndex({
        index: rowIndex,
        align: 'start'
      })
    },
    [visibleGroups, groupCounts, allProxies, cols]
  )

  const handleLocateCurrentProxy = useCallback(
    (index: number) => {
      const group = visibleGroups[index]
      if (!group) return
      if (isCardMode) {
        const currentProxy = cardListRef.current?.querySelector(
          `[data-group-index="${index}"] [data-selected="true"]`
        )
        currentProxy?.scrollIntoView({ behavior: 'instant', block: 'center' })
        return
      }
      if (!(isOpenMap.get(group.name) ?? false)) {
        setPendingScrollIndex(index)
        setIsOpen(group.name, true)
        return
      }
      scrollToCurrentProxy(index)
    },
    [visibleGroups, isCardMode, isOpenMap, setIsOpen, scrollToCurrentProxy]
  )

  useEffect(() => {
    if (pendingScrollIndex === null) {
      return
    }

    const group = visibleGroups[pendingScrollIndex]
    if (!group || !(isOpenMap.get(group.name) ?? false)) {
      return
    }

    requestAnimationFrame(() => {
      scrollToCurrentProxy(pendingScrollIndex)
      setPendingScrollIndex(null)
    })
  }, [pendingScrollIndex, visibleGroups, isOpenMap, scrollToCurrentProxy])

  useLayoutEffect(() => {
    if (proxyCols !== 'auto') {
      setCols(parseInt(proxyCols))
      return
    }
    setCols(calcAutoProxyCols())
    const handleResize = (): void => {
      setCols(calcAutoProxyCols())
    }
    window.addEventListener('resize', handleResize)
    return (): void => {
      window.removeEventListener('resize', handleResize)
    }
  }, [proxyCols])

  useEffect(() => {
    let cancelled = false

    visibleGroups.forEach((group) => {
      if (!group.icon || !group.icon.startsWith('http') || localStorage.getItem(group.icon)) return
      getImageDataURL(group.icon).then((dataURL) => {
        if (cancelled) return
        localStorage.setItem(group.icon!, dataURL)
        setIconCacheVersion((version) => version + 1)
      })
    })

    return (): void => {
      cancelled = true
    }
  }, [visibleGroups])

  const getGroupIconSrc = useCallback(
    (icon: string) => {
      if (icon.startsWith('<svg')) {
        return `data:image/svg+xml;utf8,${icon}`
      }
      return localStorage.getItem(icon) || icon
    },
    [iconCacheVersion]
  )

  const groupContent = useCallback(
    (index: number) => {
      const group = visibleGroups[index]
      const isGroupOpen = group ? (isOpenMap.get(group.name) ?? false) : false
      const groupSearchValue = group ? (searchValueMap.get(group.name) ?? '') : ''
      const isGroupDelaying = group ? (delaying.get(group.name) ?? false) : false
      const groupTypeName = group ? getGroupTypeName(group.type) : ''
      return group ? (
        <div className="w-full pt-2 px-2">
          <Card
            as="div"
            isPressable
            disableRipple
            fullWidth
            onPress={(event) => {
              if (animateGroups && isGroupOpen && event.pointerType === 'mouse') {
                setHoverSuppressedGroup(group.name)
              }
              toggleOpen(index)
            }}
            onMouseLeave={() => {
              if (hoverSuppressedGroup === group.name) setHoverSuppressedGroup(undefined)
            }}
            onPressChange={(pressed) => setPressedGroup(pressed ? group.name : undefined)}
            className="proxy-group-card proxy-group-panel"
            shadow="none"
            aria-expanded={isGroupOpen}
            data-has-rows={groupCounts[index] > 0}
            data-opening={openingGroups.has(group.name)}
            data-hover-suppressed={hoverSuppressedGroup === group.name}
            data-proxy-list-group={index}
          >
            <CardBody className="w-full px-3 py-[5px]">
              <div className="proxy-list-heading flex min-h-10 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center">
                  {group.icon ? (
                    <img
                      alt=""
                      draggable={false}
                      className="mr-2.5 h-6 w-6 shrink-0 rounded-small object-contain"
                      src={getGroupIconSrc(group.icon)}
                    />
                  ) : null}
                  <div
                    className={`flex min-w-0 flex-col ${groupDisplayLayout === 'double' ? '' : 'justify-center'}`}
                  >
                    <div className="truncate text-base leading-snug">
                      <span className="flag-emoji font-semibold" title={group.name}>
                        {group.name}
                      </span>
                      {groupDisplayLayout === 'single' && (
                        <>
                          <div
                            title={groupTypeName}
                            className="inline ml-2 text-sm text-foreground-500"
                          >
                            {groupTypeName}
                          </div>
                          <div className="inline flag-emoji ml-2 border-s border-divider ps-2 text-sm text-foreground-500">
                            {group.now}
                          </div>
                        </>
                      )}
                    </div>
                    {groupDisplayLayout === 'double' && (
                      <div className="truncate text-[11px] leading-tight text-foreground-500">
                        <span>{groupTypeName}</span>
                        <span className="flag-emoji ml-1 inline-block">{group.now}</span>
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center">
                  <div className="flex items-center" onClick={(e) => e.stopPropagation()}>
                    <Chip size="sm" className="my-1 mr-2">
                      {group.all.length}
                    </Chip>
                    <CollapseInput
                      title={t('搜索节点')}
                      value={groupSearchValue}
                      onValueChange={(v) => updateSearchValue(index, v)}
                    />
                    <Button
                      title={t('定位到当前节点')}
                      variant="light"
                      size="sm"
                      isIconOnly
                      onPress={() => handleLocateCurrentProxy(index)}
                    >
                      <FaLocationCrosshairs className="text-lg text-foreground-500" />
                    </Button>
                    <Button
                      title={t('延迟测试')}
                      variant="light"
                      isLoading={isGroupDelaying}
                      size="sm"
                      isIconOnly
                      onPress={() => onGroupDelay(index)}
                    >
                      <MdOutlineSpeed className="text-lg text-foreground-500" />
                    </Button>
                  </div>
                  <IoIosArrowBack
                    className={`ml-2 size-4 shrink-0 text-foreground-500 ${animateGroups ? 'transition-transform duration-200' : ''} ${isGroupOpen ? '-rotate-90' : ''}`}
                  />
                </div>
              </div>
            </CardBody>
          </Card>
        </div>
      ) : (
        <div>Never See This</div>
      )
    },
    [
      visibleGroups,
      groupCounts,
      animateGroups,
      openingGroups,
      hoverSuppressedGroup,
      isOpenMap,
      searchValueMap,
      groupDisplayLayout,
      delaying,
      getGroupIconSrc,
      toggleOpen,
      updateSearchValue,
      handleLocateCurrentProxy,
      onGroupDelay
    ]
  )

  const rowContent = useCallback(
    (_index: number, row: ProxyListRow) => {
      if (row.type === 'group') {
        return groupContent(row.groupIndex)
      }
      const { groupIndex, rowIndex } = row
      const isClosing = closingGroups.has(visibleGroups[groupIndex].name)
      return allProxies[groupIndex] ? (
        <motion.div
          className="proxy-expansion-row mx-2 grid overflow-hidden"
          data-last-row={rowIndex === groupCounts[groupIndex] - 1}
          data-proxy-list-group={groupIndex}
          data-pressed={pressedGroup === visibleGroups[groupIndex].name}
          initial={
            animateGroups && openingGroups.has(visibleGroups[groupIndex].name)
              ? { gridTemplateRows: '0fr', '--proxy-row-opacity': 0 }
              : false
          }
          animate={{
            gridTemplateRows: isClosing ? '0fr' : '1fr',
            '--proxy-row-opacity': isClosing ? 0 : 1
          }}
          transition={{ duration: animateGroups ? 0.2 : 0, ease: 'easeOut' }}
          inert={isClosing}
        >
          <div className="min-h-0 overflow-hidden">
            <div
              style={
                proxyCols !== 'auto'
                  ? { gridTemplateColumns: `repeat(${proxyCols}, minmax(0, 1fr))` }
                  : {}
              }
              className={`proxy-expansion-panel grid gap-2 px-3 pb-2 ${proxyCols === 'auto' ? 'sm:grid-cols-2 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5' : ''}`}
            >
              {Array.from({ length: cols }).map((_, columnIndex) => {
                const proxy = allProxies[groupIndex][rowIndex * cols + columnIndex]
                if (!proxy) return null
                const isSelected = proxy.name === visibleGroups[groupIndex].now
                return (
                  <ProxyItem
                    key={proxy.name}
                    mutateProxies={mutate}
                    onProxyDelay={onProxyDelay}
                    onSelect={onChangeProxy}
                    proxy={proxy}
                    group={visibleGroups[groupIndex]}
                    proxyDisplayLayout={proxyDisplayLayout}
                    selected={isSelected}
                  />
                )
              })}
            </div>
          </div>
        </motion.div>
      ) : (
        <div>Never See This</div>
      )
    },
    [
      allProxies,
      groupCounts,
      groupContent,
      proxyCols,
      cols,
      mutate,
      onProxyDelay,
      onChangeProxy,
      visibleGroups,
      proxyDisplayLayout,
      closingGroups,
      openingGroups,
      pressedGroup,
      animateGroups
    ]
  )

  const cardContent = useMemo(
    () => (
      <div ref={cardListRef} className="proxy-group-card-list grid gap-2 p-2">
        {visibleGroups.map((group, groupIndex) => {
          const groupSearchValue = searchValueMap.get(group.name) ?? ''
          const isGroupDelaying = delaying.get(group.name) ?? false
          const proxies = allProxies[groupIndex] ?? []

          return (
            <Card
              key={group.name}
              data-group-index={groupIndex}
              className="proxy-group-panel"
              shadow="none"
            >
              <CardBody className="px-3 pt-0 pb-2.5">
                <div className="proxy-list-heading flex min-h-[50px] items-center justify-between gap-2 py-[5px]">
                  <div className="flex min-w-0 items-center">
                    {group.icon ? (
                      <img
                        alt=""
                        draggable={false}
                        className="mr-2.5 h-6 w-6 shrink-0 rounded-small object-contain"
                        src={getGroupIconSrc(group.icon)}
                      />
                    ) : null}
                    <div
                      className={`flex min-w-0 flex-col ${groupDisplayLayout === 'double' ? '' : 'justify-center'}`}
                    >
                      <div className="truncate text-base leading-snug">
                        <span className="flag-emoji font-semibold" title={group.name}>
                          {group.name}
                        </span>
                        {groupDisplayLayout === 'single' && (
                          <>
                            <span
                              className="ml-2 text-sm text-foreground-500"
                              title={getGroupTypeName(group.type)}
                            >
                              {getGroupTypeName(group.type)}
                            </span>
                            <span className="flag-emoji ml-2 border-s border-divider ps-2 text-sm text-foreground-500">
                              {group.now}
                            </span>
                          </>
                        )}
                      </div>
                      {groupDisplayLayout === 'double' && (
                        <div className="overflow-hidden text-ellipsis whitespace-nowrap text-[11px] leading-tight text-foreground-500">
                          <span>{getGroupTypeName(group.type)}</span>
                          <span className="flag-emoji ml-1 inline-block">{group.now}</span>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center pe-6">
                    <Chip size="sm" className="my-1 mr-2">
                      {group.all.length}
                    </Chip>
                    <CollapseInput
                      title={t('搜索节点')}
                      value={groupSearchValue}
                      onValueChange={(value) => updateSearchValue(groupIndex, value)}
                    />
                    <Button
                      title={t('定位到当前节点')}
                      variant="light"
                      size="sm"
                      isIconOnly
                      onPress={() => handleLocateCurrentProxy(groupIndex)}
                    >
                      <FaLocationCrosshairs className="text-lg text-foreground-500" />
                    </Button>
                    <Button
                      title={t('延迟测试')}
                      variant="light"
                      isLoading={isGroupDelaying}
                      size="sm"
                      isIconOnly
                      onPress={() => onGroupDelay(groupIndex)}
                    >
                      <MdOutlineSpeed className="text-lg text-foreground-500" />
                    </Button>
                  </div>
                </div>
                {proxies.length > 0 ? (
                  <div
                    style={
                      proxyCols !== 'auto'
                        ? { gridTemplateColumns: `repeat(${proxyCols}, minmax(0, 1fr))` }
                        : {}
                    }
                    className={`grid gap-2 ${proxyCols === 'auto' ? 'sm:grid-cols-2 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5' : ''}`}
                  >
                    {proxies.map((proxy) => {
                      const isSelected = proxy.name === group.now
                      return (
                        <div key={proxy.name} data-selected={isSelected} className="h-full">
                          <ProxyItem
                            mutateProxies={mutate}
                            onProxyDelay={onProxyDelay}
                            onSelect={onChangeProxy}
                            proxy={proxy}
                            group={group}
                            proxyDisplayLayout={proxyDisplayLayout}
                            selected={isSelected}
                          />
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="flex h-16 items-center justify-center text-sm text-foreground-400">
                    {t('没有匹配的代理节点')}
                  </div>
                )}
              </CardBody>
            </Card>
          )
        })}
      </div>
    ),
    [
      visibleGroups,
      searchValueMap,
      delaying,
      allProxies,
      getGroupIconSrc,
      groupDisplayLayout,
      updateSearchValue,
      handleLocateCurrentProxy,
      onGroupDelay,
      proxyCols,
      mutate,
      onProxyDelay,
      onChangeProxy,
      proxyDisplayLayout
    ]
  )

  return (
    <BasePage
      title={t('代理组')}
      contentClassName={!isCardMode ? 'overflow-y-hidden' : undefined}
      header={
        <>
          <Button
            size="sm"
            isIconOnly
            variant="light"
            color={showHiddenProxyGroups ? 'primary' : 'default'}
            className="app-nodrag"
            title={showHiddenProxyGroups ? t('隐藏已隐藏的代理组') : t('显示隐藏代理组')}
            aria-label={showHiddenProxyGroups ? t('隐藏已隐藏的代理组') : t('显示隐藏代理组')}
            onPress={() => {
              void patchAppConfig({ showHiddenProxyGroups: !showHiddenProxyGroups })
            }}
          >
            {showHiddenProxyGroups ? (
              <MdVisibility className="text-lg" />
            ) : (
              <MdVisibilityOff className="text-lg" />
            )}
          </Button>
          <Button
            size="sm"
            isIconOnly
            variant="light"
            className="app-nodrag"
            title={t('代理组设置')}
            onPress={() => setIsSettingModalOpen(true)}
          >
            <MdTune className="text-lg" />
          </Button>
        </>
      }
    >
      {isSettingModalOpen && <ProxySettingModal onClose={() => setIsSettingModalOpen(false)} />}
      {mode === 'direct' ? (
        <div className="h-full w-full flex justify-center items-center">
          <div className="flex flex-col items-center">
            <MdDoubleArrow className="text-foreground-500 text-[100px]" />
            <h2 className="text-foreground-500 text-[20px]">{t('直连模式')}</h2>
          </div>
        </div>
      ) : isCardMode ? (
        cardContent
      ) : (
        <div ref={listRef} className="h-full min-h-0">
          <Virtuoso
            ref={virtuosoRef}
            components={{ Footer: ProxyListFooter }}
            skipAnimationFrameInResizeObserver
            style={{ overflowAnchor: 'none' }}
            increaseViewportBy={{ top: 300, bottom: 300 }}
            data={rows}
            computeItemKey={(_, row) =>
              row.type === 'group'
                ? `group-${visibleGroups[row.groupIndex]?.name ?? row.groupIndex}`
                : `proxies-${visibleGroups[row.groupIndex]?.name ?? row.groupIndex}-${row.rowIndex}`
            }
            itemContent={rowContent}
          />
        </div>
      )}
    </BasePage>
  )
}

export default Proxies
