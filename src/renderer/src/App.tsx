import { t } from '../../shared/i18n'
import { useTheme } from 'next-themes'
import { useEffect, useMemo, useRef, useState } from 'react'
import { NavigateFunction, useLocation, useNavigate, useRoutes } from 'react-router-dom'
import OutboundModeSwitcher from '@renderer/components/sider/outbound-mode-switcher'
import { restrictCardDrag } from '@renderer/components/sider/restrict-card-drag'
import {
  sidebarGridSortingStrategy,
  visibleCardOrder
} from '@renderer/components/sider/card-sorting'
import SysproxySwitcher from '@renderer/components/sider/sysproxy-switcher'
import TunSwitcher from '@renderer/components/sider/tun-switcher'
import { Button, Divider } from '@renderer/components/ui'
import { IoSettings } from 'react-icons/io5'
import routes from '@renderer/routes'
import {
  DndContext,
  closestCorners,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent
} from '@dnd-kit/core'
import { SortableContext } from '@dnd-kit/sortable'
import ProfileCard from '@renderer/components/sider/profile-card'
import ProxyCard from '@renderer/components/sider/proxy-card'
import RuleCard from '@renderer/components/sider/rule-card'
import DNSCard from '@renderer/components/sider/dns-card'
import SniffCard from '@renderer/components/sider/sniff-card'
import OverrideCard from '@renderer/components/sider/override-card'
import ConnCard from '@renderer/components/sider/conn-card'
import { McpCard, TrafficCard } from '@renderer/components/sider/navigation-card'
import LogCard from '@renderer/components/sider/log-card'
import MihomoCoreCard from '@renderer/components/sider/mihomo-core-card'
import ResourceCard from '@renderer/components/sider/resource-card'
import UpdaterButton from '@renderer/components/updater/updater-button'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { checkUpdate, setNativeTheme, setTitleBarOverlay } from '@renderer/utils/ipc'
import { platform } from '@renderer/utils/init'
import { TitleBarOverlayOptions } from 'electron'
import SubStoreCard from '@renderer/components/sider/substore-card'
import useSWR from 'swr'
import ConfirmModal from '@renderer/components/base/base-confirm'
import { notify } from '@renderer/utils/notification'
import appIcon from '@renderer/assets/app-icon.png'
import { useSidebarExpansion } from '@renderer/hooks/use-sidebar-expansion'
import SidebarNavButton, {
  SidebarExpandedContext
} from '@renderer/components/sider/sidebar-nav-button'

let navigate: NavigateFunction

const interactiveSelector = 'button:not(.pointer-events-none), [role="switch"]'

const defaultSiderOrder = [
  'sysproxy',
  'tun',
  'dns',
  'sniff',
  'proxy',
  'connection',
  'profile',
  'traffic',
  'mihomo',
  'rule',
  'resource',
  'override',
  'log',
  'substore',
  'mcp'
]

const siderCardRouteMap = {
  'sysproxy-card': '/sysproxy',
  'tun-card': '/tun',
  'profile-card': '/profiles',
  'proxy-card': '/proxies',
  'mihomo-core-card': '/mihomo',
  'conn-card': '/connections',
  'traffic-card': '/traffic',
  'mcp-card': '/mcp',
  'dns-card': '/dns',
  'sniff-card': '/sniffer',
  'log-card': '/logs',
  'rule-card': '/rules',
  'resource-card': '/resources',
  'override-card': '/override',
  'substore-card': '/substore'
} as const
const siderCardSelector = Object.keys(siderCardRouteMap)
  .map((className) => `.${className}`)
  .join(', ')

const titleBarOverlayColors = {
  dark: {
    color: '#18181b',
    symbolColor: '#f5f5f5'
  },
  light: {
    color: '#f7f7f7',
    symbolColor: '#171717'
  }
}

