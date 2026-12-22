import { execFileSync } from 'child_process'
import { existsSync, readFileSync, writeFileSync } from 'fs'

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const FORK_BASE = '992e5a53ffb039a5a910476b5831af78e44366a7'
const outputFile = process.env.RELEASE_NOTES_FILE || process.env.OUTPUT_FILE || 'release-notes.md'
const pkg = JSON.parse(readFileSync('package.json', 'utf-8'))
const version = process.env.RELEASE_VERSION || process.env.PACKAGE_VERSION || pkg.version
const rawTag = process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME || version

function git(args, { optional = false } = {}) {
  try {
    return execFileSync('git', args, { encoding: 'utf-8' }).trim()
  } catch (error) {
    if (optional) {
      return ''
    }

    throw error
  }
}

function normalizeTag(tag) {
  return tag.replace(/^v/, '')
}

function tagExists(tag) {
  if (!tag) return false
  return git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { optional: true }) !== ''
}

function getCurrentRef() {
  if (tagExists(rawTag)) return rawTag
  if (tagExists(version)) return version
  if (tagExists(`v${version}`)) return `v${version}`
  return 'HEAD'
}

function getPreviousTag() {
  const currentTags = new Set([rawTag, version, `v${version}`].filter(Boolean))
  const tags = git(['tag', '--merged', currentRef, '--sort=-v:refname'])
    .split('\n')
    .map((tag) => tag.trim())
    .filter((tag) => /^v?\d+\.\d+(?:\.\d+)?$/.test(tag))

  return tags.find((tag) => !currentTags.has(tag) && normalizeTag(tag) !== normalizeTag(version))
}

function parseChangedFiles(previousTag, currentRef) {
  const args = previousTag
    ? ['diff', '--name-status', previousTag, currentRef]
    : ['diff', '--name-status', EMPTY_TREE, currentRef]

  return git(args)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('\t')
      return {
        status: parts[0],
        path: parts[parts.length - 1].replace(/\\/g, '/')
      }
    })
}

function parseCommits(previousTag, currentRef) {
  const args = ['log', '--no-merges', '--reverse', '--format=%s%x1f%b%x1e']
  if (previousTag) {
    args.push(`${previousTag}..${currentRef}`)
  } else {
    args.push(currentRef)
  }

  return git(args)
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject = '', body = ''] = entry.split('\x1f')
      return `${subject}\n${body}`
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean)
    })
    .filter(Boolean)
    .map((line) =>
      line
        .replace(/^(feat|fix|perf|refactor|build|ci|docs|style|test|chore)(\(.+\))?:\s*/i, '')
        .trim()
    )
    .filter((line) => line && !/^(release|update version|bump version)\b/i.test(line))
}

function matchAny(path, patterns) {
  return patterns.some((pattern) => pattern.test(path))
}

function formatPaths(files) {
  const names = [...new Set(files.map((file) => file.path))]
  const shown = names.slice(0, 3).map((name) => `\`${name}\``)
  const suffix = names.length > shown.length ? ` 等 ${names.length} 个文件` : ''
  return `（涉及 ${shown.join('、')}${suffix}）`
}

const currentRef = getCurrentRef()
const previousTag =
  getPreviousTag() || git(['merge-base', currentRef, FORK_BASE], { optional: true }) || undefined
const changedFiles = parseChangedFiles(previousTag, currentRef)
const commits = parseCommits(previousTag, currentRef)
const bullets = []

if (changedFiles.some(({ path }) => path === 'src/main/core/preview.ts')) {
  bullets.push('安装包内置 Mihomo 稳定版，首次切换到预览版时下载并校验 SHA-256')
}
if (changedFiles.some(({ path, status }) => path === 'scripts/bundle-linux.sh' && status === 'D')) {
  bullets.push('Linux 改为按架构提供 DEB、RPM 和 Pacman 原生安装包')
}

if (version === '1.0.0') {
  bullets.push('Perzike 首版，提供 Windows 双架构 NSIS、macOS 通用 PKG 和 Linux 原生安装包')
}

for (const commit of commits) {
  if (/[\u4e00-\u9fa5]/.test(commit) && !bullets.includes(commit)) {
    bullets.push(commit)
  }
}

if (changedFiles.some((file) => file.path === 'changelog.md' && file.status.startsWith('D'))) {
  bullets.push('移除固定更新日志文件，改为发布时按实际改动生成中文更新说明')
}

if (
  changedFiles.some((file) => file.path === 'scripts/telegram.mjs' && file.status.startsWith('D'))
) {
  bullets.push('移除旧的 Telegram 发布通知脚本')
}

