import { describe, expect, it } from 'vitest'
import { createRolloutBudget } from '../rollout-budget'

describe('RolloutBudget', () => {
  it('starts from recovered usage', () => {
    const rolloutBudget = createRolloutBudget({ usd: 1, tokens: 100 }, { usd: 0.4, tokens: 60 })
    expect(rolloutBudget.snapshot()).toEqual({ usd: 0.4, tokens: 60 })
    rolloutBudget.charge({ inputTokens: 20, outputTokens: 20, costUsd: 0.1 })
    expect(rolloutBudget.snapshot()).toEqual({ usd: 0.5, tokens: 100 })
    expect(rolloutBudget.exhausted()).toBe(true)
  })

  it('accumulates usage across runs', () => {
    const rolloutBudget = createRolloutBudget({ usd: 1, tokens: 1000 })
    rolloutBudget.charge({ inputTokens: 100, outputTokens: 50, costUsd: 0.2 })
    rolloutBudget.charge({ inputTokens: 100, outputTokens: 50, costUsd: 0.2 })
    expect(rolloutBudget.snapshot()).toEqual({ usd: 0.4, tokens: 300 })
    expect(rolloutBudget.exhausted()).toBe(false)
  })

  it('exhausts when the usd budget is exceeded', () => {
    const rolloutBudget = createRolloutBudget({ usd: 0.1 })
    rolloutBudget.charge({ inputTokens: 0, outputTokens: 0, costUsd: 0.2 })
    expect(rolloutBudget.exhausted()).toBe(true)
  })

  it('exhausts when the token budget is exceeded', () => {
    const rolloutBudget = createRolloutBudget({ tokens: 10 })
    rolloutBudget.charge({ inputTokens: 6, outputTokens: 6, costUsd: null })
    expect(rolloutBudget.exhausted()).toBe(true)
  })

  it('never exhausts without limits', () => {
    const rolloutBudget = createRolloutBudget()
    rolloutBudget.charge({ inputTokens: 1_000_000, outputTokens: 1_000_000, costUsd: 100 })
    expect(rolloutBudget.exhausted()).toBe(false)
  })
})
