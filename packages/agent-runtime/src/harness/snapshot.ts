import { sha256Hex } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type ArtifactStore, type SnapshotProvider, type SnapshotRef } from '../ports/runtime'
import { type CreateRunInput } from '../ports/store'

type SnapshotLoadFailure = 'SNAPSHOT_MISSING' | 'SNAPSHOT_HASH_MISMATCH' | 'SNAPSHOT_INVALID'

/**
 * 快照只能按引用取回：artifact 缺失、字节 hash 与记录不符或内容不是合法 JSON 时都不能退回
 * run 行里的输入，否则模型会在与创建时不同的上下文上继续。
 */
export async function loadLoopSnapshot(
  ref: SnapshotRef,
  runId: string,
  artifacts: ArtifactStore | undefined
): Promise<{ ok: true; snapshot: unknown } | { ok: false; reason: SnapshotLoadFailure }> {
  if (!artifacts) return { ok: false, reason: 'SNAPSHOT_MISSING' }
  const stored = await artifacts.get(ref.artifactId, runId)
  if (!stored) return { ok: false, reason: 'SNAPSHOT_MISSING' }
  if (sha256Hex(stored.bytes) !== ref.hash) return { ok: false, reason: 'SNAPSHOT_HASH_MISMATCH' }
  try {
    return { ok: true, snapshot: JSON.parse(Buffer.from(stored.bytes).toString('utf8')) as unknown }
  } catch {
    return { ok: false, reason: 'SNAPSHOT_INVALID' }
  }
}

/** 快照必须是 JSON：循环引用与 BigInt 在序列化阶段就淘汰，不能落成空占位。 */
function serializeSnapshot(snapshot: unknown): string {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(snapshot)
  } catch {
    throw new AgentRuntimeError('SYS_INTERNAL', { reason: 'SNAPSHOT_NOT_SERIALIZABLE' })
  }
  if (serialized === undefined) {
    throw new AgentRuntimeError('SYS_INTERNAL', { reason: 'SNAPSHOT_NOT_SERIALIZABLE' })
  }
  return serialized
}

/**
 * 解析与存储必须成对配置：只配置解析器会把多 MB 业务文档写进 run 行，因此直接拒绝；
 * 两者都未配置时保持内联上下文，仅适用于小输入与测试。
 */
export async function resolveRunSnapshot(
  deps: { snapshots?: SnapshotProvider; artifacts?: ArtifactStore },
  runId: string,
  request: CreateRunInput
): Promise<{ baseHashes: Record<string, string>; snapshotRef: SnapshotRef | null }> {
  if (!deps.snapshots) return { baseHashes: request.baseHashes ?? {}, snapshotRef: null }
  if (!deps.artifacts) throw new AgentRuntimeError('SNAPSHOT_STORE_REQUIRED', { runId })
  const resolved = await deps.snapshots.resolve(request.scope, request.context)
  const serialized = serializeSnapshot(resolved.snapshot)
  const stored = await deps.artifacts.put({
    runId,
    kind: 'snapshot',
    mediaType: 'application/json',
    bytes: Buffer.from(serialized, 'utf8')
  })
  return {
    baseHashes: resolved.baseHashes,
    snapshotRef: { artifactId: stored.artifactId, hash: stored.hash }
  }
}
