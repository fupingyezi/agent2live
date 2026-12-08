import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { sha256Hex } from '@agent2live/contracts'

export class ContentAddressedFileError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'ContentAddressedFileError'
  }
}

export interface WriteAtomicFileInput {
  targetPath: string
  tempDir: string
  bytes: Uint8Array
  tempPrefix?: string
}

export interface WriteContentAddressedFileInput extends WriteAtomicFileInput {
  expectedSha256?: string
}

export interface StoredContentAddressedFile {
  sha256: string
  byteSize: number
}

/** 先写临时文件并 fsync，再用 rename 暴露完整内容；目标目录只出现完整文件。 */
export function writeAtomicFile(input: WriteAtomicFileInput): void {
  mkdirSync(dirname(input.targetPath), { recursive: true, mode: 0o700 })
  mkdirSync(input.tempDir, { recursive: true, mode: 0o700 })
  const tempFile = join(input.tempDir, `${input.tempPrefix ?? 'content'}-${process.pid}-${randomUUID()}`)
  const fd = openSync(tempFile, 'wx', 0o600)
  try {
    writeSync(fd, input.bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tempFile, input.targetPath)
  } catch (error) {
    rmSync(tempFile, { force: true })
    if (!existsSync(input.targetPath)) throw error
  }
}

/** hash 是唯一地址；已有同地址文件只接受相同长度，内容校验由读取方再次完成。 */
export function writeContentAddressedFile(input: WriteContentAddressedFileInput): StoredContentAddressedFile {
  const sha256 = sha256Hex(input.bytes)
  if (input.expectedSha256 !== undefined && input.expectedSha256 !== sha256) {
    throw new ContentAddressedFileError('CONTENT_HASH_MISMATCH')
  }
  if (existsSync(input.targetPath)) {
    if (statSync(input.targetPath).size !== input.bytes.byteLength) {
      throw new ContentAddressedFileError('CONTENT_SIZE_MISMATCH')
    }
    return { sha256, byteSize: input.bytes.byteLength }
  }
  writeAtomicFile({ ...input, tempPrefix: input.tempPrefix ?? 'content' })
  return { sha256, byteSize: input.bytes.byteLength }
}

export function readVerifiedContentAddressedFile(input: { path: string; expectedSha256: string }): Buffer {
  const bytes = readFileSync(input.path)
  if (sha256Hex(bytes) !== input.expectedSha256) {
    throw new ContentAddressedFileError('CONTENT_CHECKSUM_MISMATCH')
  }
  return bytes
}
