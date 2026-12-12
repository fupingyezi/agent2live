import { describe, expect, it } from 'vitest'
import { createBudgetLedger } from '../ledger'

describe('BudgetLedger', () => {
  it('starts from recovered usage', () => {
    const ledger = createBudgetLedger({ usd: 1, tokens: 100 }, { usd: 0.4, tokens: 60 })
    expect(ledger.snapshot()).toEqual({ usd: 0.4, tokens: 60 })
    ledger.charge({ inputTokens: 20, outputTokens: 20, costUsd: 0.1 })
    expect(ledger.snapshot()).toEqual({ usd: 0.5, tokens: 100 })
    expect(ledger.exhausted()).toBe(true)
  })

  it('accumulates usage across runs', () => {
    const ledger = createBudgetLedger({ usd: 1, tokens: 1000 })
    ledger.charge({ inputTokens: 100, outputTokens: 50, costUsd: 0.2 })
    ledger.charge({ inputTokens: 100, outputTokens: 50, costUsd: 0.2 })
    expect(ledger.snapshot()).toEqual({ usd: 0.4, tokens: 300 })
    expect(ledger.exhausted()).toBe(false)
  })

  it('exhausts when the usd budget is exceeded', () => {
    const ledger = createBudgetLedger({ usd: 0.1 })
    ledger.charge({ inputTokens: 0, outputTokens: 0, costUsd: 0.2 })
    expect(ledger.exhausted()).toBe(true)
  })

  it('exhausts when the token budget is exceeded', () => {
    const ledger = createBudgetLedger({ tokens: 10 })
    ledger.charge({ inputTokens: 6, outputTokens: 6, costUsd: null })
    expect(ledger.exhausted()).toBe(true)
  })

  it('never exhausts without limits', () => {
    const ledger = createBudgetLedger()
    ledger.charge({ inputTokens: 1_000_000, outputTokens: 1_000_000, costUsd: 100 })
    expect(ledger.exhausted()).toBe(false)
  })
})
