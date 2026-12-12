import { describe, expect, expectTypeOf, it } from 'vitest'
import type { PromptModalsController } from '../usePromptModals'

describe('usePromptModals', () => {
  it('exposes Modal naming through its controller contract', () => {
    const blockModal: keyof PromptModalsController = 'blockModal'

    expectTypeOf<PromptModalsController>().toMatchTypeOf<{
      blockModal: unknown
      modalSaving: boolean
      modalError: string | null
    }>()
    expect(blockModal).toBe('blockModal')
  })
})
