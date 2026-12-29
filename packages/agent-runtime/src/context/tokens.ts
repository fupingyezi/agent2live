import type { AgentMessage } from '../loop/messages'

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

/**
 * 自动压缩阈值比例：压缩会改写历史中段字节并打掉其后全部前缀缓存，
 * 只有真正逼近窗口时才值得付这个代价；预算充裕的短 run 永不触发。
 */
export const AUTO_COMPACT_THRESHOLD_RATIO = 0.85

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

/** 历史消息估算：工具调用参数也进入模型请求，媒体按尺寸或固定占位计入。 */
export function estimateHistoryTokens(history: readonly AgentMessage[]): number {
  return history.reduce(
    (sum, message) =>
      sum +
      estimateTokens(message.text) +
      (message.toolCalls?.length ? estimateTokens(JSON.stringify(message.toolCalls)) : 0) +
      (message.toolCallId ? estimateTokens(message.toolCallId) : 0) +
      (message.images ?? []).reduce(
        (images, image) => images + mediaTokenEstimate(image.width, image.height),
        0
      ),
    0
  )
}

/** 自动压缩阈值：随上下文预算缩放，不在固定绝对额度上提前改写历史。 */
export function autoCompactThresholdTokens(messageBudgetTokens?: number): number {
  const budget = messageBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
  return budget * AUTO_COMPACT_THRESHOLD_RATIO
}

/** Provider 实际 usage 与启发式估算的偏差范围；超出时按边界收敛，避免单次异常拉爆预算。 */
const MIN_CALIBRATION_RATIO = 0.25

const MAX_CALIBRATION_RATIO = 4

export interface TokenCalibrator {
  /** 用真实 input tokens 更新估算比例；缺少任一有效值时不更新。 */
  observe(estimatedTokens: number, actualInputTokens: number | null | undefined): void
  /** 把启发式 token 数换算为校准后的估算值。 */
  calibrate(tokens: number): number
  /** 校准后的预算换算回原始启发式估算口径。 */
  effectiveBudget(budget: number): number
  ratio(): number
}

/**
 * token 估算校准：provider 返回的 input usage 带真实分词结果，用它与启发式估算的比值
 * 调整压缩阈值。未收到 usage 时比例为 1，保持既有 CJK/字符估算行为不变。
 */
function boundedCalibrationRatio(ratio: number): number {
  return Math.min(MAX_CALIBRATION_RATIO, Math.max(MIN_CALIBRATION_RATIO, ratio))
}

export function createTokenCalibrator(
  initialRatio = 1,
  recordRatio?: (ratio: number) => void
): TokenCalibrator {
  let ratio = Number.isFinite(initialRatio) && initialRatio > 0 ? boundedCalibrationRatio(initialRatio) : 1
  return {
    observe(estimatedTokens, actualInputTokens) {
      if (!Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return
      if (actualInputTokens == null || !Number.isFinite(actualInputTokens) || actualInputTokens <= 0) return
      ratio = boundedCalibrationRatio(actualInputTokens / estimatedTokens)
      if (estimatedTokens >= 128) {
        try {
          recordRatio?.(ratio)
        } catch {
          // A host-side calibration cache must not interrupt a successful provider response.
        }
      }
    },
    calibrate(tokens) {
      return Math.ceil(tokens * ratio)
    },
    effectiveBudget(budget) {
      return Math.max(1, Math.floor(budget / ratio))
    },
    ratio() {
      return ratio
    }
  }
}
