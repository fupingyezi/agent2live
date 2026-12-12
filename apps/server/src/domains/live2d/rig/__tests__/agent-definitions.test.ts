import { describe, expect, it } from 'vitest'
import { live2dRigOptimizeDefinition } from '../agent-definitions'

describe('rig agent prompts', () => {
  it('requires a user-facing summary in the coordinator output', () => {
    expect(live2dRigOptimizeDefinition.systemPolicy).toContain('Simplified Chinese (zh-CN)')
    expect(live2dRigOptimizeDefinition.systemPolicy).toContain('evidence.summary')
  })
})
