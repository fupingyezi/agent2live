import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../../loop/messages'
import {
  AUTO_COMPACT_THRESHOLD_RATIO,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  MEDIA_TOKEN_ESTIMATE,
  SESSION_COMPACT_RATIO,
  SESSION_TAIL_RATIO,
  autoCompactThresholdTokens,
  estimateHistoryTokens,
  createTokenCalibrator,
  estimateTokens,
  mediaTokenEstimate
} from '../tokens'

describe('autoCompactThresholdTokens', () => {
  it('reserves a 75 percent summary trigger and a 20 percent recent window', () => {
    expect(SESSION_COMPACT_RATIO).toBe(0.75)
    expect(SESSION_TAIL_RATIO).toBe(0.2)
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS * SESSION_COMPACT_RATIO).toBe(24_000)
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS * SESSION_TAIL_RATIO).toBe(6_400)
  })

  it('derives the trigger from the default budget', () => {
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS).toBe(32_000)
    expect(AUTO_COMPACT_THRESHOLD_RATIO).toBe(0.85)
    expect(autoCompactThresholdTokens()).toBe(27_200)
    expect(autoCompactThresholdTokens(32_000)).toBe(27_200)
  })

  it('scales with the declared budget without an absolute cap', () => {
    expect(autoCompactThresholdTokens(60_000)).toBe(51_000)
    expect(autoCompactThresholdTokens(400_000)).toBe(340_000)
  })

  it('leaves smaller budgets proportional', () => {
    expect(autoCompactThresholdTokens(10_000)).toBe(8_500)
  })
})

describe('estimateHistoryTokens', () => {
  it('counts assistant tool-call names and serialized arguments in history', () => {
    const calls = [
      { id: 'call_1', name: 'custom.lookup', argumentsJson: JSON.stringify({ query: 'x'.repeat(1000) }) }
    ]
    expect(estimateHistoryTokens([{ role: 'assistant', text: '', toolCalls: calls }])).toBe(
      estimateTokens(JSON.stringify(calls))
    )
  })

  it('counts CJK text above the legacy three-characters-per-token estimate', () => {
    expect(estimateTokens('你好世界')).toBe(3)
    expect(estimateTokens('abcdef')).toBe(2)
  })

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
    const sizedImage: AgentMessage[] = [
      {
        role: 'user',
        text: '',
        images: [
          {
            assetId: 'ast_2',
            mimeType: 'image/png',
            data: Buffer.alloc(0),
            hash: 'b'.repeat(64),
            width: 2_048,
            height: 2_048
          }
        ]
      }
    ]
    expect(mediaTokenEstimate(2_048, 2_048)).toBe(5_593)
    expect(estimateHistoryTokens(sizedImage)).toBe(5_593)
    const mixed: AgentMessage[] = [
      { role: 'user', text: 'abc' },
      { role: 'tool', toolCallId: 'c1', text: 'abcdef' }
    ]
    expect(estimateHistoryTokens(mixed)).toBe(4)
  })
})

it('seeds an independent run from model calibration and reports only valid usage observations', () => {
  const ratios: number[] = []
  const calibrator = createTokenCalibrator(1.5, (ratio) => ratios.push(ratio))
  expect(calibrator.effectiveBudget(3000)).toBe(2000)
  calibrator.observe(100, Number.NaN)
  calibrator.observe(Number.POSITIVE_INFINITY, 100)
  expect(calibrator.ratio()).toBe(1.5)
  calibrator.observe(200, 400)
  expect(calibrator.ratio()).toBe(2)
  expect(ratios).toEqual([2])
})

it('keeps small-sample and failing observer calibration isolated from other runs', () => {
  const ratios: number[] = []
  const calibrator = createTokenCalibrator(1, (ratio) => {
    ratios.push(ratio)
    throw new Error('cache unavailable')
  })
  calibrator.observe(10, 100)
  expect(calibrator.ratio()).toBe(4)
  expect(ratios).toEqual([])
  expect(() => calibrator.observe(200, 400)).not.toThrow()
  expect(calibrator.ratio()).toBe(2)
  expect(ratios).toEqual([2])
})
