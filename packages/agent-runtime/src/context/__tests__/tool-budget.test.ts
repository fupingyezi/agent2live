import { describe, expect, it } from 'vitest'
import { estimateToolTokens, fitSkillDirectory, toolDirectoryBudget } from '../tool-budget'

describe('tool context budget', () => {
  it('counts complete JSON schema and uses token-based directory caps', () => {
    expect(estimateToolTokens([])).toBe(0)
    expect(
      estimateToolTokens([{ name: 'a', description: '中文'.repeat(1000), parametersJson: {} }])
    ).toBeGreaterThan(1000)
    expect(toolDirectoryBudget(32_000)).toBe(320)
    expect(toolDirectoryBudget(180_000)).toBe(1800)
  })
  it('keeps bound skill identities when descriptions exceed the soft quota', () => {
    const sections = [{ id: 'skill:example@1.0.0', kind: 'summary' as const, text: '描述'.repeat(2000) }]
    const result = fitSkillDirectory(sections, 32_000)
    expect(result[0]?.id).toBe(sections[0]?.id)
    expect(result[0]?.text).toContain('skill.read_instructions')
    expect(result[0]?.text.length).toBeLessThan(200)
  })
})

it('falls back to the complete generic envelope if a model estimate is invalid', () => {
  const tools = [{ name: 'test', description: 'test', parametersJson: {} }]
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(estimateToolTokens(tools, () => invalid)).toBe(estimateToolTokens(tools))
  }
  expect(
    estimateToolTokens(tools, () => {
      throw new Error('unknown model')
    })
  ).toBe(estimateToolTokens(tools))
  expect(estimateToolTokens(tools, () => 123.4)).toBe(124)
})
