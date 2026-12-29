import { autoCompactThresholdTokens, estimateHistoryTokens } from '../context/tokens'
import type { AgentMessage } from '../loop/messages'

/** 保留原文的最近工具结果条数；更早的结果折叠为占位文本。 */
export const COMPACTION_KEEP_RECENT = 4

export interface CompactionPlan {
  fromSeq: number
  toSeq: number
  replacedCallIds: string[]
}

export interface CompactionInput {
  history: AgentMessage[]
  /** 本 run 内 tool.result 事件的 seq；没有记录 seq 的消息不可能被折叠。 */
  toolResultSeqs: ReadonlyMap<string, number>
  messageBudgetTokens?: number
  /** 会话前缀长度：前缀来自先前 run，不参与本 run 的折叠。 */
  fromIndex?: number
  /** 保留原文的最近条数；省略时使用工具结果的全局默认。 */
  keepRecent?: number
  /** 触顶补救时跳过阈值判断，强制折叠可折叠的全部候选。 */
  force?: boolean
}

/** 占位文本必须逐字稳定：重放只凭 callId 还原模型可见历史，不能携带时间或结果内容。 */
export function compactedToolResultText(callId: string): string {
  return JSON.stringify({
    truncated: true,
    callId,
    note: 'compacted',
    readWith: 'agent.tool_result.read'
  })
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
  if (
    !input.force &&
    estimateHistoryTokens(input.history) <= autoCompactThresholdTokens(input.messageBudgetTokens)
  ) {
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
  const keepRecent = input.keepRecent ?? COMPACTION_KEEP_RECENT
  if (candidates.length <= keepRecent) return null
  candidates.sort((left, right) => left.seq - right.seq)
  const replaced = candidates.slice(0, candidates.length - keepRecent)
  const replacedCallIds = replaced.map((candidate) => candidate.callId)
  applyCompaction(input.history, replacedCallIds, fromIndex)
  return {
    fromSeq: replaced[0]!.seq,
    toSeq: replaced[replaced.length - 1]!.seq,
    replacedCallIds
  }
}

/** assistant 摘要占位；逐字稳定，不承诺可回读。 */
export function compactedAssistantText(): string {
  return JSON.stringify({ truncated: true, note: 'assistant_history_compacted' })
}

/** 可折叠的 assistant seq：纯文本、未折叠且仍在当前历史里。 */
function assistantCompactionCandidates(
  history: readonly AgentMessage[],
  assistantSeqs: ReadonlyMap<number, AgentMessage>
): number[] {
  const candidates: number[] = []
  for (const [seq, message] of assistantSeqs) {
    if (message.role !== 'assistant') continue
    if (message.toolCalls && message.toolCalls.length > 0) continue
    if (message.text === compactedAssistantText()) continue
    if (!history.includes(message)) continue
    candidates.push(seq)
  }
  return candidates
}

/**
 * 折叠较早的 assistant 纯文本消息（无 toolCalls 的），保留最近 K 条。
 * 带 toolCalls 的 assistant 不折叠：它是工具结果的父节点，删除会造成重放悬空。
 * 返回被替换的 assistant.message 事件 seq；没有候选或 token 未超阈值时为空。
 */
export function compactAssistantHistory(input: {
  history: AgentMessage[]
  assistantSeqs: ReadonlyMap<number, AgentMessage>
  messageBudgetTokens?: number
  keepRecent?: number
  force?: boolean
}): { replacedSeqs: number[]; freedTokens: number } {
  if (
    !input.force &&
    estimateHistoryTokens(input.history) <= autoCompactThresholdTokens(input.messageBudgetTokens)
  ) {
    return { replacedSeqs: [], freedTokens: 0 }
  }
  const keepRecent = input.keepRecent ?? 2
  const candidates = assistantCompactionCandidates(input.history, input.assistantSeqs)
  candidates.sort((left, right) => left - right)
  if (candidates.length <= keepRecent) return { replacedSeqs: [], freedTokens: 0 }
  const before = estimateHistoryTokens(input.history)
  const replacedSeqs = candidates.slice(0, candidates.length - keepRecent)
  for (const seq of replacedSeqs) {
    const message = input.assistantSeqs.get(seq)
    if (!message) continue
    const index = input.history.indexOf(message)
    if (index >= 0) input.history[index] = { ...message, text: compactedAssistantText() }
  }
  return {
    replacedSeqs,
    freedTokens: Math.max(0, before - estimateHistoryTokens(input.history))
  }
}
