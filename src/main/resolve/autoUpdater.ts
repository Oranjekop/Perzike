import { t } from '../../shared/i18n'
import axios, { AxiosRequestConfig, CancelTokenSource } from 'axios'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { parseYaml } from '../utils/yaml'
import { app } from 'electron'
import { getAppConfig, getControledMihomoConfig } from '../config'
import { dataDir } from '../utils/dirs'
import { rename, rm, writeFile, readFile } from 'fs/promises'
import path from 'path'
import { existsSync } from 'fs'
import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import { createHash, randomUUID } from 'crypto'
import { setNotQuitDialog, mainWindow } from '..'
import { disableSysProxy } from '../sys/sysproxy'
import { appendAppLog } from '../utils/log'
import { decryptStringStrict, encryptStringStrict } from '../utils/encrypt'

let downloadCancelToken: CancelTokenSource | null = null

interface GithubReleaseAsset {
  id: number
  name: string
  digest?: string
  browser_download_url: string
}

interface GithubRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  assets: GithubReleaseAsset[]
}

interface UpdateMetadata extends AppVersion {
  sha256?: Record<string, string>
}

const releaseBaseUrl = 'https://github.com/Oranjekop/Perzike/releases'
const updateVersionPattern = /^\d+\.\d+\.\d+(?:-beta-[a-f0-9]{7,40})?$/i
const sha256Pattern = /^[a-f0-9]{64}$/i
const releaseApi = 'https://api.github.com/repos/Oranjekop/Perzike/releases'
const tokenPath = (): string => path.join(dataDir(), 'github-update-token.enc')

export function hasUpdateToken(): boolean {
  return existsSync(tokenPath())
}

export async function saveUpdateToken(input: unknown): Promise<void> {
  if (typeof input !== 'string') throw new Error(t('令牌格式无效'))
  const token = input.trim()
  if (!token) {
    await rm(tokenPath(), { force: true })
    return
  }
  if (!/^[a-zA-Z0-9_]{1,255}$/.test(token)) throw new Error(t('令牌格式无效'))
  const encrypted = encryptStringStrict(token)
  const temporary = tokenPath() + `.${randomUUID()}.tmp`
  await writeFile(temporary, encrypted, { mode: 0o600 })
  try {
    await rename(temporary, tokenPath())
  } finally {
    await rm(temporary, { force: true })
  }
}

async function readUpdateToken(): Promise<string | undefined> {
  if (!hasUpdateToken()) return undefined
  try {
    return decryptStringStrict(await readFile(tokenPath(), 'utf8'))
  } catch {
    throw new Error(t('无法读取 GitHub 更新令牌，请在应用设置重新保存或清除'))
  }
}

async function requestWithToken<T>(
  endpoint: string,
  token: string,
  mixedPort: number,
  config: AxiosRequestConfig = {}
): Promise<T> {
  const { headers, ...options } = config
  const httpsAgent = mixedPort ? new HttpsProxyAgent(`http://127.0.0.1:${mixedPort}`) : undefined
  try {
    const result = await axios.get<T>(releaseApi + endpoint, {
      ...options,
      headers: {
        'User-Agent': 'Perzike-Updater',
        Accept: 'application/vnd.github+json',
        ...headers,
        Authorization: `Bearer ${token}`
      },
      proxy: false,
      httpsAgent,
      maxRedirects: 0,
      timeout: options.responseType === 'arraybuffer' ? 0 : 15000,
      validateStatus: (status) =>
        status === 200 || (status === 302 && endpoint.startsWith('/assets/'))
    })
    if (result.status === 200) return result.data
    const url = new URL(result.headers.location)
    if (
      url.origin !== 'https://release-assets.githubusercontent.com' ||
      url.username ||
      url.password
    ) {
      throw new Error('Unexpected release asset redirect')
    }
    return (await axios.get<T>(url.href, { ...options, httpsAgent, proxy: false, maxRedirects: 0 }))
      .data
  } catch (error) {
    if (axios.isCancel(error)) throw new axios.Cancel(t('用户取消下载'))
    const status = axios.isAxiosError(error) ? error.response?.status : undefined
    if (status === 404) throw new Error(t('GitHub 未找到更新资源'), { cause: 404 })
    if (status === 401) throw new Error(t('GitHub 更新令牌无效或已过期'))
    if (status === 403 || status === 429)
      throw new Error(t('GitHub 拒绝访问（HTTP {0}），请检查令牌权限或请求额度', status))
    throw new Error(t('GitHub 更新请求失败，请检查网络及代理后重试'))
  } finally {
    httpsAgent?.destroy()
  }
}

