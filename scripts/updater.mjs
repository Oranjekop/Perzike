import yaml from 'yaml'
import { existsSync, readFileSync, writeFileSync } from 'fs'

const pkg = readFileSync('package.json', 'utf-8')
const { version } = JSON.parse(pkg)
const releaseNotesFile = process.env.RELEASE_NOTES_FILE || 'release-notes.md'
let changelog = existsSync(releaseNotesFile)
  ? readFileSync(releaseNotesFile, 'utf-8')
  : `## ${version}\n\n### 更新内容\n\n- 发布 ${version}\n`
const refTag = process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME
const releaseTag =
  refTag === 'pre-release' || refTag === version || refTag === `v${version}` ? refTag : version
const downloadUrl = `https://github.com/Oranjekop/Perzike/releases/download/${releaseTag}`
const latest = {
  version,
  changelog
}

if (process.env.RELEASE_ASSETS_FILE) {
  const assets = JSON.parse(readFileSync(process.env.RELEASE_ASSETS_FILE, 'utf-8'))
  const installable = assets.filter(({ name }) => /\.(?:exe|pkg)$/.test(name))
  if (
    !installable.length ||
    installable.some(({ digest }) => !/^sha256:[a-f0-9]{64}$/i.test(digest))
  ) {
    throw new Error('Missing SHA-256 digest for one or more update packages')
  }
  latest.sha256 = Object.fromEntries(
    installable.map(({ name, digest }) => [name, digest.slice(7).toLowerCase()])
  )
}

if (process.env.SKIP_CHANGELOG !== '1') {
  changelog += '\n### 下载地址：\n\n#### Windows10/11：\n\n'
  changelog += `- [NSIS 安装包（x64、ARM64）](${downloadUrl}/perzike-windows-${version}-setup.exe)\n\n`
  changelog += '\n#### macOS 11+：\n\n'
  changelog += `- [通用 PKG（Intel、Apple 芯片）](${downloadUrl}/perzike-macos-${version}-universal.pkg)\n\n`
  changelog += `- [卸载脚本（先退出应用）](${downloadUrl}/perzike-macos-${version}-universal-uninstall.command)\n\n`
  changelog += '\n#### Linux：\n\n'
  changelog += `- [离线安装器（x64、ARM64、LoongArch64）](${downloadUrl}/perzike-linux-${version}-offline.sh)。下载后用 sh 运行。系统依赖由包管理器处理。\n\n`
  changelog += `- DEB：[64位](${downloadUrl}/perzike-linux-${version}-amd64.deb) | [ARM64](${downloadUrl}/perzike-linux-${version}-arm64.deb) | [loong64](${downloadUrl}/perzike-linux-${version}-loong64.deb)\n\n`
  changelog += `- RPM：[64位](${downloadUrl}/perzike-linux-${version}-x86_64.rpm) | [ARM64](${downloadUrl}/perzike-linux-${version}-aarch64.rpm) | [loong64](${downloadUrl}/perzike-linux-${version}-loongarch64.rpm)\n\n`
  changelog += `- PACMAN：[64位](${downloadUrl}/perzike-linux-${version}-x64.pkg.tar.zst) | [ARM64](${downloadUrl}/perzike-linux-${version}-aarch64.pkg.tar.zst) | [loong64](${downloadUrl}/perzike-linux-${version}-loong64.pkg.tar.zst)`
}
if (version === '1.0.0') {
  changelog += '\n\n此前安装过 1.26.x 的用户请从本页下载安装包，手动迁移到 1.0.0。\n'
}
latest.changelog = changelog
writeFileSync('latest.yml', yaml.stringify(latest))
writeFileSync(releaseNotesFile, changelog)
