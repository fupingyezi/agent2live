import { MEDIA_TOKEN_ESTIMATE, estimateTokens } from '../context/assembler'
import type { AgentMessage } from '../contracts'

/** 保留原文的最近工具结果条数；更早的结果折叠为占位文本。 */
export const COMPACTION_KEEP_RECENT = 4

/** 触发压缩的上下文预算比例。 */
export const COMPACTION_BUDGET_RATIO = 0.6

/** 触发压缩的 token 绝对值上限：预算再大也只按这个规模判断。 */
export const COMPACTION_MAX_TRIGGER_TOKENS = 24_000

const DEFAULT_CONTEXT_BUDGET_TOKENS = 32_000

export interface CompactionPlan {
  fromSeq: number
  toSeq: number
  replacedCallIds: string[]
}

export interface CompactionInput {
  history: AgentMessage[]
  /** 本 run 内 tool.result 事件的 seq；没有记录 seq 的消息不可能被折叠。 */
  toolResultSeqs: ReadonlyMap<string, number>
  contextBudgetTokens?: number
  /** 会话前缀长度：前缀来自先前 run，不参与本 run 的折叠。 */
  fromIndex?: number
}

/** 占位文本必须逐字稳定：重放只凭 callId 还原模型可见历史，不能携带时间或结果内容。 */
export function compactedToolResultText(callId: string): string {
  return JSON.stringify({ truncated: true, callId, note: 'compacted' })
}

export function compactionTriggerTokens(contextBudgetTokens?: number): number {
  const budget = contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
  return Math.min(budget * COMPACTION_BUDGET_RATIO, COMPACTION_MAX_TRIGGER_TOKENS)
}

/** 与上下文装配一致的文本量估算：媒体引用按固定 token 占位计入。 */
export function estimateHistoryTokens(history: readonly AgentMessage[]): number {
  return history.reduce(
    (sum, message) =>
      sum + estimateTokens(message.text) + (message.images?.length ?? 0) * MEDIA_TOKEN_ESTIMATE,
    0
  )
}

/** 按调用 id 定向替换消息文本；未知 id 不匹配任何消息，消息数量与顺序保持不变。 */
export function applyCompaction(messages: AgentMessage[], callIds: readonly string[], fromIndex = 0): void {
  const targets = new Set(callIds)
  for (let index = fromIndex; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message || message.role !== 'tool' || !message.toolCallId) continue
    if (!targets.has(message.toolCallId)) continue
    messages[index] = { ...message, text: compactedToolResultText(message.toolCallId) }
  }
}

/**
 * 折叠本 run 较早的工具结果：只处理 seq 已知且尚未折叠的 tool 消息，最近 K 条保留原文。
 * 未超过阈值或没有更早候选时不改动历史并返回 null，同一状态重复调用因此是幂等的。
 */
export function compactHistory(input: CompactionInput): CompactionPlan | null {
  if (estimateHistoryTokens(input.history) <= compactionTriggerTokens(input.contextBudgetTokens)) {
    return null
  }
  const fromIndex = input.fromIndex ?? 0
  const candidates: Array<{ callId: string; seq: number }> = []
  for (let index = fromIndex; index < input.history.length; index += 1) {
    const message = input.history[index]
    if (!message || message.role !== 'tool' || !message.toolCallId) continue
    const seq = input.toolResultSeqs.get(message.toolCallId)
    if (seq === undefined) continue
    if (message.text === compactedToolResultText(message.toolCallId)) continue
    candidates.push({ callId: message.toolCallId, seq })
  }
  if (candidates.length <= COMPACTION_KEEP_RECENT) return null
  candidates.sort((left, right) => left.seq - right.seq)
  const replaced = candidates.slice(0, candidates.length - COMPACTION_KEEP_RECENT)
  const replacedCallIds = replaced.map((candidate) => candidate.callId)
  applyCompaction(input.history, replacedCallIds, fromIndex)
  return {
    fromSeq: replaced[0]!.seq,
    toSeq: replaced[replaced.length - 1]!.seq,
    replacedCallIds
  }
}
