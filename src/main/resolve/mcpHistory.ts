import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { mainWindow } from '..'
import { createProfile, getProfileConfig, updateProfileItem } from '../config/profile'
import { recordProfileUpdate } from '../config/profile-update-status'
import { restartCoreChecked } from '../core/manager'
import { mihomoVersion } from '../core/mihomoApi'
import { checkProfile } from '../core/profile-check'
import { addProfileUpdater } from '../core/profileUpdater'
import { dataDir, profilePath } from '../utils/dirs'
import { profileChanges } from './mcpConfig'
import { configDependencies } from './mcpConfigDependencies'
import { readHistory, writeHistory } from './mcpConfigStore'
import type { ManagementContext } from './mcpManagement'
import {
  patchSection,
  patchSections,
  profileObject,
  replaceSection,
  type sectionName,
  type SectionPatch
} from './mcpSections'

const maxBytes = 16 * 1024 * 1024
const expired = '授权已变更，请重新连接。'
const conflict = '配置已变更，请重新读取版本。'
type Section = typeof sectionName._type
type Action =
  | 'apply_config_transaction'
  | 'replace_profile_section'
  | 'patch_profile_section'
  | 'update_profile'
  | 'rollback_profile'
type Request = {
  id: string
  action: Action
  expectedVersion?: string
  expectedCandidateVersion?: string
  apply?: boolean
  preview?: boolean
  section?: Section
  patches?: SectionPatch[]
  value?: unknown
  historyId?: string
  explain?: boolean
}

function version(source: string) {
  return createHash('sha256').update(source).digest('hex')
}

async function sourceAt(file: string) {
  const info = await lstat(file)
  if (!info.isFile() || info.size > maxBytes) throw new Error('文件无效')
  const bytes = await readFile(file)
  const source = bytes.toString('utf8')
  if (bytes.length > maxBytes || !bytes.equals(Buffer.from(source))) throw new Error('编码无效')
  return source
}

export async function loadProfile(id: string, allowMissing = false) {
  const { items, current } = await getProfileConfig()
  const item = items.find((entry) => entry.id === id)
  if (!item || id === 'default') throw new Error('配置不存在')
  const original = structuredClone(item)
  try {
    const source = await sourceAt(profilePath(id))
    return { original, current, source, version: version(source), missing: false }
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { original, current, source: '', version: null, missing: true }
  }
}
type Snapshot = Awaited<ReturnType<typeof loadProfile>>

// Keep raw credentials out of persisted logs and application backups.
type Revision = {
  id: string
  identity: string
  size: number
  bytes?: Buffer
  info: { historyId: string; version: string; action: Action; time: number }
}
const history: Revision[] = []
const indexFile = '.mcp-profile-history'
let loading: Promise<void> | undefined
function loadHistory() {
  return (loading ??= readHistory<Revision[]>(indexFile).then((entries) => {
    if (Array.isArray(entries)) history.push(...entries.slice(0, 20))
  }))
}
function revisionFile(entry: Revision) {
  if (!/^[a-f0-9-]{36}$/.test(entry.info.historyId)) throw new Error('历史编号无效')
  return '.mcp-profile-' + entry.info.historyId
}
function identity(item: ProfileItem) {
  return version(JSON.stringify([item.type, item.url, item.substore]))
}

async function remember(before: Snapshot, action: Action) {
  if (!before.version) return
  await loadHistory()
  const info = { historyId: randomUUID(), version: before.version, action, time: Date.now() }
  const revision: Revision = {
    id: before.original.id,
    identity: identity(before.original),
    size: Buffer.byteLength(before.source),
    info
  }
  const saved = await writeHistory(revisionFile(revision), { source: before.source })
  if (!saved) revision.bytes = Buffer.from(before.source)
  history.unshift(revision)
  let size = 0
  const limit = history.findIndex((entry, index) => {
    size += entry.size
    return index >= 20 || size > 32 * 1024 * 1024
  })
  const expired = limit >= 0 ? history.splice(limit) : []
  const indexed = await writeHistory(
    indexFile,
    history.filter((entry) => !entry.bytes)
  )
  for (const entry of expired) {
    if (entry.bytes) entry.bytes.fill(0)
    else await rm(join(dataDir(), revisionFile(entry)), { force: true }).catch(() => {})
  }
  if (saved && !indexed) {
    revision.bytes = Buffer.from(before.source)
    await rm(join(dataDir(), revisionFile(revision)), { force: true }).catch(() => {})
  }
  return revision
}

