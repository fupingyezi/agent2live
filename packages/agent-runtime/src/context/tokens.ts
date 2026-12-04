import type { AgentMessage } from '../contracts'

/** 媒体引用不进入文本估算，按固定 token 占位计入。 */
export const MEDIA_TOKEN_ESTIMATE = 800

/** 未声明上下文预算时的默认值；装配、压缩与步骤预算必须共享同一上限。 */
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 32_000

/** Session 达到可用上下文的该比例时生成摘要检查点。 */
export const SESSION_COMPACT_RATIO = 0.75

/** Session 最近原文窗口约占上下文预算的比例；至少保留两个根 run。 */
export const SESSION_TAIL_RATIO = 0.2

/** 触发压缩的上下文预算比例。 */
export const COMPACTION_BUDGET_RATIO = 0.6

/** 触发压缩的 token 绝对值上限：预算再大也只按这个规模判断。 */
export const COMPACTION_MAX_TRIGGER_TOKENS = 24_000

/** 文本粗估：按 UTF-8 平均每 token 三个字符向上取整，只用于预算比较。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3)
}

/** 历史消息的文本量估算：媒体引用按固定占位计入，与装配请求使用同一口径。 */
export function estimateHistoryTokens(history: readonly AgentMessage[]): number {
  return history.reduce(
    (sum, message) =>
      sum + estimateTokens(message.text) + (message.images?.length ?? 0) * MEDIA_TOKEN_ESTIMATE,
    0
  )
}

/** 压缩触发阈值：预算的固定比例，并受绝对上限约束。 */
export function compactionTriggerTokens(contextBudgetTokens?: number): number {
  const budget = contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
  return Math.min(budget * COMPACTION_BUDGET_RATIO, COMPACTION_MAX_TRIGGER_TOKENS)
}