const tunStackDiff = git([
  'diff',
  '--unified=0',
  previousTag || EMPTY_TREE,
  currentRef,
  '--',
  'src/renderer/src/pages/tun.tsx'
])
if (/^\+\s*<Tab key="mips"/m.test(tunStackDiff)) {
  bullets.push('支持 Mihomo MIPS TUN 协议栈，并根据内核版本控制选项可用性')
}

const sidebarDiff = git([
  'diff',
  '--unified=0',
  previousTag || EMPTY_TREE,
  currentRef,
  '--',
  'src/renderer/src/App.tsx'
])
if (/^\+.*className="app-sidebar-cards /m.test(sidebarDiff)) {
  bullets.push(
    '固定左侧标题和规则、全局、直连切换区，仅下方卡片列表滚动，避免滚动或拖动卡片遮挡顶部'
  )
}

if (/^\+\s*const narrowWidth = platform === 'darwin' \? 78 : 60$/m.test(sidebarDiff)) {
  bullets.push('修复折叠侧栏悬停时开关文字被遮挡的问题，并居中对齐 macOS 窗口按钮和底部设置图标')
}

const themeDiff = git([
  'diff',
  '--unified=0',
  previousTag || EMPTY_TREE,
  currentRef,
  '--',
  'src/renderer/src/assets/app-theme.css'
])
if (/^\+\s*--heroui-background: 240 5\.88% 10%;$/m.test(themeDiff)) {
  bullets.push('调整深色模式的背景、卡片与选中色，并提高亚克力不透明度，让卡片间的边界更清晰')
}

