import { randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataDir } from '../utils/dirs'
import { encryptStringStrict, decryptStringStrict } from '../utils/encrypt'

// History is optional when the OS key store is unavailable. Never fall back to plaintext.
export async function readHistory<T>(name: string, maxBytes = 2 * 1024 * 1024): Promise<T | null> {
  try {
    const path = join(dataDir(), name)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > maxBytes) return null
    return JSON.parse(decryptStringStrict(await readFile(path, 'utf8'))) as T
  } catch {
    return null
  }
}

export async function writeHistory(name: string, value: unknown) {
  const path = join(dataDir(), name)
  const temp = path + '.' + randomUUID()
  try {
    const encrypted = encryptStringStrict(JSON.stringify(value))
    await writeFile(temp, encrypted, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
    return true
  } catch {
    await rm(temp, { force: true }).catch(() => {})
    return false
  }
}
