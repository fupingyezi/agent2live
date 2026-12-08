import { describe, expect, it } from 'vitest'
import { live2DExperienceAction } from '../experience'

const GROUPS = ['Idle', 'Blink', 'Nod', 'Shake']

describe('live2DExperienceAction', () => {
  it('maps idle to the idle motion group', () => {
    expect(live2DExperienceAction('idle', GROUPS, [])).toEqual({ kind: 'motion', group: 'Idle' })
    expect(live2DExperienceAction('idle', [], [])).toEqual({ kind: 'none' })
  })

  it('prefers blink and talk motion groups when the model declares them', () => {
    expect(live2DExperienceAction('blink', GROUPS, [])).toEqual({ kind: 'motion', group: 'Blink' })
    expect(live2DExperienceAction('mouth', ['Idle', 'Talk'], [])).toEqual({
      kind: 'motion',
      group: 'Talk'
    })
  })

  it('falls back to driving mouth and blink parameters when no motion group matches', () => {
    expect(live2DExperienceAction('blink', ['Idle'], [])).toEqual({ kind: 'blink' })
    expect(live2DExperienceAction('mouth', ['Idle'], [])).toEqual({ kind: 'mouth' })
  })

  it('maps nod and wave onto matching motion groups', () => {
    expect(live2DExperienceAction('nod', GROUPS, [])).toEqual({ kind: 'motion', group: 'Nod' })
    expect(live2DExperienceAction('wave', ['Idle', 'Wave'], [])).toEqual({
      kind: 'motion',
      group: 'Wave'
    })
    expect(live2DExperienceAction('wave', GROUPS, [])).toEqual({ kind: 'motion', group: 'Shake' })
    expect(live2DExperienceAction('wave', ['Idle', 'Blink'], [])).toEqual({ kind: 'none' })
  })

  it('uses the first declared expression and reports missing expressions', () => {
    expect(live2DExperienceAction('expression', GROUPS, ['Smile', 'Sad'])).toEqual({
      kind: 'expression',
      name: 'Smile'
    })
    expect(live2DExperienceAction('expression', GROUPS, [])).toEqual({ kind: 'none' })
  })
})
