import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { AppError } from '../../../platform/errors'

export interface StoredModelBundle {
  sha256: string
  storageKey: string
  byteSize: number
}

const STORAGE_KEY_PATTERN = /^model-bundles\/[0-9a-f]{64}\.zip$/

function isContained(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !rel.includes(`..${sep}`)
}

/**
 * 模型包按内容寻址保存为已校验的 ZIP；同一文件族只落一份字节，
 * 读取时再次按 storage key 约束路径，避免数据库引用越出归档目录。
 */
export class ModelBundleStore {
  private readonly root: string

  private readonly tmp: string

  constructor(dataDir: string) {
    this.root = join(dataDir, 'model-bundles')
    this.tmp = join(dataDir, 'tmp')
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    mkdirSync(this.tmp, { recursive: true, mode: 0o700 })
  }

  put(bytes: Uint8Array): StoredModelBundle {
    if (bytes.byteLength === 0) throw new AppError('SYS_INTERNAL', { reason: 'model bundle is empty' })
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const storageKey = this.storageKeyFor(sha256)
    const target = this.pathFor(storageKey)
    if (existsSync(target)) {
      if (statSync(target).size !== buffer.byteLength) {
        throw new AppError('SYS_INTERNAL', { reason: 'model bundle is corrupt' })
      }
      return { sha256, storageKey, byteSize: buffer.byteLength }
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tempFile = join(this.tmp, `bundle-${process.pid}-${randomUUID()}`)
    try {
      writeFileSync(tempFile, buffer, { mode: 0o600 })
      renameSync(tempFile, target)
    } catch (error) {
      rmSync(tempFile, { force: true })
      if (!existsSync(target)) throw error
    }
    return { sha256, storageKey, byteSize: buffer.byteLength }
  }

  read(storageKey: string): Buffer {
    return readFileSync(this.pathFor(storageKey))
  }

  storageKeyFor(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new AppError('SYS_INTERNAL', { reason: 'model bundle hash is invalid' })
    }
    return `model-bundles/${sha256}.zip`
  }

  private pathFor(storageKey: string): string {
    if (!STORAGE_KEY_PATTERN.test(storageKey)) {
      throw new AppError('SYS_INTERNAL', { reason: 'model bundle storage key is invalid' })
    }
    const target = resolve(this.root, storageKey.slice('model-bundles/'.length))
    if (!isContained(resolve(this.root), target)) {
      throw new AppError('SYS_INTERNAL', { reason: 'model bundle storage key is invalid' })
    }
    return target
  }
}