function isNewerUpdate(candidate: string, installed: string): boolean {
  if (candidate === installed) return false
  const [candidateBase, candidateBeta] = candidate.split('-beta-')
  const [installedBase, installedBeta] = installed.split('-beta-')
  const current = installedBase.split('.').map(Number)
  const next = candidateBase.split('.').map(Number)
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== current[i]) return next[i] > current[i]
  }
  // Preview build hashes convey identity, with chronology supplied by the selected release feed.
  return Boolean(installedBeta && (!candidateBeta || candidateBeta !== installedBeta))
}

function quotePowerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function quoteWindowsArgument(value: string): string {
  if (value === '') return '""'
  if (!/[ \t"]/.test(value)) return value

  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`
}

const installedMacAppPath = '/Applications/Perzike.app'

async function installMacUpdate(
  installerPath: string,
  version: string,
  expectedHash: string
): Promise<void> {
  const execFilePromise = promisify(execFile)
  const stageScript = [
    'set -eu',
    'umask 077',
    'stage=$(/usr/bin/mktemp -d /private/var/root/perzike-update.XXXXXXXX)',
    'trap \'/bin/rm -rf "$stage"\' EXIT',
    '/bin/cp -L "$1" "$stage/update.pkg"',
    'actual=$(/usr/bin/shasum -a 256 "$stage/update.pkg")',
    '[ "${actual%% *}" = "$2" ] || exit 65',
    '/usr/sbin/installer -pkg "$stage/update.pkg" -target /'
  ].join('; ')
  const script = [
    'on run argv',
    'set updateScript to ' + JSON.stringify(stageScript),
    'do shell script ("/bin/sh -c " & quoted form of updateScript & " perzike-update " & quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv)) with administrator privileges',
    'end run'
  ].join('\n')

  await execFilePromise('/usr/bin/osascript', ['-e', script, '--', installerPath, expectedHash], {
    timeout: 10 * 60 * 1000
  })

  const { stdout } = await execFilePromise(
    '/usr/libexec/PlistBuddy',
    [
      '-c',
      'Print :CFBundleShortVersionString',
      path.join(installedMacAppPath, 'Contents', 'Info.plist')
    ],
    { timeout: 10000 }
  )
  const installedVersion = stdout.trim()
  if (installedVersion !== version) {
    throw new Error(t('安装后的版本仍为 {0}，预期为 {1}', installedVersion || '未知', version))
  }

  const relaunch = spawn(
    '/bin/sh',
    [
      '-c',
      'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; /usr/bin/open "$2"',
      'perzike-updater',
      String(process.pid),
      installedMacAppPath
    ],
    { detached: true, stdio: 'ignore' }
  )
  relaunch.unref()
}

async function launchWindowsInstaller(
  installerPath: string,
  expectedHash: string,
  args: string[]
): Promise<void> {
  const execFilePromise = promisify(execFile)
  const argumentList = args.map(quoteWindowsArgument).join(' ')
  const elevatedScript = [
    "$ErrorActionPreference = 'Stop'",
    `$stage = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Perzike-Update-${randomUUID()}'`,
    'New-Item -Path $stage -ItemType Directory | Out-Null',
    'try {',
    "  $package = Join-Path $stage 'update.exe'",
    `  Copy-Item -LiteralPath ${quotePowerShellString(installerPath)} -Destination $package`,
    `  if ((Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash -ne '${expectedHash}') { throw 'Update SHA-256 mismatch' }`,
    `  $installer = Start-Process -FilePath $package -WorkingDirectory $stage -ArgumentList ${quotePowerShellString(argumentList)} -PassThru -Wait`,
    '  exit $installer.ExitCode',
    '} finally { Remove-Item -LiteralPath $package -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue }'
  ].join('\n')
  const encoded = Buffer.from(elevatedScript, 'utf16le').toString('base64')
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$helper = Start-Process -FilePath "$PSHOME\\powershell.exe" -ArgumentList '-NoProfile -EncodedCommand ${encoded}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
    'exit $helper.ExitCode'
  ].join('; ')

  await execFilePromise(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { timeout: 10 * 60 * 1000 }
  )
}

