import { describe, expect, it } from 'vitest'
import { live2dLayerOptimizeDefinition } from './agent-definitions'

describe('layer agent prompts', () => {
  it('requires a user-facing summary in the coordinator output', () => {
    expect(live2dLayerOptimizeDefinition.systemPolicy).toContain('Simplified Chinese (zh-CN)')
    expect(live2dLayerOptimizeDefinition.systemPolicy).toContain('evidence.summary')
  })
})
