import { AgentRuntimeError } from '../agent/errors'
import { type AgentMessage } from '../loop/messages'
import { type CheckpointBudget } from '../events/chunks'
import { type MediaResolver } from '../ports/runtime'
import { type PersistedAgentEvent } from '../events/types'

function payloadOf(event: PersistedAgentEvent): Record<string, unknown> | null {
  if (typeof event.payload !== 'object' || event.payload === null || Array.isArray(event.payload)) {
    return null
  }
  return event.payload as Record<string, unknown>
}

/** checkpoint 是恢复的唯一入口；只有带 baseHashes 的记录才参与重验，未知结构视为无记录。 */
export function checkpointBaseHashes(event: PersistedAgentEvent): Record<string, string> | null {
  if (event.kind !== 'checkpoint') return null
  const candidate = payloadOf(event)?.baseHashes
  if (typeof candidate !== 'object' || candidate === null) return null
  const entries = Object.entries(candidate)
  if (!entries.every(([, value]) => typeof value === 'string')) return null
  return candidate as Record<string, string>
}

/**
 * 恢复判定：最近检查点的水位必须落在已持久化事件内，快照承诺必须与本 run 行一致，
 * 预算计数必须可读。写入端总是记录预算与快照引用；旧检查点缺少字段时按空预算与内联快照读取，
 * 仍参与水位与快照校验。
 */
export type CheckpointRecoveryResult =
  | { ok: true; budget: CheckpointBudget }
  | { ok: false; details: Record<string, unknown> }

/** 空预算记录：没有检查点或旧检查点缺少预算时使用同一份零值表示。 */
function emptyBudget(): CheckpointBudget {
  return { steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 }
}

function checkpointBudgetOf(value: unknown): { ok: true; budget: CheckpointBudget } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, budget: emptyBudget() }
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false }
  const record = value as Record<string, unknown>
  const isCount = (entry: unknown): entry is number =>
    typeof entry === 'number' && Number.isInteger(entry) && entry >= 0
  const isAmount = (entry: unknown): entry is number =>
    typeof entry === 'number' && Number.isFinite(entry) && entry >= 0
  if (
    !isCount(record.steps) ||
    !isCount(record.toolCalls) ||
    !isAmount(record.inputTokens) ||
    !isAmount(record.outputTokens)
  ) {
    return { ok: false }
  }
  const cached = record.cachedInputTokens
  if (cached !== undefined && !isAmount(cached)) return { ok: false }
  const failures = record.consecutiveCompactionFailures
  if (
    failures !== undefined &&
    (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0)
  ) {
    return { ok: false }
  }
  return {
    ok: true,
    budget: {
      steps: record.steps,
      toolCalls: record.toolCalls,
      inputTokens: record.inputTokens,
      outputTokens: record.outputTokens,
      ...(cached === undefined ? {} : { cachedInputTokens: cached }),
      ...(failures === undefined ? {} : { consecutiveCompactionFailures: failures })
    }
  }
}

/** 从最后一条检查点恢复预算；水位越过事件尾部或快照承诺不符都按重放失败拒绝。 */
export function recoverLastCheckpoint(
  events: PersistedAgentEvent[],
  snapshotRefHash: string | null
): CheckpointRecoveryResult {
  let checkpoint: PersistedAgentEvent | null = null
  for (const event of events) {
    if (event.kind === 'checkpoint') checkpoint = event
  }
  if (!checkpoint) return { ok: true, budget: emptyBudget() }
  const payload = payloadOf(checkpoint)
  if (!payload) return { ok: false, details: { reason: 'CHECKPOINT_INVALID', field: 'payload' } }
  const watermark = payload.lastSeq
  if (typeof watermark !== 'number' || !Number.isInteger(watermark) || watermark < 0) {
    return { ok: false, details: { reason: 'CHECKPOINT_INVALID', field: 'lastSeq' } }
  }
  // 链校验保证 seq 连续；尾部之前的任何水位都能定位到事件，越界只可能是记录被截断。
  const tail = events[events.length - 1]?.seq ?? 0
  if (watermark > tail) {
    return {
      ok: false,
      details: { reason: 'CHECKPOINT_WATERMARK_AHEAD', checkpointSeq: watermark, tail }
    }
  }
  // 旧检查点缺少 snapshotRefHash 时按内联快照（null）归一，与当前引用照常比对。
  const recorded = payload.snapshotRefHash === undefined ? null : payload.snapshotRefHash
  if (recorded !== null && typeof recorded !== 'string') {
    return { ok: false, details: { reason: 'CHECKPOINT_INVALID', field: 'snapshotRefHash' } }
  }
  if (recorded !== snapshotRefHash) {
    return { ok: false, details: { reason: 'CHECKPOINT_SNAPSHOT_MISMATCH' } }
  }
  const budget = checkpointBudgetOf(payload.budget)
  if (!budget.ok) return { ok: false, details: { reason: 'CHECKPOINT_INVALID', field: 'budget' } }
  return { ok: true, budget: budget.budget }
}

/** 本 run 已持久化工具结果的定位表：callId 取首次落库的 seq，供恢复后的压缩继续使用。 */
export function toolResultSeqsOf(events: PersistedAgentEvent[]): Map<string, number> {
  const seqs = new Map<string, number>()
  for (const event of events) {
    if (event.kind !== 'tool.result') continue
    const callId = payloadOf(event)?.callId
    if (typeof callId !== 'string' || callId.length === 0) continue
    if (!seqs.has(callId)) seqs.set(callId, event.seq)
  }
  return seqs
}

/**
 * 事件流只保留图片资产引用；恢复时按 assetId 重新解析字节。hash 与媒体类型必须与记录一致，
 * 否则重建出的消息序列化结果会与持久 hash 分叉。失败只记录 reason 与 assetId，不展开解析器的
 * 底层错误细节。
 */
export async function resolveHistoryMedia(
  history: AgentMessage[],
  media: MediaResolver
): Promise<AgentMessage[]> {
  return Promise.all(
    history.map(async (message) => {
      if (!message.images || message.images.length === 0) return message
      const images = await Promise.all(
        message.images.map(async (reference) => {
          if (reference.data.length > 0) return reference
          const resolved = await media.resolve(reference.assetId)
          if (resolved.hash !== reference.hash || resolved.mimeType !== reference.mimeType) {
            throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
              reason: 'IMAGE_REFERENCE_MISMATCH',
              assetId: reference.assetId
            })
          }
          return resolved
        })
      )
      return { ...message, images }
    })
  )
}