function createAxiosConfig(
  mixedPort: number,
  cancelToken?: CancelTokenSource['token']
): AxiosRequestConfig {
  return {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Perzike-Updater'
    },
    ...(mixedPort != 0 && {
      proxy: {
        protocol: 'http',
        host: '127.0.0.1',
        port: mixedPort
      }
    }),
    ...(cancelToken && { cancelToken })
  }
}

function createReleaseLookupConfig(mixedPort: number): AxiosRequestConfig {
  const config = createAxiosConfig(mixedPort)
  return {
    ...config,
    headers: {
      ...config.headers,
      'Cache-Control': 'no-cache'
    },
    params: { _: Date.now() }
  }
}

async function fetchReleaseByTag(
  tag: string,
  mixedPort: number
): Promise<GithubRelease | undefined> {
  try {
    const res = await axios.get<GithubRelease>(
      `https://api.github.com/repos/Oranjekop/Perzike/releases/tags/${tag}`,
      createReleaseLookupConfig(mixedPort)
    )
    return res.data
  } catch (e) {
    if (axios.isAxiosError(e) && e.response?.status === 404) {
      return undefined
    }
    throw e
  }
}

async function fetchReleases(mixedPort: number): Promise<GithubRelease[]> {
  const res = await axios.get<GithubRelease[]>(
    'https://api.github.com/repos/Oranjekop/Perzike/releases?per_page=20',
    createReleaseLookupConfig(mixedPort)
  )
  return res.data
}

async function resolveReleaseForChannel(
  updateChannel: AppConfig['updateChannel'],
  mixedPort: number
): Promise<GithubRelease | undefined> {
  if (updateChannel === 'beta') {
    const betaRelease = await fetchReleaseByTag('pre-release', mixedPort)
    if (betaRelease && !betaRelease.draft) {
      return betaRelease
    }
  }

  const releases = await fetchReleases(mixedPort)
  return releases.find((release) => {
    if (release.draft) return false
    if (updateChannel === 'stable' && release.prerelease) return false
    if (updateChannel === 'beta' && !release.prerelease) return false
    return true
  })
}

async function resolveReleaseForVersion(
  version: string,
  mixedPort: number
): Promise<GithubRelease | undefined> {
  if (version.includes('beta')) {
    return await resolveReleaseForChannel('beta', mixedPort)
  }

  const releases = await fetchReleases(mixedPort)
  return releases.find((release) => {
    if (release.draft || release.prerelease) return false
    return release.tag_name === version || release.tag_name === `v${version}`
  })
}

