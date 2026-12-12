// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Live2DWorkbench } from '../Workbench'
import { LayerView, PreparationView, PsdView, RigView } from '../views'

describe('Live2D workbench-aligned module layout', () => {
  it('exports the workbench shell and all four stage views as components', () => {
    expect(Live2DWorkbench).toBeTypeOf('function')
    expect(PreparationView).toBeTypeOf('function')
    expect(LayerView).toBeTypeOf('function')
    expect(PsdView).toBeTypeOf('function')
    expect(RigView).toBeTypeOf('function')
  })
})
