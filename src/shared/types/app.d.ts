type McpToolGroup =
  | 'basic'
  | 'network'
  | 'rules'
  | 'traffic'
  | 'subscriptions'
  | 'config'
  | 'management'

interface McpPermissions {
  allowAutomation: boolean
  allowPerformance: boolean
  allowDeviceEdit: boolean
  allowHistory: boolean
  allowCapture: boolean
  allowSecurity: boolean
  allowDelayTest: boolean
  allowNetworkTest: boolean
  allowDiagnostics: boolean
  allowConfigRead: boolean
  allowRuntime: boolean
  allowMaintenance: boolean
  allowUpdates: boolean
  allowPolicies: boolean
  allowCore: boolean
  allowProfileSwitch: boolean
  allowProxySwitch: boolean
  allowBandwidth: boolean
  allowConfigEdit: boolean
  allowRollback: boolean
  allowOverrides: boolean
}

interface McpToolSelection {
  disabledTools?: string[]
  favoriteTools?: string[]
}
interface McpClient extends McpToolSelection {
  toolGroups?: McpToolGroup[]
  id: string
  name: string
  expiresAt?: number
  remote: boolean
  permissions: McpPermissions
}

interface McpRemote {
  enabled: boolean
  address: string
  certificate: string
  privateKey: string
}

interface McpSettings extends McpPermissions, McpToolSelection {
  performanceRetentionDays?: number
  toolGroups?: McpToolGroup[]
  trafficRetentionDays?: number
  enabled: boolean
  port: number
  clients: McpClient[]
  remote: McpRemote
  remoteRunning: boolean
  hasKey: boolean
  running: boolean
}

type McpSettingsUpdate = Partial<
  Omit<McpSettings, keyof McpPermissions | 'hasKey' | 'running' | 'remoteRunning' | 'clients'>
> & {
  key?: string
  clients?: (McpClient & { key?: string })[]
}

interface AppVersion {
  version: string
  changelog: string
}

type AppNotificationMode = 'system' | 'toast'
type AppNotificationVariant = 'default' | 'accent' | 'success' | 'warning' | 'danger'

interface AppNotificationPayload {
  id?: string
  title: string
  body?: string
  persistent?: boolean
  url?: string
  variant?: AppNotificationVariant
}

interface ISysProxyConfig {
  enable: boolean
  host?: string
  mode?: SysProxyMode
  bypass?: string[]
  pacScript?: string
  settingMode?: 'exec' | 'service'
}

interface IHost {
  domain: string
  value: string | string[]
}

