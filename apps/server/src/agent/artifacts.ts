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
import { join } from 'node:path'
import { sha256Hex } from '@agent2live/contracts'
import type { ArtifactStore, Clock } from '@agent2live/agent-runtime'

const SHA256_PATTERN = /^[0-9a-f]{64}$/

/** 元数据与字节分开存放：字节按内容 hash 命名，元数据记录产生它的 run 与媒体类型。 */
interface ArtifactMetadata {
  mediaType: string
  runId: string
  kind: 'snapshot' | 'staging' | 'evidence' | 'child_result'
  meta: Record<string, unknown> | null
  createdAt: number
}

/** 写入到同目录临时文件并 fsync 后 rename，目录中只会出现完整文件。 */
function writeAtomic(target: string, bytes: Uint8Array): void {
  const tempFile = `${target}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(tempFile, 'wx', 0o600)
  try {
    writeSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tempFile, target)
  } catch (error) {
    rmSync(tempFile, { force: true })
    if (!existsSync(target)) throw error
  }
}

/**
 * 内容寻址的 artifact 存储。同一份字节重复写入复用已有文件，元数据只在缺失时写入，
 * 读取时复算 sha256 并要求与 id 一致，对不上与文件缺失同样返回 null 交给调用方收敛。
 */
export function createFileArtifactStore(input: { dataDir: string; clock: Clock }): ArtifactStore {
  const root = join(input.dataDir, 'agent-artifacts')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const accessRoot = join(root, '.access')
  mkdirSync(accessRoot, { recursive: true, mode: 0o700 })

  function bytesPathOf(artifactId: string): string {
    return join(root, artifactId)
  }

  function metadataPathOf(artifactId: string): string {
    return join(root, `${artifactId}.json`)
  }

  function grantPathOf(artifactId: string, runId: string): string {
    return join(accessRoot, artifactId, sha256Hex(runId))
  }

  function grant(artifactId: string, runId: string): void {
    mkdirSync(grantPathOf(artifactId, runId), { recursive: true, mode: 0o700 })
  }

  async function put(record: Parameters<ArtifactStore['put']>[0]): Promise<{
    artifactId: string
    hash: string
  }> {
    const artifactId = sha256Hex(record.bytes)
    const bytesPath = bytesPathOf(artifactId)
    if (existsSync(bytesPath)) {
      // 同名文件按内容寻址只能来自同一份字节；长度不符说明存储已被破坏，不能继续复用。
      if (statSync(bytesPath).size !== record.bytes.length) throw new Error('ARTIFACT_CORRUPT')
    } else {
      writeAtomic(bytesPath, record.bytes)
    }
    const metadataPath = metadataPathOf(artifactId)
    if (!existsSync(metadataPath)) {
      const metadata: ArtifactMetadata = {
        mediaType: record.mediaType,
        runId: record.runId,
        kind: record.kind,
        meta: record.meta ?? null,
        createdAt: input.clock.now()
      }
      writeAtomic(metadataPath, Buffer.from(JSON.stringify(metadata), 'utf8'))
    }
    for (const runId of new Set([record.runId, ...(record.grantRunIds ?? [])])) {
      grant(artifactId, runId)
    }
    return { artifactId, hash: artifactId }
  }

  async function get(
    artifactId: string,
    runId: string
  ): Promise<{ mediaType: string; bytes: Uint8Array } | null> {
    if (!SHA256_PATTERN.test(artifactId)) return null
    const bytesPath = bytesPathOf(artifactId)
    const metadataPath = metadataPathOf(artifactId)
    if (!existsSync(bytesPath) || !existsSync(metadataPath)) return null
    let mediaType: string
    let producerRunId: string | null = null
    try {
      const parsed: unknown = JSON.parse(readFileSync(metadataPath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return null
      const candidate = (parsed as { mediaType?: unknown }).mediaType
      if (typeof candidate !== 'string') return null
      mediaType = candidate
      const producer = (parsed as { runId?: unknown }).runId
      producerRunId = typeof producer === 'string' ? producer : null
    } catch {
      return null
    }
    if (!existsSync(grantPathOf(artifactId, runId)) && producerRunId !== runId) return null
    grant(artifactId, runId)
    let bytes: Buffer
    try {
      bytes = readFileSync(bytesPath)
    } catch {
      // existsSync 与 readFileSync 之间文件可能被删除或失去权限；契约只以 null 表达未命中。
      return null
    }
    if (sha256Hex(bytes) !== artifactId) return null
    return { mediaType, bytes }
  }

  return { put, get }
}