const App: React.FC = () => {
  const { appConfig, patchAppConfig } = useAppConfig()
  const {
    appTheme = 'system',
    useWindowFrame = false,
    siderWidth = 250,
    siderOrder,
    autoCheckUpdate,
    updateChannel = 'stable',
    disableAnimation = false
  } = appConfig || {}
  useEffect(() => {
    document.documentElement.classList.toggle('app-motion-disabled', disableAnimation)
    return () => document.documentElement.classList.remove('app-motion-disabled')
  }, [disableAnimation])
  const siderOrderArray = useMemo(() => {
    if (!siderOrder) return defaultSiderOrder
    if (siderOrder.length === 0) return siderOrder
    const missing = ['traffic', 'mcp'].filter((id) => !siderOrder.includes(id))
    return missing.length ? [...siderOrder, ...missing] : siderOrder
  }, [siderOrder])
  const narrowWidth = platform === 'darwin' ? 78 : 60
  const [order, setOrder] = useState(siderOrderArray)
  const visibleOrder = useMemo(() => visibleCardOrder(order, appConfig), [order, appConfig])
  const [siderWidthValue, setSiderWidthValue] = useState(Math.max(siderWidth, narrowWidth))
  const siderWidthValueRef = useRef(siderWidthValue)
  const [resizing, setResizing] = useState(false)
  const {
    expanded: sidebarExpanded,
    scheduleExpansion,
    expandImmediately,
    collapse: collapseSidebar
  } = useSidebarExpansion(siderWidthValue === narrowWidth && !resizing)
  const resizingRef = useRef(resizing)
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8
      }
    })
  )
  const { setTheme, systemTheme } = useTheme()
  navigate = useNavigate()
  const location = useLocation()
  const page = useRoutes(routes)
  const getResolvedAppTheme = (): 'light' | 'dark' => {
    if (appTheme === 'dark' || appTheme === 'light') {
      return appTheme
    }
    if (systemTheme === 'dark' || systemTheme === 'light') {
      return systemTheme
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  const setTitlebar = (): void => {
    if (!useWindowFrame && platform !== 'darwin') {
      const options = { height: 48 } as TitleBarOverlayOptions
      try {
        const colors = titleBarOverlayColors[getResolvedAppTheme()]
        options.color = window.api.nativeBackdropEnabled ? '#00000000' : colors.color
        options.symbolColor = colors.symbolColor
        setTitleBarOverlay(options)
      } catch {
        // ignore
      }
    }
  }
  const { data: latest } = useSWR(
    autoCheckUpdate ? ['checkUpdate', updateChannel] : undefined,
    autoCheckUpdate ? checkUpdate : (): undefined => {},
    {
      refreshInterval: 1000 * 60 * 10
    }
  )

  useEffect(() => {
    setOrder(siderOrderArray)
    setSiderWidthValue(Math.max(siderWidth, narrowWidth))
  }, [siderOrderArray, siderWidth, narrowWidth])

  useEffect(() => {
    siderWidthValueRef.current = siderWidthValue
    resizingRef.current = resizing
  }, [siderWidthValue, resizing])

  useEffect(() => {
    const tourShown = window.localStorage.getItem('tourShown')
    if (!tourShown) {
      window.localStorage.setItem('tourShown', 'true')
      import('@renderer/utils/driver').then(({ startTour }) => {
        startTour(navigate)
      })
    }
  }, [])

  useEffect(() => {
    setNativeTheme(appTheme)
    setTheme(appTheme)
    setTitlebar()
  }, [appTheme, systemTheme])

  useEffect(() => {
    window.addEventListener('mouseup', onResizeEnd)
    return (): void => window.removeEventListener('mouseup', onResizeEnd)
  }, [])

  const onResizeEnd = (): void => {
    if (resizingRef.current) {
      setResizing(false)
      patchAppConfig({ siderWidth: siderWidthValueRef.current })
    }
  }

  const onDragEnd = async (event: DragEndEvent): Promise<void> => {
    const { active, over } = event
    if (over && active.id !== over.id) {
      const newOrder = order.slice()
      const activeIndex = newOrder.indexOf(active.id as string)
      const overIndex = newOrder.indexOf(over.id as string)
      newOrder.splice(activeIndex, 1)
      newOrder.splice(overIndex, 0, active.id as string)
      setOrder(newOrder)
      await patchAppConfig({ siderOrder: newOrder })
    }
  }

  const onSiderClickCapture = (event: React.MouseEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement
    if (target.closest(interactiveSelector)) return

    const clickedCard = target.closest(siderCardSelector)
    if (!clickedCard) return

    const route = Object.entries(siderCardRouteMap).find(([className]) =>
      clickedCard.classList.contains(className)
    )?.[1]
    if (route) navigate(route)
  }

  const componentMap = {
    sysproxy: SysproxySwitcher,
    tun: TunSwitcher,
    profile: ProfileCard,
    proxy: ProxyCard,
    mihomo: MihomoCoreCard,
    connection: ConnCard,
    traffic: TrafficCard,
    mcp: McpCard,
    dns: DNSCard,
    sniff: SniffCard,
    log: LogCard,
    rule: RuleCard,
    resource: ResourceCard,
    override: OverrideCard,
    substore: SubStoreCard
  }

  const [showQuitConfirm, setShowQuitConfirm] = useState(false)
  const [showProfileInstallConfirm, setShowProfileInstallConfirm] = useState(false)
  const [showOverrideInstallConfirm, setShowOverrideInstallConfirm] = useState(false)
  const [profileInstallData, setProfileInstallData] = useState<{
    url: string
    name?: string | null
  }>()
  const [overrideInstallData, setOverrideInstallData] = useState<{
    url: string
    name?: string | null
  }>()

  useEffect(() => {
    const handleShowQuitConfirm = (): void => {
      setShowQuitConfirm(true)
    }
    const handleShowProfileInstallConfirm = (
      _event: unknown,
      data: { url: string; name?: string | null }
    ): void => {
      setProfileInstallData(data)
      setShowProfileInstallConfirm(true)
    }
    const handleShowOverrideInstallConfirm = (
      _event: unknown,
      data: { url: string; name?: string | null }
    ): void => {
      setOverrideInstallData(data)
      setShowOverrideInstallConfirm(true)
    }
    const handleTunStartFailed = (): void => {
      notify(t('TUN 启动失败'), {
        body: t('TUN 启动失败，已自动禁用。如需使用请授予内核权限。'),
        variant: 'danger'
      })
    }

    const unsubShowQuitConfirm = window.electron.ipcRenderer.on(
      'show-quit-confirm',
      handleShowQuitConfirm
    )
    const unsubShowProfileInstallConfirm = window.electron.ipcRenderer.on(
      'show-profile-install-confirm',
      handleShowProfileInstallConfirm
    )
    const unsubShowOverrideInstallConfirm = window.electron.ipcRenderer.on(
      'show-override-install-confirm',
      handleShowOverrideInstallConfirm
    )
    const unsubTunStartFailed = window.electron.ipcRenderer.on(
      'tunStartFailed',
      handleTunStartFailed
    )

    return (): void => {
      unsubShowQuitConfirm()
      unsubShowProfileInstallConfirm()
      unsubShowOverrideInstallConfirm()
      unsubTunStartFailed()
    }
  }, [])

  const handleQuitConfirm = (confirmed: boolean): void => {
    setShowQuitConfirm(false)
    window.electron.ipcRenderer.send('quit-confirm-result', confirmed)
  }

  const handleProfileInstallConfirm = (confirmed: boolean): void => {
    setShowProfileInstallConfirm(false)
    window.electron.ipcRenderer.send('profile-install-confirm-result', confirmed)
  }

  const handleOverrideInstallConfirm = (confirmed: boolean): void => {
    setShowOverrideInstallConfirm(false)
    window.electron.ipcRenderer.send('override-install-confirm-result', confirmed)
  }

  return (
    <div
      onMouseMove={(e) => {
        if (!resizing) return
        if (e.clientX <= 150) {
          setSiderWidthValue(narrowWidth)
        } else if (e.clientX <= 250) {
          setSiderWidthValue(250)
        } else if (e.clientX >= 400) {
          setSiderWidthValue(400)
        } else {
          setSiderWidthValue(e.clientX)
        }
      }}
      className={`app-shell w-full h-screen flex ${resizing ? 'cursor-ew-resize' : ''}`}
    >
      {showQuitConfirm && (
        <ConfirmModal
          title={t('确定要退出 Perzike 吗？')}
          description={
            <div>
              <p></p>
              <p className="text-sm text-gray-500 mt-2">{t('退出后代理功能将停止工作')}</p>
              <p className="text-sm text-gray-400 mt-1">
                {t('快按两次或长按')} {platform === 'darwin' ? '⌘Q' : 'Ctrl+Q'} {t('可直接退出')}
              </p>
            </div>
          }
          confirmText={t('退出')}
          cancelText={t('取消')}
          onChange={(open) => {
            if (!open) {
              handleQuitConfirm(false)
            }
          }}
          onConfirm={() => handleQuitConfirm(true)}
        />
      )}
      {showProfileInstallConfirm && profileInstallData && (
        <ConfirmModal
          title={t('确定要导入订阅配置吗？')}
          description={
            <div>
              <p className="text-sm text-gray-600 mb-2">
                {t('名称：')}
                {profileInstallData.name || t('未命名')}
              </p>
              <p className="text-sm text-gray-600 mb-2">
                {t('链接：')}
                {profileInstallData.url}
              </p>
              <p className="text-sm text-orange-500 mt-2">
                {t('请确保订阅配置来源可信，恶意配置可能影响您的网络安全')}
              </p>
            </div>
          }
          confirmText={t('导入')}
          cancelText={t('取消')}
          onChange={(open) => {
            if (!open) {
              handleProfileInstallConfirm(false)
            }
          }}
          onConfirm={() => handleProfileInstallConfirm(true)}
          className="w-125"
        />
      )}
      {showOverrideInstallConfirm && overrideInstallData && (
        <ConfirmModal
          title={t('确定要导入覆写文件吗？')}
          description={
            <div>
              <p className="text-sm text-gray-600 mb-2">
                {t('名称：')}
                {overrideInstallData.name || t('未命名')}
              </p>
              <p className="text-sm text-gray-600 mb-2">
                {t('链接：')}
                {overrideInstallData.url}
              </p>
              <p className="text-sm text-orange-500 mt-2">
                {t('请确保覆写文件来源可信，恶意覆写文件可能影响您的网络安全')}
              </p>
            </div>
          }
          confirmText={t('导入')}
          cancelText={t('取消')}
          onChange={(open) => {
            if (!open) {
              handleOverrideInstallConfirm(false)
            }
          }}
          onConfirm={() => handleOverrideInstallConfirm(true)}
        />
      )}
      {siderWidthValue === narrowWidth ? (
        <div style={{ width: `${narrowWidth}px` }} className="relative z-[60] h-full shrink-0">
          <SidebarExpandedContext.Provider value={sidebarExpanded}>
            <div
              style={{ '--sidebar-compact-width': `${narrowWidth}px` } as React.CSSProperties}
              className="side app-sidebar app-sidebar-compact absolute inset-y-0 left-0 z-50 flex flex-col"
              data-expanded={sidebarExpanded}
              onMouseEnter={scheduleExpansion}
              onMouseLeave={collapseSidebar}
              onFocusCapture={(event) => {
                if (event.target.matches(':focus-visible')) expandImmediately()
              }}
              onBlurCapture={(event) => {
                if (
                  !event.currentTarget.contains(event.relatedTarget) &&
                  !event.currentTarget.matches(':hover')
                )
                  collapseSidebar()
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') collapseSidebar()
              }}
            >
              <div className="app-drag flex justify-center items-center z-40 bg-transparent h-11.25">
                {platform === 'win32' && (
                  <div className="app-sidebar-compact-brand flex items-center">
                    <img
                      className="app-brand-mark shrink-0"
                      src={appIcon}
                      alt="Perzike"
                      draggable={false}
                    />
                    <span className="app-sidebar-nav-label text-lg font-semibold select-none">
                      Perzike
                    </span>
                  </div>
                )}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto no-scrollbar">
                <div className="app-sidebar-compact-nav w-full flex flex-col gap-2">
                  {visibleOrder.map((key: string) => {
                    const Component = componentMap[key]
                    if (!Component) return null
                    return <Component key={key} iconOnly={true} />
                  })}
                </div>
              </div>
              <div className="app-sidebar-compact-footer p-2 shrink-0 flex flex-col items-center space-y-2">
                {latest && latest.version && <UpdaterButton iconOnly={true} latest={latest} />}
                <OutboundModeSwitcher iconOnly />
                <SidebarNavButton
                  label={t('设置')}
                  className="app-nodrag"
                  color={location.pathname.includes('/settings') ? 'primary' : 'default'}
                  variant={location.pathname.includes('/settings') ? 'solid' : 'light'}
                  onPress={() => navigate('/settings')}
                >
                  <IoSettings className="text-[20px]" />
                </SidebarNavButton>
              </div>
            </div>
          </SidebarExpandedContext.Provider>
        </div>
      ) : (
        <div
          style={{ width: `${siderWidthValue}px` }}
          className="side app-sidebar h-full flex flex-col overflow-hidden"
        >
          <div
            className={`app-drag shrink-0 z-40 h-[var(--app-titlebar-height)] ${disableAnimation ? 'bg-background/95 backdrop-blur-sm' : 'bg-transparent backdrop-blur'}`}
          >
            <div
              className={`flex h-full translate-y-[3px] items-center px-2 ${platform === 'win32' ? 'justify-between' : 'justify-end gap-2'} ${!useWindowFrame && platform === 'darwin' ? 'ml-15' : ''}`}
            >
              {platform === 'win32' && (
                <div className="app-brand flex ml-1 items-center gap-2">
                  <img className="app-brand-mark" src={appIcon} alt="" />
                  <div className="app-brand-copy">
                    <h3 className="text-lg font-semibold leading-5">Perzike</h3>
                  </div>
                </div>
              )}
              {latest && latest.version && <UpdaterButton latest={latest} />}
              <Button
                size="sm"
                className="app-nodrag"
                isIconOnly
                color={location.pathname.includes('/settings') ? 'primary' : 'default'}
                variant={location.pathname.includes('/settings') ? 'solid' : 'light'}
                onPress={() => {
                  navigate('/settings')
                }}
              >
                <IoSettings className="text-[20px]" />
              </Button>
            </div>
          </div>
          <div className="shrink-0 mt-2 mx-2">
            <OutboundModeSwitcher />
          </div>
          <div className="app-sidebar-cards min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain no-scrollbar">
            <DndContext
              sensors={sensors}
              modifiers={[restrictCardDrag]}
              collisionDetection={closestCorners}
              onDragEnd={onDragEnd}
            >
              <div
                className="app-sidebar-grid grid grid-cols-2 gap-2 m-2"
                onClickCapture={onSiderClickCapture}
              >
                <SortableContext items={visibleOrder} strategy={sidebarGridSortingStrategy}>
                  {visibleOrder.map((key: string) => {
                    const Component = componentMap[key]
                    if (!Component) return null
                    return <Component key={key} />
                  })}
                </SortableContext>
              </div>
            </DndContext>
          </div>
        </div>
      )}

      <div
        onMouseDown={() => {
          setResizing(true)
        }}
        style={{
          position: 'fixed',
          zIndex: 50,
          left: `${siderWidthValue - 2}px`,
          width: '5px',
          height: '100vh',
          cursor: 'ew-resize'
        }}
        className="app-sidebar-resize-handle"
        data-resizing={resizing}
      />
      <Divider orientation="vertical" className="app-sidebar-divider" />
      <div
        style={{ width: `calc(100% - ${siderWidthValue + 1}px)` }}
        className="main app-main relative z-0 isolate grow h-full overflow-hidden"
      >
        {page}
      </div>
    </div>
  )
}

export default App