const miscDiff = git([
  'diff',
  '--unified=0',
  previousTag || EMPTY_TREE,
  currentRef,
  '--',
  'src/main/sys/misc.ts'
])
if (/^\+.*resourcesFilesDir\(\), 'enableLoopback\.exe'/m.test(miscDiff)) {
  bullets.push('Windows 安装包恢复内置 UWP 工具，可从系统代理设置直接打开')
} else if (/^\+.*startProcessWithElevation\(uwpToolPath,.*windowStyle: 'Normal'/m.test(miscDiff)) {
  bullets.push('修复 Windows 上 UWP 工具启动后窗口未显示的问题')
}

const updaterDiff = git([
  'diff',
  '--unified=0',
  previousTag || EMPTY_TREE,
  currentRef,
  '--',
  'src/main/resolve/autoUpdater.ts'
])
if (/^\+.*fetchUpdateMetadata\(endpoint, mixedPort\)/m.test(updaterDiff)) {
  bullets.push(
    '修复 GitHub API 限流导致的升级检测 403，直接读取发布更新文件并使用其中的 SHA-256 校验安装包'
  )
}

const rules = [
  {
    message:
      '新增本机 MCP 接入，可配置端口与密钥并一键复制连接配置，支持代理诊断、节点切换、流量查询和可选测速及订阅切换',
    patterns: [/^src\/main\/resolve\/mcp\.ts$/],
    status: /^A$/
  },
  {
    message: '升级 Monaco 编辑器并按需加载语言 Worker，保留配置校验、PAC 类型提示和差异编辑',
    patterns: [/^src\/renderer\/src\/components\/base\/monaco-workers\.ts$/],
    status: /^A$/
  },
  {
    message: '修复 Windows 卸载后残留系统服务的问题；升级时只停止服务，保留服务注册',
    patterns: [/^build\/windows\/uninstall-service\.ps1$/]
  },
  {
    message: 'Linux 卸载软件包时停止并注销系统服务，清理残留运行文件；升级时保留服务注册',
    patterns: [/^build\/linux\/(?:prerm|uninstall-service\.sh)$/, /^aur\/[^/]+\/perzike\.install$/]
  },
  {
    message:
      'macOS 新增独立卸载脚本，清理系统服务后移除应用；请先退出应用再运行脚本，直接移入废纸篓不会清理服务',
    patterns: [/^build\/macos\/perzike-uninstall\.command$/]
  },
  {
    message: '修复隐藏卡片参与排序导致的侧栏拖动错位，改善半宽与整行卡片混合排列',
    patterns: [/^src\/renderer\/src\/components\/sider\/card-sorting\.ts$/]
  },
  {
    message: '修复退出和重启应用时可能卡住的问题，为内核停止及退出清理增加超时处理',
    patterns: [/^src\/main\/utils\/shutdown\.ts$/]
  },
  {
    message: '修复左侧卡片拖动越过标题栏的问题，并保持卡片排序稳定',
    patterns: [/^src\/renderer\/src\/components\/sider\/restrict-card-drag\.ts$/]
  },
  {
    message: '移除右侧主内容区的平滑滚动，恢复原生滚轮滚动，定位当前代理时立即跳转',
    patterns: [/^src\/renderer\/src\/hooks\/use-smooth-wheel\.ts$/],
    status: /^D$/
  },
  {
    message: '优化页面平滑滚动，消除起步跳动，改善连续滚动、换向和输入框区域的滚动体验',
    patterns: [/^src\/renderer\/src\/hooks\/use-smooth-wheel\.ts$/],
    status: /^[^D]/
  },
  {
    message: '调整 GitHub Actions 发布流程，自动生成并使用中文发布日志',
    patterns: [/^\.github\/workflows\//]
  },
  {
    message: '更新发布、更新器或通知脚本',
    patterns: [/^scripts\/(release-notes|updater)\.mjs$/]
  },
  {
    message: '改进应用自动更新、版本检测或下载校验流程',
    patterns: [/^src\/main\/resolve\/autoUpdater\.ts$/, /^src\/main\/.*update/i]
  },
  {
    message: '调整安装包、服务安装或跨平台打包配置',
    patterns: [/^build\//, /^electron-builder\.yml$/]
  },
  {
    message: '改进内核启动、系统服务或系统代理相关逻辑',
    patterns: [/^src\/main\/service\//, /^src\/main\/core\//, /^src\/main\/sys\//]
  },
  {
    message: '更新单色猫头图标，覆盖窗口、托盘、安装与卸载程序及 macOS Dock',
    patterns: [/^build\/icon-rounded-mac\.icns$/, /^src\/renderer\/src\/assets\/app-icon\.png$/]
  },
  {
    message: '将系统服务源码并入主仓并统一内核运行模式，迁移 Windows 登录自启并移除旧启动助手',
    patterns: [/^native\/perzike-service\/go\.mod$/]
  },
  {
    message: 'macOS 应用设置新增卸载入口，确认后清理系统服务与登录项并保留用户配置',
    patterns: [/^src\/main\/resolve\/mac-uninstall\.ts$/]
  },
  {
    message: '安装版启动时自动安装、初始化或启动系统服务，仅在服务异常时显示修复入口',
    patterns: [/^src\/main\/service\/manager\.ts$/]
  },
  {
    message: '停止构建 Windows 免安装包，Windows 新版通过 NSIS 安装包分发',
    patterns: [/^scripts\/updater\.mjs$/]
  },
  {
    message: '支持 GitHub 更新令牌及 HTTPS 代理，校验安装包后再提权安装，并防止并发更新和降级',
    patterns: [/^src\/main\/resolve\/autoUpdater\.ts$/]
  },
  {
    message: '升级 Mihomo YAML Schema，新增 MIPS 栈拥塞控制，修复配置合并边界',
    patterns: [/^src\/renderer\/src\/pages\/tun\.tsx$/, /^src\/main\/utils\/merge\.ts$/]
  },
  {
    message: 'Windows 升级时保留桌面快捷方式选择，macOS 部分卸载失败后可重试',
    patterns: [/^build\/installer\.nsh$/, /^src\/main\/resolve\/mac-uninstall\.ts$/]
  },
  {
    message: '收紧设置卡片上下留白，并修正折叠侧栏 Logo 居中',
    patterns: [/^src\/renderer\/src\/components\/base\/base-setting-card\.tsx$/]
  },
  {
    message: '优化界面交互、设置页或渲染层行为',
    patterns: [/^src\/renderer\//]
  },
  {
    message: '更新内置资源、内核文件或外部资源准备流程',
    patterns: [/^extra\//, /^scripts\/prepare\.mjs$/]
  },
  {
    message: '更新项目版本、依赖或工程配置',
    patterns: [/^package\.json$/, /^pnpm-lock\.yaml$/, /^tsconfig\./, /^electron\.vite\.config\./]
  }
]

for (const rule of rules) {
  const files = changedFiles.filter(
    (file) => (!rule.status || rule.status.test(file.status)) && matchAny(file.path, rule.patterns)
  )
  if (files.length > 0 && !bullets.includes(rule.message)) {
    bullets.push(`${rule.message}${formatPaths(files)}`)
  }
}

if (bullets.length === 0) {
  bullets.push(`发布 ${version}，包含常规维护和构建产物更新`)
}

const releaseHighlights = {
  '1.0.3': [
    '应用内更新日志移除下载地址区块',
    '修正覆写和订阅菜单的分隔线，使两端平直',
    '关闭按钮使用随浅色和深色主题变化的灰色底色',
    '关闭正式版和预览版 CI 的 Go 缓存',
    'README 新增应用图标及浅色、深色界面截图'
  ],
  '1.0.4': [
    '新增简体中文和英文界面，语言默认跟随系统，可在应用设置中手动切换',
    '优化英文小号卡片、下拉框和弹窗布局，缩短长标签并对齐订阅与覆写表单',
    '取消和取消下载按钮统一使用随主题变化的灰色底色',
    'README 的浅色和深色截图均包含 Windows 原生窗口按钮'
  ],
  '1.0.5': [
    'MCP 新增活动连接规则解释、服务诊断、流量排行、订阅更新状态和操作记录',
    'MCP 节点切换和恢复自动选点需单独授权，新增只读排障提示模板',
    '订阅编辑提示移至正文，使用覆写按钮移至取消旁边，修复英文编辑器标题换行',
    '中英文侧栏卡片统一标题行高，数字输入箭头去掉白色底块',
    'GitHub 更新令牌增加双语帮助和生成入口'
  ],
  '1.0.6': [
    '优化代理组卡片模式，节点使用纯色底面，去除边框和阴影',
    '修复亚克力模式覆盖节点底色的问题，提高深色主题下未选中节点与组背景的对比度',
    '完善 README 中的 MCP 接入、工具说明和权限设置'
  ],
  '1.0.7': [
    '深色主题统一使用白色选中底色，覆盖主按钮、侧栏卡片、代理节点和切换控件',
    '更新 README 的深色界面截图'
  ],
  '1.0.8': [
    '代理组列表展开后使用与卡片模式一致的节点样式和高度',
    '修复列表折叠时的底角动画，开合期间标题文字、图标和按钮保持原位',
    '更新 README 中同一布局的浅色和深色截图，图片目录单独更新时跳过预览构建'
  ],
  '1.0.9': [
    '移除代理组列表标题下方的阴影接缝',
    '按下标题时整组同步变色，保持左右底角圆滑及原有开合动画'
  ],
  '1.0.10': [
    '修复代理组列表收起末段的圆角闪烁，悬停阴影平滑渐入并与侧栏卡片一致',
    '调淡浅色与深色模式下的侧栏分隔线及拖动高亮'
  ],
  '1.0.11': [
    '修复点击收起代理组时的边缘闪烁，最后一行移除前后保持圆角、底色和阴影一致',
    '浅色模式下统一收起的代理组与侧栏卡片的默认底色和外阴影，移开鼠标后恢复正常悬停反馈'
  ],
  '1.0.12': [
    '修复浅色亚克力模式下代理组与侧栏卡片的底色色差',
    '卡片模式右侧工具区与节点网格右边缘对齐'
  ],
  '1.0.13': [
    '修复 Windows 首次启动时服务初始化后重复提权启动导致的报错'
  ],
  '1.0.14': [
    '扩展 MCP 接入，基础只读提供 36 个工具，全权限共 309 个工具，支持按客户端授权、工具分组和单项禁用',
    '支持局域网 HTTPS 接入、独立密钥、有效期和访问记录，可在设置中测试连接、管理工具预设及安装 Codex 和 Claude Skill',
    '新增规则溯源、DNS 和 HTTP 排障、站点质量分析与跨会话连接检索，支持按提供者区分同名代理节点',
    '支持订阅、策略和配置管理，提供变更预览、历史对比与回滚',
    '新增性能历史、Prometheus 指标导出、定时任务和订阅用量提醒，性能历史与自动化权限默认关闭'
  ],
  '1.0.15': [
    'MCP 接入从应用设置移至侧栏独立菜单，支持拖动排序、调整大小和隐藏',
    '精简 MCP 页面，常用设置集中在开关、密钥和权限预设，服务启动后可复制接入配置和测试连接',
    '移除独立客户端管理、客户端活动、工具分组、权限明细、工具清单及 Skill 管理入口。已有独立客户端授权和工具限制继续生效'
  ],
  '1.0.16': [
    'MCP 已移回「应用设置 → MCP 设置」，端口、数据保留天数与局域网接入集中在同一处',
    '移除权限预设。升级后，已有和新建的本机主密钥均获得全部 21 项管理权限，包括配置修改和内核管理。独立客户端沿用原有授权，已有工具限制继续生效',
    '普通设置自动保存。首次开启时自动生成待确认的密钥，生成或输入密钥后点击旁边的「保存」即可生效'
  ],
  '1.0.17': [
    '简化 MCP 接入流程。服务启动后，点击「复制安装指令」即可将指令粘贴给本机 AI 客户端，配置中包含服务地址和接入密钥',
    '移除复制格式下拉框和「复制 Skill」入口。复制时省去工具清单，减少剪贴板内容和生成开销'
  ]
}
const releaseBullets = releaseHighlights[version] ?? bullets

const notes = [
  `## ${version}`,
  '',
  '### 更新内容',
  '',
  ...releaseBullets.map((bullet) => `- ${bullet}`),
  ''
].join('\n')

if (existsSync(outputFile)) {
  const current = readFileSync(outputFile, 'utf-8')
  if (current === notes) {
    process.exit(0)
  }
}

writeFileSync(outputFile, notes)