interface AppConfig {
  updateChannel: 'stable' | 'beta'
  notificationMode?: AppNotificationMode
  core: 'mihomo' | 'mihomo-alpha' | 'system'
  systemCorePath?: string
  corePermissionMode?: 'elevated' | 'service'
  serviceAuthKey?: string
  disableLoopbackDetector: boolean
  disableEmbedCA: boolean
  disableSystemCA: boolean
  disableNftables: boolean
  safePaths: string[]
  proxyDisplayOrder: 'default' | 'delay' | 'name'
  proxyGroupDisplayMode: 'list' | 'card'
  proxyDisplayLayout: 'hidden' | 'single' | 'double'
  groupDisplayLayout: 'hidden' | 'single' | 'double'
  profileDisplayDate?: 'expire' | 'update'
  envType?: ('bash' | 'fish' | 'cmd' | 'powershell' | 'nushell')[]
  proxyCols: 'auto' | '1' | '2' | '3' | '4'
  connectionDirection: 'asc' | 'desc'
  connectionOrderBy: 'time' | 'upload' | 'download' | 'uploadSpeed' | 'downloadSpeed' | 'process'
  connectionInterval?: number
  spinFloatingIcon?: boolean
  disableTray?: boolean
  showFloatingWindow?: boolean
  connectionCardStatus?: CardStatus
  trafficCardStatus?: CardStatus
  dnsCardStatus?: CardStatus
  logCardStatus?: CardStatus
  pauseSSID?: string[]
  mihomoCoreCardStatus?: CardStatus
  overrideCardStatus?: CardStatus
  profileCardStatus?: CardStatus
  proxyCardStatus?: CardStatus
  resourceCardStatus?: CardStatus
  ruleCardStatus?: CardStatus
  sniffCardStatus?: CardStatus
  substoreCardStatus?: CardStatus
  sysproxyCardStatus?: CardStatus
  tunCardStatus?: CardStatus
  githubToken?: string
  useSubStore: boolean
  subStoreHost?: string
  subStoreBackendSyncCron?: string
  subStoreBackendDownloadCron?: string
  subStoreBackendUploadCron?: string
  autoLightweight?: boolean
  autoLightweightDelay?: number
  autoLightweightMode?: 'core' | 'tray'
  coreStartupMode?: 'post-up' | 'log'
  useCustomSubStore?: boolean
  useProxyInSubStore?: boolean
  mihomoCpuPriority?: Priority
  customSubStoreUrl?: string
  diffWorkDir?: boolean
  autoSetDNSMode?: 'none' | 'exec' | 'service'
  originDNS?: string
  useWindowFrame: boolean
  proxyInTray: boolean
  trayProxyDelayLayout?: 'same-line' | 'new-line'
  siderOrder: string[]
  siderWidth: number
  appTheme: AppTheme
  appLanguage?: import('../i18n').LanguagePreference
  proxyGroupsState?: {
    [profileId: string]: {
      openState?: Record<string, boolean>
      searchState?: Record<string, string>
    }
  }
  autoCheckUpdate: boolean
  silentStart: boolean
  autoCloseConnection: boolean
  closeMode: 'all' | 'group'
  showGlobalByMode?: boolean
  showHiddenProxyGroups?: boolean
  sysProxy: ISysProxyConfig
  saveLogs?: boolean
  maxLogDays: number
  maxLogFileSizeMB?: number
  maxLogEntries?: number
  realtimeLogLevel?: LogLevel
  userAgent?: string
  delayTestConcurrency?: number
  delayTestUrl?: string
  delayTestUrlScope?: 'group' | 'global'
  delayTestTimeout?: number
  encryptedPassword?: number[]
  controlDns?: boolean
  controlSniff?: boolean
  useDockIcon?: boolean
  showTraffic?: boolean
  useCustomTrayMenu?: boolean
  webdavUrl?: string
  webdavDir?: string
  webdavUsername?: string
  webdavPassword?: string
  hosts: IHost[]
  showWindowShortcut?: string
  showFloatingWindowShortcut?: string
  triggerSysProxyShortcut?: string
  triggerTunShortcut?: string
  ruleModeShortcut?: string
  globalModeShortcut?: string
  directModeShortcut?: string
  restartAppShortcut?: string
  quitWithoutCoreShortcut?: string
  onlyActiveDevice?: boolean
  networkDetection?: boolean
  networkDetectionBypass?: string[]
  networkDetectionInterval?: number
  displayIcon?: boolean
  displayAppName?: boolean
  disableGPU: boolean
  disableAnimation?: boolean
}

interface ProfileConfig {
  current?: string
  items: ProfileItem[]
}

interface ProfileItem {
  id: string
  type: 'remote' | 'local'
  name: string
  url?: string // remote
  fingerprint?: string // remote
  ua?: string // remote
  file?: string // local
  verify?: boolean // remote
  interval?: number
  home?: string
  updated?: number
  override?: string[]
  useProxy?: boolean
  extra?: SubscriptionUserInfo
  substore?: boolean
  locked?: boolean
  autoUpdate?: boolean
}

interface SubscriptionUserInfo {
  upload: number
  download: number
  total: number
  expire: number
}

interface OverrideConfig {
  items: OverrideItem[]
}

interface OverrideItem {
  id: string
  type: 'remote' | 'local'
  ext: 'js' | 'yaml'
  name: string
  updated: number
  global?: boolean
  url?: string
  file?: string
  fingerprint?: string
}

interface SubStoreSub {
  name: string
  displayName?: string
  icon?: string
  tag?: string[]
}
