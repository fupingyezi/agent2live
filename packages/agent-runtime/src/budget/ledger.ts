import type { AgentUsage } from '../contracts'

/**
 * 父 run 与全部子 run 共享的累计预算。累计值只增不减，
 * 多个 run 并发记账时以总量判定耗尽，而不是按单个 run 的消耗。
 */
export interface BudgetLedger {
  charge(usage: AgentUsage | null): void
  exhausted(): boolean
  /** 用量达到限额的给定比例；未设限额的账本永远返回 false。 */
  nearExhaustion(ratio: number): boolean
  snapshot(): { usd: number; tokens: number }
}

/** 未配置限额的账本永远可用；初始值来自恢复前的持久 usage。 */
export function createBudgetLedger(
  limits?: { usd?: number; tokens?: number },
  initial: { usd?: number; tokens?: number } = {}
): BudgetLedger {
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
    nearExhaustion(ratio) {
      if (!limits) return false
      if (limits.usd !== undefined && usd >= limits.usd * ratio) return true
      if (limits.tokens !== undefined && tokens >= limits.tokens * ratio) return true
      return false
    },
    snapshot() {
      return { usd, tokens }
    }
  }
}