async function archivedOriginal(before: Snapshot, action: Action) {
  const revision = await remember(before, action)
  if (!revision || revision.bytes) return false
  const index = await readHistory<Revision[]>(indexFile)
  if (!Array.isArray(index) || !index.some((entry) => isDeepStrictEqual(entry, revision)))
    return false
  const archived = await readHistory<{ source: string }>(revisionFile(revision), maxBytes * 10)
  return archived?.source === before.source
}

function revisions(item: ProfileItem) {
  const key = identity(item)
  return history.filter((entry) => entry.id === item.id && entry.identity === key)
}

export async function profileHistory(item: ProfileItem) {
  await loadHistory()
  return revisions(item).map((entry) => ({ ...entry.info, persisted: !entry.bytes }))
}

async function applyCurrent(id: string) {
  if ((await getProfileConfig()).current !== id || !(await restartCoreChecked()))
    throw new Error('应用失败')
  await mihomoVersion()
  if ((await getProfileConfig()).current !== id) throw new Error(conflict)
}

async function saveMetadata(item: ProfileItem) {
  await updateProfileItem(item)
  await addProfileUpdater(item, { scheduleOnly: true })
}

export async function changeProfile(ctx: ManagementContext, request: Request) {
  const { id, action, apply, preview, expectedVersion } = request
  const update = action === 'update_profile'
  const canRead = ctx.enabled('get_profile_section')
  if (!ctx.isAuthorized()) return ctx.fail(expired)
  if (
    (action === 'patch_profile_section' || action === 'apply_config_transaction') &&
    (!canRead || (!preview && (!expectedVersion || !ctx.enabled(action))))
  )
    return ctx.fail('局部修改需要配置读取、编辑授权和当前源版本。')
  if (apply && (preview || !ctx.enabled('restart_core')))
    return ctx.fail('应用需内核管理授权且不能与预览同时使用。')
  if (preview && !canRead) return ctx.fail('预览需配置读取授权。')
  let tempDir: string | undefined
  const target = profilePath(id)
  let retainBackup = false
  try {
    const before = await loadProfile(id, update)
    const { original, current, source } = before
    if (expectedVersion && expectedVersion !== before.version) return ctx.fail(conflict)
    if (apply && current !== id) return ctx.fail('只能应用当前配置。')
    if (apply && before.missing) return ctx.fail('缺少可恢复的原配置，请先下载保存。')
    if (!ctx.isAuthorized()) return ctx.fail(expired)
    // WebDAV archives the entire profiles directory. Stage outside it on the same volume.
    tempDir = await mkdtemp(join(dataDir(), '.mcp-profile-'))
    const staged = join(tempDir, 'candidate.yaml')
    const backup = join(tempDir, 'original.yaml')
    let updated: ProfileItem | undefined
    let candidate: string
    let patch: ReturnType<typeof patchSection> | undefined
    if (update) {
      if (original.type !== 'remote' || !original.url?.trim())
        return ctx.fail('仅支持更新已有远程订阅。')
      const downloaded = await createProfile(
        { ...original, verify: true },
        { path: staged, maxBytes }
      )
      updated = {
        ...original,
        ...downloaded,
        id,
        name: original.name,
        verify: original.verify,
        updated: Date.now()
      }
      candidate = await sourceAt(staged)
    } else {
      if (action === 'rollback_profile') {
        await loadHistory()
        const revision = revisions(original).find(
          (entry) => entry.info.historyId === request.historyId
        )
        if (!revision) return ctx.fail('历史版本不存在或已过期。')
        const restored =
          revision.bytes?.toString('utf8') ??
          (await readHistory<{ source: string }>(revisionFile(revision), maxBytes * 10))?.source
        if (typeof restored !== 'string' || version(restored) !== revision.info.version)
          return ctx.fail('无法解密或验证历史版本。')
        candidate = restored
      } else if (action === 'apply_config_transaction') {
        if (!request.patches?.length) return ctx.fail('缺少补丁。')
        const parsed = profileObject(source)
        try {
          patch = patchSections(source, parsed, request.patches)
        } catch (error) {
          const message = error instanceof Error ? error.message : ''
          return ctx.fail(
            /^第 \d+ 项|^事务最多/.test(message) ? message : '无法安全修改该配置，请检查关联字段。'
          )
        }
        candidate = patch.source
      } else {
        if (!request.section) return ctx.fail('缺少配置段。')
        const parsed = profileObject(source)
        if (action === 'patch_profile_section') {
          patch = patchSection(source, parsed, request.section, request.value)
          candidate = patch.source
        } else candidate = replaceSection(source, parsed, request.section, request.value)
      }
      if (Buffer.byteLength(candidate) > maxBytes) return ctx.fail('配置文件过大。')
      await writeFile(staged, candidate, { flag: 'wx', mode: 0o600 })
    }
    const candidateVersion = version(candidate)
    if (request.expectedCandidateVersion && request.expectedCandidateVersion !== candidateVersion)
      return ctx.fail('候选内容与预览版本不同，请重新预览。')
    const config = patch?.candidate ?? profileObject(candidate)
    if (!ctx.isAuthorized()) return ctx.fail(expired)
    await checkProfile(staged, 30000)
    const detail: Record<string, unknown> = { valid: true, changed: source !== candidate }
    if (canRead) {
      let previous
      try {
        previous = patch?.previous ?? profileObject(source)
      } catch {
        previous = null
      }
      detail.changes = previous ? profileChanges(previous, config) : null
      if (update || request.patches) {
        const impact = (value: Record<string, unknown>) => {
          const { definitions, total, unresolved, missing, hidden } = configDependencies(value)
          return { definitions, references: total, unresolved, missing, hidden }
        }
        detail.dependencyImpact = {
          before: previous ? impact(previous) : null,
          after: impact(config)
        }
      }
      if (patch) detail.modified = patch.modified
      detail.version = before.version
      detail.candidateVersion = candidateVersion
      if (request.explain || update || request.patches) {
        detail.section = request.section
        detail.current = current === id
        detail.remoteUpdateMayOverwrite = original.type === 'remote'
        detail.effect = apply ? 'on_restart' : current !== id ? 'on_selection' : 'on_regeneration'
        detail.operation = action
      }
    }
    if (!preview && !before.missing) await writeFile(backup, source, { flag: 'wx', mode: 0o600 })
    if ((await sourceAt(staged)) !== candidate) return ctx.fail(conflict)
    const latest = await loadProfile(id, update)
    if (!isDeepStrictEqual(latest, before)) return ctx.fail(conflict)
    if (!ctx.isAuthorized()) return ctx.fail(expired)
    if (preview) return ctx.result({ ...detail, preview: true, updated: false })
    if (request.patches && source === candidate && !apply)
      return ctx.result({ ...detail, updated: false, applied: false })

    await rename(staged, target)
    let applying = false
    try {
      if (!ctx.isAuthorized()) throw new Error(expired)
      if (updated) await saveMetadata(updated)
      if (!ctx.isAuthorized()) throw new Error(expired)
      if (apply) {
        applying = true
        await applyCurrent(id)
      }
      if ((updated || apply || request.patches) && (await sourceAt(target)) !== candidate)
        throw new Error(conflict)
      if (!ctx.isAuthorized()) throw new Error(expired)
    } catch {
      retainBackup = !before.missing
      try {
        if (!before.missing && (await sourceAt(backup)) !== source) throw new Error(conflict)
        if ((await sourceAt(target)) !== candidate) throw new Error(conflict)
        if (before.missing) await rm(target)
        else await rename(backup, target)
        retainBackup = false
        const item = (await getProfileConfig()).items.find((entry) => entry.id === id)
        try {
          if (updated && item === updated) await saveMetadata(original)
        } finally {
          if (applying) await applyCurrent(id)
        }
        const restored = await loadProfile(id, before.missing)
        if (restored.version !== before.version || !isDeepStrictEqual(restored.original, original))
          throw new Error(conflict)
      } catch {
        if (retainBackup) retainBackup = !(await archivedOriginal(before, action))
        return ctx.fail('保存或应用失败，恢复未完成，请检查本机配置和内核。')
      }
      if (update) recordProfileUpdate(id, new Error('更新失败'))
      return ctx.fail('保存或应用失败，已恢复原配置。')
    }
    if (!before.missing && source !== candidate) {
      const revision = await remember(before, action)
      if (canRead) detail.historyId = revision?.info.historyId
    }
    if (update) recordProfileUpdate(id)
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('profileConfigUpdated')
    if (canRead) detail.version = detail.candidateVersion
    return ctx.result({
      ...detail,
      updated: true,
      applied: !!apply,
      restartRequired: current === id && !apply
    })
  } catch (error) {
    if (update && !preview) recordProfileUpdate(id, error)
    return ctx.fail('配置读取、下载、校验或保存失败，请检查配置和分段内容。')
  } finally {
    if (tempDir) {
      if (retainBackup) await rm(join(tempDir, 'candidate.yaml'), { force: true }).catch(() => {})
      else await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
