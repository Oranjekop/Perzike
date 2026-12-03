import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { parse } from 'yaml'

const staging = '.bundle-resources'
const configFile = '.bundle-builder.json'
const config = parse(readFileSync('electron-builder.yml', 'utf8'))
config.files.push('!.bundle-resources/**', '!.bundle-builder.json')

if (process.argv[2] === 'stage-x64') {
  mkdirSync(staging)
  renameSync('extra', `${staging}/x64`)
  cpSync(`${staging}/x64`, 'extra', { recursive: true })
} else if (process.platform === 'win32') {
  renameSync('extra', `${staging}/arm64`)
  for (const entry of [...config.extraResources, ...config.win.extraResources]) {
    if (entry.from === './extra/') entry.from = '.bundle-resources/${arch}'
  }
  config.nsis.artifactName = '${name}-windows-${version}-setup.${ext}'
  config.nsis.buildUniversalInstaller = true
  writeFileSync(configFile, JSON.stringify(config, null, 2))
} else if (process.platform === 'darwin') {
  renameSync('extra', `${staging}/arm64`)
  cpSync(`${staging}/arm64`, 'extra', { recursive: true })
  for (const relative of ['sidecar/mihomo', 'files/perzike-service']) {
    const output = `extra/${relative}`
    execFileSync('lipo', [
      '-create',
      `${staging}/x64/${relative}`,
      `${staging}/arm64/${relative}`,
      '-output',
      output
    ])
    execFileSync('lipo', [output, '-verify_arch', 'x86_64', 'arm64'])
    execFileSync('chmod', ['755', output])
    execFileSync('codesign', ['--force', '--sign', '-', output])
  }
  config.mac.artifactName = '${name}-macos-${version}-universal.${ext}'
  writeFileSync(configFile, JSON.stringify(config, null, 2))
} else {
  throw new Error('Desktop bundles are supported on Windows and macOS')
}