export async function checkUpdate(): Promise<AppVersion | undefined> {
  const { 'mixed-port': mixedPort = 7890 } = await getControledMihomoConfig()
  const { updateChannel = 'stable' } = await getAppConfig()
  const isBeta = updateChannel === 'beta'
  const endpoint = isBeta ? 'download/pre-release' : 'latest/download'
  const token = await readUpdateToken()
  let latest: UpdateMetadata | undefined
  if (token) {
    try {
      const release = await requestWithToken<GithubRelease>(
        isBeta ? '/tags/pre-release' : '/latest',
        token,
        mixedPort
      )
      const asset = release.assets.find(({ name }) => name === 'latest.yml')
      if (!release.draft && asset) {
        latest = parseUpdateMetadata(
          await requestWithToken<string>(`/assets/${asset.id}`, token, mixedPort, {
            headers: { Accept: 'application/octet-stream' },
            responseType: 'text',
            maxContentLength: 256 * 1024
          })
        )
      }
    } catch (error) {
      if (!(isBeta && error instanceof Error && error.cause === 404)) throw error
    }
  } else {
    latest = await fetchUpdateMetadata(endpoint, mixedPort)
  }
  if (!latest && isBeta) return undefined
  if (!latest) throw new Error(t('正式版更新文件暂不可用，请稍后重试'))
  if (latest.version.includes('-beta-') !== isBeta) throw new Error(t('更新文件与所选更新通道不符'))
  if (!isNewerUpdate(latest.version, app.getVersion())) return undefined
  // Older release manifests also included the release page's download section.
  const changelog = latest.changelog.split(/^ {0,3}#{1,6}[ \t]+下载地址[：:]?[ \t]*\r?$/m, 1)[0]
  return { version: latest.version, changelog: changelog.trimEnd() }
}

function parseUpdateMetadata(text: string): UpdateMetadata {
  const metadata = parseYaml<UpdateMetadata>(text)
  if (
    !metadata ||
    typeof metadata.version !== 'string' ||
    !updateVersionPattern.test(metadata.version) ||
    typeof metadata.changelog !== 'string'
  ) {
    throw new Error(t('GitHub 发布的更新文件格式无效'))
  }
  return metadata
}

async function fetchUpdateMetadata(
  endpoint: string,
  mixedPort: number
): Promise<UpdateMetadata | undefined> {
  try {
    const response = await axios.get<string>(`${releaseBaseUrl}/${endpoint}/latest.yml`, {
      ...createAxiosConfig(mixedPort),
      headers: { Accept: 'application/yaml, text/plain, */*', 'User-Agent': 'Perzike-Updater' },
      responseType: 'text',
      timeout: 15000,
      maxContentLength: 256 * 1024
    })
    return parseUpdateMetadata(response.data)
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) return undefined
    throw error
  }
}

async function resolveUpdateAsset(
  version: string,
  files: string[],
  mixedPort: number
): Promise<{ file: string; url: string; hash: string }> {
  const tags = version.includes('-beta-') ? ['pre-release'] : [version, `v${version}`]
  for (const tag of tags) {
    const metadata = await fetchUpdateMetadata(`download/${tag}`, mixedPort)
    if (!metadata) continue
    if (metadata.version !== version) throw new Error(t('发布版本已变化，请重新检测更新'))
    if (metadata.sha256 === undefined) break
    for (const file of files) {
      const hash = metadata.sha256?.[file]
      if (typeof hash === 'string' && sha256Pattern.test(hash)) {
        return { file, url: `${releaseBaseUrl}/download/${tag}/${file}`, hash: hash.toLowerCase() }
      }
    }
    throw new Error(t('更新文件缺少有效的 SHA-256（{0}）', files.join('、')))
  }

  let release: GithubRelease | undefined
  try {
    release = await resolveReleaseForVersion(version, mixedPort)
  } catch (error) {
    if (axios.isAxiosError(error) && [403, 429].includes(error.response?.status ?? 0)) {
      throw new Error(
        t('GitHub 暂时限制了旧版更新的校验信息查询，请从 Releases 手动下载或稍后重试')
      )
    }
    throw error
  }
  const { asset, hash } = findUpdateAsset(release, files)
  return { file: asset.name, url: asset.browser_download_url, hash }
}

function findUpdateAsset(release: GithubRelease | undefined, files: string[]) {
  if (release && !release.draft) {
    for (const file of files) {
      const asset = release.assets.find(({ name }) => name === file)
      const hash = asset?.digest?.match(/^sha256:([a-f0-9]{64})$/i)?.[1]
      if (asset && hash) return { asset, hash: hash.toLowerCase() }
    }
  }
  throw new Error(t('无法从 GitHub Release 中找到有效的更新文件（{0}）', files.join('、')))
}

