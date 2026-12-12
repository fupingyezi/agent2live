import { describe, expect, it } from 'vitest'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import { live2dBoardPromptDefinition, live2dPreparationPlanDefinition } from '../agent-definitions'

describe('live2dBoardPromptDefinition', () => {
  it('requires the final prompt value to use Simplified Chinese', () => {
    expect(validateAgentDefinition(live2dBoardPromptDefinition)).toEqual([])
    expect(live2dBoardPromptDefinition.systemPolicy).toContain(
      'The JSON prompt value must be written entirely in Simplified Chinese (zh-CN)'
    )
  })
})

describe('live2dPreparationPlanDefinition', () => {
  it('requires a user-facing summary', () => {
    expect(live2dPreparationPlanDefinition.systemPolicy).toContain('Simplified Chinese (zh-CN)')
    expect(live2dPreparationPlanDefinition.systemPolicy).toContain('1-2 sentences describing the plan')
  })
})
