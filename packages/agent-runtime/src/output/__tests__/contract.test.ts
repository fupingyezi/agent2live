import { describe, expect, it } from 'vitest'
import { promptSuggestionOutputSchema } from '@agent2live/contracts'
import { compileOutputContract } from '../contract'

describe('output contract', () => {
  it('exposes evidence item structure and integer priority to the model', () => {
    const contract = compileOutputContract(promptSuggestionOutputSchema, 'prompt-suggestion-proposal/1')
    expect(contract.schemaHash).toMatch(/^[0-9a-f]{64}$/)
    expect(contract.promptText).toContain('prompt-suggestion-proposal/1')
    expect(contract.promptText).toContain('assetId')
    expect(contract.promptText).toContain('priority')
    expect(contract.promptText).toContain('additionalProperties')
    expect(contract.jsonSchema).toMatchObject({ type: 'object' })
  })

  it('produces a stable hash for the same schema', () => {
    const first = compileOutputContract(promptSuggestionOutputSchema, 'prompt-suggestion-proposal/1')
    const second = compileOutputContract(promptSuggestionOutputSchema, 'prompt-suggestion-proposal/1')
    expect(first.schemaHash).toBe(second.schemaHash)
    expect(first.promptText).toBe(second.promptText)
  })
})
