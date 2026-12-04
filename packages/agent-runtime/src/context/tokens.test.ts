import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../contracts'
import {
  COMPACTION_MAX_TRIGGER_TOKENS,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  MEDIA_TOKEN_ESTIMATE,
  SESSION_COMPACT_RATIO,
  SESSION_TAIL_RATIO,
  compactionTriggerTokens,
  estimateHistoryTokens,
  estimateTokens
} from './tokens'

describe('compactionTriggerTokens', () => {
  it('reserves a 75 percent summary trigger and a 20 percent recent window', () => {
    expect(SESSION_COMPACT_RATIO).toBe(0.75)
    expect(SESSION_TAIL_RATIO).toBe(0.2)
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS * SESSION_COMPACT_RATIO).toBe(24_000)
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS * SESSION_TAIL_RATIO).toBe(6_400)
  })

  it('derives the trigger from the default budget', () => {
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS).toBe(32_000)
    expect(compactionTriggerTokens()).toBe(19_200)
    expect(compactionTriggerTokens(32_000)).toBe(19_200)
  })

  it('caps the trigger at the absolute limit for large budgets', () => {
    expect(COMPACTION_MAX_TRIGGER_TOKENS).toBe(24_000)
    expect(compactionTriggerTokens(60_000)).toBe(24_000)
    expect(compactionTriggerTokens(400_000)).toBe(24_000)
  })

  it('scales below the cap with the declared budget', () => {
    expect(compactionTriggerTokens(10_000)).toBe(6_000)
  })
})

describe('estimateHistoryTokens', () => {
  it('counts text and image references on the same scale as assembly', () => {
    expect(estimateTokens('abcdef')).toBe(2)
    const imageOnly: AgentMessage[] = [
      {
        role: 'user',
        text: '',
        images: [
          {
            assetId: 'ast_1',
            mimeType: 'image/png',
            data: Buffer.alloc(0),
            hash: 'a'.repeat(64)
          }
        ]
      }
    ]
    expect(estimateHistoryTokens(imageOnly)).toBe(MEDIA_TOKEN_ESTIMATE)
    const mixed: AgentMessage[] = [
      { role: 'user', text: 'abc' },
      { role: 'tool', toolCallId: 'c1', text: 'abcdef' }
    ]
    expect(estimateHistoryTokens(mixed)).toBe(3)
  })
})
