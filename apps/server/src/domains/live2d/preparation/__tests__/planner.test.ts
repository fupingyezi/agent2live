import { describe, expect, it } from 'vitest'
import type { TargetRequirements } from '@agent2live/contracts'
import { buildPreparationSpec } from '../planner'

const target: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: true,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

describe('buildPreparationSpec', () => {
  it('carries the target notes into the editable plan block', () => {
    const spec = buildPreparationSpec({ target: { ...target, notes: '保留披风轮廓' } })
    expect(spec.promptBlocks.find((block) => block.id === 'source.notes')).toMatchObject({
      category: 'notes',
      text: '保留披风轮廓',
      locked: false
    })
  })

  it('omits the notes block when the target notes are blank', () => {
    const spec = buildPreparationSpec({ target: { ...target, notes: '   ' } })
    expect(spec.promptBlocks.some((block) => block.id === 'source.notes')).toBe(false)
  })
})