export async function downloadAndInstallUpdate(version: string): Promise<void> {
  if (!updateVersionPattern.test(version)) throw new Error(t('更新版本无效'))
  if (!isNewerUpdate(version, app.getVersion())) throw new Error(t('仅支持安装较新的版本'))
  const fileMap = {
    'win32-x64': `perzike-windows-${version}-x64-setup.exe`,
    'win32-arm64': `perzike-windows-${version}-arm64-setup.exe`,
    'darwin-x64': `perzike-macos-${version}-x64.pkg`,
    'darwin-arm64': `perzike-macos-${version}-arm64.pkg`
  }
  const legacyFile = fileMap[`${process.platform}-${process.arch}`]
  if (!legacyFile) {
    throw new Error(t('不支持自动更新，请手动下载更新'))
  }
  const files = [
    process.platform === 'win32'
      ? `perzike-windows-${version}-setup.exe`
      : `perzike-macos-${version}-universal.pkg`,
    legacyFile
  ]
  if (downloadCancelToken) throw new Error(t('已有更新任务正在运行'))
  const task = axios.CancelToken.source()
  downloadCancelToken = task
  let downloadPath: string | undefined

  try {
    const { 'mixed-port': mixedPort = 7890 } = await getControledMihomoConfig()
    task.token.throwIfRequested()
    mainWindow?.webContents.send('update-status', {
      downloading: true,
      progress: 0
    })

    const token = await readUpdateToken()
    let expectedHash: string
    let url: string
    let file: string
    if (token) {
      const tag = version.includes('-beta-') ? 'pre-release' : version
      const release = await requestWithToken<GithubRelease>(`/tags/${tag}`, token, mixedPort).catch(
        (error) => {
          if (tag !== 'pre-release' && error instanceof Error && error.cause === 404) {
            return requestWithToken<GithubRelease>(`/tags/v${tag}`, token, mixedPort)
          }
          throw error
        }
      )
      const { asset, hash } = findUpdateAsset(release, files)
      file = asset.name
      url = `/assets/${asset.id}`
      expectedHash = hash
    } else {
      const asset = await resolveUpdateAsset(version, files, mixedPort)
      file = asset.file
      url = asset.url
      expectedHash = asset.hash
    }

    downloadPath = path.join(dataDir(), file)
    if (!existsSync(downloadPath)) {
      const options: AxiosRequestConfig = {
        responseType: 'arraybuffer',
        cancelToken: task.token,
        headers: { Accept: 'application/octet-stream' },
        onDownloadProgress: (progressEvent) => {
          const percentCompleted = Math.round(
            (progressEvent.loaded * 100) / (progressEvent.total || 1)
          )
          mainWindow?.webContents.send('update-status', {
            downloading: true,
            progress: percentCompleted
          })
        }
      }
      const bytes = token
        ? await requestWithToken<Buffer>(url, token, mixedPort, options)
        : (await axios.get<Buffer>(url, { ...createAxiosConfig(mixedPort), ...options })).data
      await writeFile(downloadPath, bytes)
    }

    task.token.throwIfRequested()
    const fileBuffer = await readFile(downloadPath)
    const hashSum = createHash('sha256')
    hashSum.update(fileBuffer)
    const localHash = hashSum.digest('hex').toLowerCase()
    if (localHash !== expectedHash) {
      throw new Error(t('SHA-256 校验失败：本地哈希 {0} 与预期 {1} 不符', localHash, expectedHash))
    }

    mainWindow?.webContents.send('update-status', {
      downloading: false,
      progress: 100
    })

    task.token.throwIfRequested()
    await disableSysProxy(false).catch(() => undefined)
    task.token.throwIfRequested()
    if (file.endsWith('.exe')) {
      await launchWindowsInstaller(downloadPath, expectedHash, ['/S', '--updated', '--force-run'])
      setNotQuitDialog()
      app.quit()
    }
    if (file.endsWith('.pkg')) {
      try {
        await installMacUpdate(downloadPath, version, expectedHash)
        setNotQuitDialog()
        app.quit()
      } catch (error) {
        await appendAppLog(`[Updater]: macOS package install failed, ${error}\n`)
        throw error
      }
    }
  } catch (e) {
    if (downloadPath) await rm(downloadPath, { force: true })
    if (axios.isCancel(e)) {
      mainWindow?.webContents.send('update-status', {
        downloading: false,
        progress: 0,
        error: t('下载已取消')
      })
      return
    } else {
      mainWindow?.webContents.send('update-status', {
        downloading: false,
        progress: 0,
        error: e instanceof Error ? e.message : t('下载失败')
      })
    }
    throw e
  } finally {
    downloadCancelToken = null
  }
}

export async function cancelUpdate(): Promise<void> {
  if (downloadCancelToken) {
    downloadCancelToken.cancel(t('用户取消下载'))
  }
}
