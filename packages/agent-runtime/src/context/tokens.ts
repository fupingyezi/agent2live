import type { AgentMessage } from '../contracts'

/** 媒体引用不进入文本估算，按固定 token 占位计入。 */
export const MEDIA_TOKEN_ESTIMATE = 800

/** 图片 token 以面积估算；缺少尺寸时退回保守固定值。 */
export function mediaTokenEstimate(width?: number, height?: number): number {
  return width !== undefined && height !== undefined && width > 0 && height > 0
    ? Math.ceil((width * height) / 750)
    : MEDIA_TOKEN_ESTIMATE
}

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

/** 文本粗估：中日韩字符按约 1.6 字符/token，其余按约 4 字符/token。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x20000 && code <= 0x2fa1f)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk / 1.6 + other / 4)
}

/** 历史消息的文本量估算：媒体引用按固定占位计入，与装配请求使用同一口径。 */
export function estimateHistoryTokens(history: readonly AgentMessage[]): number {
  return history.reduce(
    (sum, message) =>
      sum +
      estimateTokens(message.text) +
      (message.images ?? []).reduce(
        (images, image) => images + mediaTokenEstimate(image.width, image.height),
        0
      ),
    0
  )
}

/** 压缩触发阈值：预算的固定比例，并受绝对上限约束。 */
export function compactionTriggerTokens(contextBudgetTokens?: number): number {
  const budget = contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
  return Math.min(budget * COMPACTION_BUDGET_RATIO, COMPACTION_MAX_TRIGGER_TOKENS)
}
