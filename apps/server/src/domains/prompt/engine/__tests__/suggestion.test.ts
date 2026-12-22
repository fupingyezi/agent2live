import { describe, expect, it } from 'vitest'
import { specFixture } from '../../../../../tests/fixtures/spec'
import { parseSuggestionOutput, validateSuggestionOutput } from '../suggestion'

function block(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'hair.silver',
    category: 'hair',
    label: '银白长发',
    text: '银白长发',
    weight: 1,
    locked: false,
    confidence: 0.8,
    evidence: [],
    source: 'ai-suggestion',
    priority: 0,
    requirementRefs: [],
    materialRefs: [],
    ...overrides
  }
}

describe('parseSuggestionOutput', () => {
  it('rejects source URLs embedded in drawing instructions', () => {
    const output = parseSuggestionOutput(
      JSON.stringify({
        operations: [{ op: 'add', block: block({ text: '针织纹理 https://example.org/knit' }) }],
        warnings: []
      })
    )
    expect(() => validateSuggestionOutput(specFixture(), output)).toThrow(/suggestion/i)
  })

  it('accepts a complete model judgement', () => {
    const output = parseSuggestionOutput(
      JSON.stringify({
        operations: [{ op: 'add', block: block() }],
        warnings: []
      })
    )
    expect(output.operations).toHaveLength(1)
  })

  it('rejects missing confidence and weight instead of inventing them', () => {
    const missingConfidence = block()
    delete missingConfidence.confidence
    expect(() =>
      parseSuggestionOutput(
        JSON.stringify({
          operations: [{ op: 'add', block: missingConfidence }],
          warnings: []
        })
      )
    ).toThrow(/suggestion/i)

    const missingWeight = block()
    delete missingWeight.weight
    expect(() =>
      parseSuggestionOutput(
        JSON.stringify({
          operations: [{ op: 'add', block: missingWeight }],
          warnings: []
        })
      )
    ).toThrow(/suggestion/i)
  })
})
