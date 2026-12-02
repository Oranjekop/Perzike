import AdmZip from 'adm-zip'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { previewCorePath } from '../utils/dirs'
import { execWithElevation } from '../utils/elevation'

const releaseURL = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/Prerelease-Alpha'
const downloads = 'https://github.com/MetaCubeX/mihomo/releases/download/Prerelease-Alpha/'
const architectures = { x64: 'amd64-v3', arm64: 'arm64', loong64: 'loong64-abi2' }
const limit = 128 * 1024 * 1024
let pending: Promise<void> | undefined

async function downloadPreview(): Promise<void> {
  const target = previewCorePath()
  if (
    await access(target, constants.X_OK).then(
      () => true,
      () => false
    )
  )
    return

  const architecture = architectures[process.arch]
  const platform = process.platform === 'win32' ? 'windows' : process.platform
  if (!architecture || !['windows', 'darwin', 'linux'].includes(platform)) {
    throw new Error('当前平台不支持下载 Mihomo 预览版')
  }
  const windows = platform === 'windows'
  const prefix = `mihomo-${platform}-${architecture}`
  const assetPattern = new RegExp(`^${prefix}-alpha-[a-f0-9]+\\.${windows ? 'zip' : 'gz'}$`)
  const release = await fetch(releaseURL, { signal: AbortSignal.timeout(30000) })
  if (!release.ok) throw new Error(`读取 Mihomo 预览版失败（HTTP ${release.status}）`)
  const metadata = (await release.json()) as {
    assets: { name: string; size: number; digest?: string }[]
  }
  const asset = metadata.assets.find(({ name }) => assetPattern.test(name))
  const digest = asset?.digest?.match(/^sha256:([a-f0-9]{64})$/i)?.[1]?.toLowerCase()
  if (!asset || !digest || asset.size <= 0 || asset.size > limit) {
    throw new Error('Mihomo 预览版缺少可验证的下载文件')
  }
  const response = await fetch(downloads + asset.name, { signal: AbortSignal.timeout(120000) })
  if (!response.ok || !response.body) {
    throw new Error(`下载 Mihomo 预览版失败（HTTP ${response.status}）`)
  }
  const chunks: Uint8Array[] = []
  let received = 0
  for await (const chunk of response.body) {
    received += chunk.byteLength
    if (received > asset.size) throw new Error('Mihomo 预览版下载大小不符')
    chunks.push(chunk)
  }
  const archive = Buffer.concat(chunks)
  if (received !== asset.size || createHash('sha256').update(archive).digest('hex') !== digest) {
    throw new Error('Mihomo 预览版 SHA-256 校验失败')
  }

  let binary: Buffer
  if (windows) {
    const entry = new AdmZip(archive).getEntry(`${prefix}.exe`)
    if (!entry || entry.header.size > limit) throw new Error('Mihomo 预览版压缩包无效')
    binary = entry.getData()
  } else {
    binary = gunzipSync(archive, { maxOutputLength: limit })
  }
  if (!binary.length) throw new Error('Mihomo 预览版文件为空')

  const directory = await mkdtemp(path.join(tmpdir(), 'perzike-preview-'))
  try {
    const source = path.join(directory, 'mihomo')
    await writeFile(source, binary, { mode: 0o600 })
    const hash = createHash('sha256').update(binary).digest('hex')
    if (windows) {
      const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`
      const command = [
        "$ErrorActionPreference = 'Stop'",
        `$target = ${quote(target)}`,
        '$dir = Split-Path -Parent $target',
        "$programFiles = [Environment]::GetFolderPath('ProgramFiles')",
        "if ($dir -ne (Join-Path $programFiles 'Perzike-Mihomo')) { throw 'Invalid preview directory' }",
        'if (!(Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }',
        "if ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid preview directory' }",
        "$stage = Join-Path $dir ([guid]::NewGuid().ToString() + '.tmp')",
        'try {',
        `  Copy-Item -LiteralPath ${quote(source)} -Destination $stage`,
        `  if ((Get-FileHash -LiteralPath $stage -Algorithm SHA256).Hash -ne '${hash}') { throw 'SHA-256 mismatch' }`,
        '  Move-Item -LiteralPath $stage -Destination $target',
        '} finally { Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue }'
      ].join('\n')
      await execWithElevation(
        path.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32/WindowsPowerShell/v1.0/powershell.exe'
        ),
        ['-NoProfile', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]
      )
    } else {
      await execWithElevation('/bin/sh', [
        '-c',
        [
          'set -eu',
          'export PATH=/usr/bin:/bin',
          'umask 022',
          'dir=${2%/*}',
          '[ ! -L "$dir" ]',
          'mkdir -p "$dir"',
          '[ -z "$(find "$dir/." -prune \\( ! -user root -o -perm -020 -o -perm -002 \\) -print)" ]',
          'stage=$(mktemp "$dir/.mihomo-preview.XXXXXXXX")',
          'trap \'rm -f "$stage"\' EXIT',
          'cat "$1" > "$stage"',
          'if [ "$(uname -s)" = Darwin ]; then actual=$(shasum -a 256 "$stage"); else actual=$(sha256sum "$stage"); fi',
          '[ "${actual%% *}" = "$3" ]',
          'chmod 755 "$stage"',
          'mv -f "$stage" "$2"'
        ].join('\n'),
        'perzike-preview',
        source,
        target,
        hash
      ])
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function ensurePreviewCore(): Promise<void> {
  pending ??= downloadPreview().finally(() => {
    pending = undefined
  })
  await pending
}
