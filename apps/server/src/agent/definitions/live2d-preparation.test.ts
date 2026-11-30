import { describe, expect, it } from 'vitest'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import { live2dBoardPromptDefinition } from './live2d-preparation'

describe('live2dBoardPromptDefinition', () => {
  it('requires the final prompt value to use Simplified Chinese', () => {
    expect(validateAgentDefinition(live2dBoardPromptDefinition)).toEqual([])
    expect(live2dBoardPromptDefinition.systemPolicy).toContain(
      'The JSON prompt value must be written entirely in Simplified Chinese (zh-CN)'
    )
  })
})
