import type { AgentUsage } from '../loop/messages'

/** 把 provider 上报的缓存命中输入 token 收敛到 [0, inputTokens]；未上报按 0。 */
export function cachedInputTokensOf(usage: Pick<AgentUsage, 'inputTokens' | 'cachedInputTokens'>): number {
  const input = Math.max(0, finiteOrZero(usage.inputTokens))
  const cached = finiteOrZero(usage.cachedInputTokens)
  if (cached <= 0) return 0
  return Math.min(Math.floor(cached), Math.floor(input))
}

/** 计费 token：未命中缓存的输入 + 输出；缓存命中部分不重复计入账本。 */
export function billableTokensOf(usage: AgentUsage | null | undefined): number {
  if (!usage) return 0
  const input = Math.max(0, finiteOrZero(usage.inputTokens))
  const cached = cachedInputTokensOf(usage)
  const output = Math.max(0, finiteOrZero(usage.outputTokens))
  return input - cached + output
}

function finiteOrZero(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return value
}

/**
 * 父 run 与全部子 run 共享的累计预算。累计值只增不减，
 * 多个 run 并发记账时以总量判定耗尽，而不是按单个 run 的消耗。
 */
export interface RolloutBudget {
  charge(usage: AgentUsage | null): void
  exhausted(): boolean
  /** 用量达到限额的给定比例（预算提醒）；未设限额的账本永远返回 false。 */
  reminderDue(ratio: number): boolean
  /** 共享预算的 token 上限；未设 token 限额时返回 undefined。 */
  limitTokens(): number | undefined
  snapshot(): { tokens: number }
}

/** 未配置限额的共享预算永远可用；初始值来自恢复前的持久 usage。 */
export function createRolloutBudget(
  limits?: { tokens?: number },
  initial: { tokens?: number } = {}
): RolloutBudget {
  let tokens = initial.tokens ?? 0
  return {
    charge(usage) {
      tokens += billableTokensOf(usage)
    },
    exhausted() {
      if (!limits) return false
      if (limits.tokens !== undefined && tokens >= limits.tokens) return true
      return false
    },
    reminderDue(ratio) {
      if (!limits) return false
      if (limits.tokens !== undefined && tokens >= limits.tokens * ratio) return true
      return false
    },
    limitTokens() {
      return limits?.tokens
    },
    snapshot() {
      return { tokens }
    }
  }
}
