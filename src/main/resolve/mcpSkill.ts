import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, rmdir, writeFile, link } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { agentSkill } from './mcpClient'

const version = '1.0.0'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const content =
  agentSkill + '\n<!-- perzike-managed ' + version + ' ' + digest(agentSkill) + ' -->\n'
const targetSchema = z.enum(['codex', 'claude'])
const actionSchema = z.enum(['status', 'install', 'update', 'uninstall'])
async function info(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}
async function inspect(directory: string, file: string) {
  const dir = await info(directory)
  const conflict = { state: 'conflict', version }
  if (dir && !dir.isDirectory()) return conflict
  const entry = await info(file)
  if (!entry) return { state: 'missing', version }
  if (!entry.isFile() || entry.size > 128 * 1024) return conflict
  const text = await readFile(file, 'utf8')
  const marker = /\n<!-- perzike-managed (\d+\.\d+\.\d+) ([a-f0-9]{64}) -->\n$/.exec(text)
  if (!marker || digest(text.slice(0, marker.index)) !== marker[2]) return conflict
  const installed = marker[1].split('.').map(Number)
  const bundled = version.split('.').map(Number)
  const diff = installed.findIndex((part, i) => part !== bundled[i])
  if (diff >= 0 && installed[diff] > bundled[diff])
    return { ...conflict, installedVersion: marker[1] }
  return { state: text === content ? 'current' : 'outdated', version, installedVersion: marker[1] }
}

async function manage(target: unknown, action: unknown) {
  const client = targetSchema.parse(target)
  const command = actionSchema.parse(action)
  const directory = join(homedir(), client === 'codex' ? '.agents' : '.claude', 'skills', 'perzike')
  const file = join(directory, 'SKILL.md')
  const previous = await inspect(directory, file)
  if (command === 'status' || previous.state === 'conflict') return previous
  if (command === 'uninstall') {
    if (previous.state !== 'missing') {
      await unlink(file)
      await rmdir(directory).catch(() => {})
    }
  } else if (
    previous.state === 'missing' ||
    (command === 'update' && previous.state === 'outdated')
  ) {
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, '.' + randomUUID() + '.tmp')
    try {
      await writeFile(temporary, content, { flag: 'wx', mode: 0o600 })
      const current = await inspect(directory, file)
      if (current.state !== previous.state) return current
      if (previous.state === 'missing') await link(temporary, file)
      else await rename(temporary, file)
    } finally {
      await unlink(temporary).catch(() => {})
    }
  }
  return inspect(directory, file)
}

let queue = Promise.resolve()
export function mcpSkill(target: unknown, action: unknown) {
  const next = queue.then(() => manage(target, action))
  queue = next.then(
    () => {},
    () => {}
  )
  return next
}
