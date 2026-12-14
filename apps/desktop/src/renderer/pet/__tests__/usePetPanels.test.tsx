// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import { usePetPanels } from '../hooks'

const bridge = vi.hoisted(() => ({
  setPetBounds: vi.fn().mockResolvedValue({}),
  setPetInteractive: vi.fn().mockResolvedValue({})
}))

const windowConfig = {
  x: 100,
  y: 200,
  displayId: 1,
  scale: 1,
  clickThrough: false
}

function runtime(): PetRuntimeDto {
  return { petId: 'pet_1', window: windowConfig } as unknown as PetRuntimeDto
}

beforeEach(() => {
  bridge.setPetBounds.mockClear()
  bridge.setPetInteractive.mockClear()
  Object.defineProperty(window, 'agent2live', {
    configurable: true,
    value: { setPetBounds: bridge.setPetBounds, setPetInteractive: bridge.setPetInteractive }
  })
})

afterEach(() => {
  cleanup()
})

describe('usePetPanels', () => {
  it('opens and closes one panel through the bounds bridge', async () => {
    const { result } = renderHook(() =>
      usePetPanels({ runtime: runtime(), baseSize: { width: 320, height: 480 } })
    )

    await act(async () => {
      await result.current.openPanel('conversation')
    })

    expect(result.current.panel).toBe('conversation')
    expect(bridge.setPetBounds).toHaveBeenCalledWith({
      width: 320,
      height: 480,
      config: windowConfig,
      panel: { width: 450, height: 636, side: 'above' }
    })
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(true)

    await act(async () => {
      await result.current.closePanel()
    })

    expect(result.current.panel).toBeNull()
    expect(bridge.setPetBounds).toHaveBeenLastCalledWith({
      width: 320,
      height: 480,
      config: windowConfig,
      panel: null
    })
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(true)
  })
})
