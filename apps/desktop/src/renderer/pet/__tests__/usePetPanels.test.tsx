// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { PetRuntimeDto } from '@agent2live/contracts'
import { usePetPanels } from '../hooks'
import { petWindowState } from './window-state'

const bridge = vi.hoisted(() => ({
  setPetBounds: vi.fn(),
  setPetInteractive: vi.fn()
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
  bridge.setPetBounds.mockReset().mockResolvedValue(petWindowState())
  bridge.setPetInteractive.mockReset().mockResolvedValue(petWindowState())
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
      width: 336,
      height: 480 + 320,
      config: windowConfig,
      panel: { width: 452, height: 648 }
    })
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(true)

    await act(async () => {
      await result.current.closePanel()
    })

    expect(result.current.panel).toBeNull()
    expect(bridge.setPetBounds).toHaveBeenLastCalledWith({
      width: 336,
      height: 480 + 320,
      config: windowConfig,
      panel: { width: 452, height: 648 }
    })
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(true)
  })

  it('reports the initial unflipped layout for a panel request that keeps the default side', async () => {
    const onFlippedChange = vi.fn()
    const { result } = renderHook(() =>
      usePetPanels({
        runtime: runtime(),
        baseSize: { width: 320, height: 480 },
        onFlippedChange
      })
    )

    await act(async () => {
      await result.current.openPanel('conversation')
    })

    expect(onFlippedChange).toHaveBeenLastCalledWith({ horizontal: false, vertical: false })
  })

  it('reports the flip state returned for a panel request', async () => {
    bridge.setPetBounds.mockResolvedValueOnce(
      petWindowState({ flipped: { horizontal: true, vertical: false } })
    )
    const onFlippedChange = vi.fn()
    const { result } = renderHook(() =>
      usePetPanels({
        runtime: runtime(),
        baseSize: { width: 320, height: 480 },
        onFlippedChange
      })
    )

    await act(async () => {
      await result.current.openPanel('conversation')
    })

    expect(onFlippedChange).toHaveBeenLastCalledWith({ horizontal: true, vertical: false })
  })
})
