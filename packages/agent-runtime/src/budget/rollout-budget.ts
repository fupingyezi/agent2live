import type { AgentUsage } from '../contracts'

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
  snapshot(): { usd: number; tokens: number }
}

/** 未配置限额的共享预算永远可用；初始值来自恢复前的持久 usage。 */
export function createRolloutBudget(
  limits?: { usd?: number; tokens?: number },
  initial: { usd?: number; tokens?: number } = {}
): RolloutBudget {
  let usd = initial.usd ?? 0
  let tokens = initial.tokens ?? 0
  return {
    charge(usage) {
      if (!usage) return
      usd += usage.costUsd ?? 0
      tokens += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
    },
    exhausted() {
      if (!limits) return false
      if (limits.usd !== undefined && usd >= limits.usd) return true
      if (limits.tokens !== undefined && tokens >= limits.tokens) return true
      return false
    },
    reminderDue(ratio) {
      if (!limits) return false
      if (limits.usd !== undefined && usd >= limits.usd * ratio) return true
      if (limits.tokens !== undefined && tokens >= limits.tokens * ratio) return true
      return false
    },
    limitTokens() {
      return limits?.tokens
    },
    snapshot() {
      return { usd, tokens }
    }
  }
}
