import { describe, expect, it } from 'vitest'
import { billableTokensOf, cachedInputTokensOf, createRolloutBudget } from '../rollout-budget'

describe('billableTokensOf', () => {
  it('counts uncached input plus output', () => {
    expect(billableTokensOf({ inputTokens: 100, outputTokens: 20 })).toBe(120)
    expect(billableTokensOf({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 })).toBe(40)
  })

  it('clamps cached tokens into [0, input] and treats missing input as zero', () => {
    expect(cachedInputTokensOf({ inputTokens: 100, cachedInputTokens: 150 })).toBe(100)
    expect(cachedInputTokensOf({ inputTokens: 100, cachedInputTokens: -5 })).toBe(0)
    expect(billableTokensOf({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 150 })).toBe(20)
    expect(billableTokensOf({ inputTokens: null, outputTokens: 20, cachedInputTokens: 50 })).toBe(20)
    expect(billableTokensOf(null)).toBe(0)
  })
})

describe('RolloutBudget', () => {
  it('starts from recovered usage and charges billable tokens', () => {
    const rolloutBudget = createRolloutBudget({ tokens: 100 }, { tokens: 60 })
    expect(rolloutBudget.snapshot()).toEqual({ tokens: 60 })
    rolloutBudget.charge({ inputTokens: 20, outputTokens: 20, cachedInputTokens: 10 })
    expect(rolloutBudget.snapshot()).toEqual({ tokens: 90 })
    expect(rolloutBudget.exhausted()).toBe(false)
    rolloutBudget.charge({ inputTokens: 10, outputTokens: 5 })
    expect(rolloutBudget.snapshot()).toEqual({ tokens: 105 })
    expect(rolloutBudget.exhausted()).toBe(true)
  })

  it('accumulates cached usage as billable across runs', () => {
    const rolloutBudget = createRolloutBudget({ tokens: 1000 })
    rolloutBudget.charge({ inputTokens: 100, outputTokens: 50, cachedInputTokens: 80 })
    rolloutBudget.charge({ inputTokens: 100, outputTokens: 50, cachedInputTokens: 80 })
    expect(rolloutBudget.snapshot()).toEqual({ tokens: 140 })
    expect(rolloutBudget.limitTokens()).toBe(1000)
    expect(rolloutBudget.exhausted()).toBe(false)
  })

  it('triggers the reminder ratio based on billable tokens', () => {
    const rolloutBudget = createRolloutBudget({ tokens: 100 })
    rolloutBudget.charge({ inputTokens: 100, outputTokens: 0, cachedInputTokens: 30 })
    expect(rolloutBudget.reminderDue(0.8)).toBe(false)
    rolloutBudget.charge({ inputTokens: 20, outputTokens: 0, cachedInputTokens: 10 })
    expect(rolloutBudget.reminderDue(0.8)).toBe(true)
  })

  it('never exhausts without limits', () => {
    const rolloutBudget = createRolloutBudget()
    rolloutBudget.charge({ inputTokens: 1_000_000, outputTokens: 1_000_000 })
    expect(rolloutBudget.exhausted()).toBe(false)
    expect(rolloutBudget.limitTokens()).toBeUndefined()
  })
})
