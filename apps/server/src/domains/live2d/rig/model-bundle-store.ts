import { mkdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { sha256Hex } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import {
  ContentAddressedFileError,
  readVerifiedContentAddressedFile,
  writeContentAddressedFile
} from '../../../platform/services/content-addressed-file'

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
    const sha256 = sha256Hex(buffer)
    const storageKey = this.storageKeyFor(sha256)
    const target = this.pathFor(storageKey)
    try {
      writeContentAddressedFile({
        targetPath: target,
        tempDir: this.tmp,
        tempPrefix: 'bundle',
        bytes: buffer,
        expectedSha256: sha256
      })
    } catch (error) {
      if (error instanceof ContentAddressedFileError && error.code === 'CONTENT_SIZE_MISMATCH') {
        throw new AppError('SYS_INTERNAL', { reason: 'model bundle is corrupt' })
      }
      throw error
    }
    return { sha256, storageKey, byteSize: buffer.byteLength }
  }

  read(storageKey: string): Buffer {
    const sha256 = storageKey.match(/^model-bundles\/([0-9a-f]{64})\.zip$/)?.[1]
    if (sha256 === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'model bundle storage key is invalid' })
    }
    try {
      return readVerifiedContentAddressedFile({
        path: this.pathFor(storageKey),
        expectedSha256: sha256
      })
    } catch (error) {
      if (error instanceof ContentAddressedFileError && error.code === 'CONTENT_CHECKSUM_MISMATCH') {
        throw new AppError('SYS_INTERNAL', { reason: 'model bundle is corrupt' })
      }
      throw error
    }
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
