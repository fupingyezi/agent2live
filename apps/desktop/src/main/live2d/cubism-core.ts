import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'

const CORE_FILE_NAME = 'live2dcubismcore.min.js'

const MIN_CORE_BYTES = 100_000

export function cubismCorePath(dataDir: string): string {
  return join(dataDir, 'live2d', CORE_FILE_NAME)
}

/** 用户选择的文件先验证再原子替换，应用内路径不依赖构建目录权限。 */
export function storeCubismCore(dataDir: string, bytes: Buffer): string {
  if (bytes.byteLength < MIN_CORE_BYTES || !bytes.toString('utf8').includes('Live2DCubismCore')) {
    throw new Error('CUBISM_CORE_INVALID')
  }
  const target = cubismCorePath(dataDir)
  mkdirSync(join(dataDir, 'live2d'), { recursive: true, mode: 0o700 })
  const temp = join(dataDir, 'live2d', `.${CORE_FILE_NAME}.${randomUUID()}.tmp`)
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temp, target)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  return target
}
