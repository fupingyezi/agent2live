import { describe, expect, it } from 'vitest'
import { resolveMessageBudget, resolveTokenBudget } from '../resolve'

describe('resolveMessageBudget', () => {
  it('falls back to the conservative default when the model window is unknown', () => {
    const resolved = resolveMessageBudget({
      definitionLimits: { maxWallTimeMs: 60_000 },
      capabilities: null
    })
    expect(resolved).toMatchObject({
      messageBudgetTokens: 32_000,
      source: 'fallback',
      clamped: null,
      windowUnknown: true
    })
  })

  it('derives the message budget from the model window minus the reserved completion', () => {
    const resolved = resolveMessageBudget({
      definitionLimits: { maxWallTimeMs: 60_000, maxOutputTokens: 65_536 },
      capabilities: { contextWindowTokens: 1_000_000 }
    })
    expect(resolved).toMatchObject({
      reservedCompletionTokens: 20_000,
      messageBudgetTokens: 980_000,
      source: 'window',
      clamped: null,
      windowUnknown: false
    })
  })

  it('keeps an explicit context cap when it is below the window ceiling', () => {
    const resolved = resolveMessageBudget({
      definitionLimits: { maxWallTimeMs: 60_000, contextBudgetTokens: 96_000 },
      capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 65_536 }
    })
    expect(resolved).toMatchObject({
      messageBudgetTokens: 96_000,
      source: 'explicit',
      clamped: null
    })
  })

  it('clamps an explicit cap that exceeds the model window and records the clamp', () => {
    const resolved = resolveMessageBudget({
      definitionLimits: { maxWallTimeMs: 60_000, contextBudgetTokens: 1_200_000 },
      capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 65_536 }
    })
    expect(resolved).toMatchObject({
      messageBudgetTokens: 980_000,
      source: 'explicit',
      clamped: { requested: 1_200_000, ceiling: 980_000 }
    })
  })

  it('uses the provider output cap when the definition leaves max output open', () => {
    const resolved = resolveMessageBudget({
      definitionLimits: { maxWallTimeMs: 60_000 },
      capabilities: { contextWindowTokens: 200_000, maxOutputTokens: 8_000 }
    })
    expect(resolved).toMatchObject({
      reservedCompletionTokens: 8_000,
      messageBudgetTokens: 192_000,
      source: 'window'
    })
  })
})

describe('resolveTokenBudget', () => {
  it('has no token budget without an explicit limit or rolloutBudget limit', () => {
    expect(resolveTokenBudget({})).toEqual({ tokenBudget: undefined, sources: [] })
  })

  it('uses the definition budget when no rolloutBudget limit exists', () => {
    expect(resolveTokenBudget({ tokenBudget: 500_000 })).toEqual({
      tokenBudget: 500_000,
      sources: ['definition']
    })
  })

  it('takes the lower of the definition budget and the shared rolloutBudget limit', () => {
    expect(resolveTokenBudget({ tokenBudget: 200_000, rolloutTokenLimit: 500_000 })).toEqual({
      tokenBudget: 200_000,
      sources: ['definition']
    })
    expect(resolveTokenBudget({ tokenBudget: 500_000, rolloutTokenLimit: 300_000 })).toEqual({
      tokenBudget: 300_000,
      sources: ['rollout_budget']
    })
  })
})
