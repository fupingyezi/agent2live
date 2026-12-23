// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { usePetWindow, type PetWindowOptions } from '../hooks'
import { petWindowState } from './window-state'

const bridge = vi.hoisted(() => ({
  setPetInteractive: vi.fn(),
  movePetBy: vi.fn()
}))

function pointer(
  clientX: number,
  clientY: number,
  target: EventTarget = window,
  screenX = clientX,
  screenY = clientY
): ReactPointerEvent<HTMLElement> {
  return {
    button: 0,
    buttons: 1,
    clientX,
    clientY,
    screenX,
    screenY,
    target,
    preventDefault: vi.fn()
  } as unknown as ReactPointerEvent<HTMLElement>
}

function options(overrides: Partial<PetWindowOptions> = {}): PetWindowOptions {
  return {
    active: true,
    clickThrough: false,
    hitTest: () => true,
    menuHovered: () => false,
    onTap: vi.fn(),
    onMoveEnd: vi.fn(),
    ...overrides
  }
}

beforeEach(() => {
  bridge.setPetInteractive.mockReset().mockResolvedValue(petWindowState())
  bridge.movePetBy.mockReset().mockResolvedValue(petWindowState())
  Object.defineProperty(window, 'agent2live', {
    configurable: true,
    value: { setPetInteractive: bridge.setPetInteractive, movePetBy: bridge.movePetBy }
  })
})

afterEach(cleanup)

describe('usePetWindow', () => {
  it('keeps the window interactive in the transparent menu gap', () => {
    const { result } = renderHook(() =>
      usePetWindow(options({ hitTest: () => false, menuHovered: () => true }))
    )

    act(() => result.current.onPointerMove(pointer(50, 40)))

    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(true)
  })

  it('treats a six-pixel pointer move as a click, not a drag', () => {
    const onTap = vi.fn()
    const onMoveEnd = vi.fn()
    const { result } = renderHook(() => usePetWindow(options({ onTap, onMoveEnd })))

    act(() => {
      result.current.onPointerDown(pointer(20, 20))
      result.current.onPointerMove(pointer(23, 23))
      result.current.onPointerUp(pointer(23, 23))
    })

    expect(bridge.movePetBy).not.toHaveBeenCalled()
    expect(onTap).toHaveBeenCalledOnce()
    expect(onMoveEnd).not.toHaveBeenCalled()
  })

  it('moves the window and persists exactly once after a drag', async () => {
    const onMoveEnd = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => usePetWindow(options({ onMoveEnd })))

    act(() => {
      result.current.onPointerDown(pointer(20, 20, window, 120, 220))
      result.current.onPointerMove(pointer(40, 50, window, 140, 250))
      result.current.onPointerUp(pointer(40, 50, window, 140, 250))
    })

    await vi.waitFor(() => expect(onMoveEnd).toHaveBeenCalledOnce())
    expect(bridge.movePetBy).toHaveBeenCalledWith(20, 30)
  })

  it('reports the unflipped layout returned by a drag that stays away from the edges', async () => {
    const onFlipChange = vi.fn()
    const { result } = renderHook(() => usePetWindow(options({ onFlipChange })))

    act(() => {
      result.current.onPointerDown(pointer(20, 20, window, 120, 220))
      result.current.onPointerMove(pointer(40, 50, window, 140, 250))
      result.current.onPointerUp(pointer(40, 50, window, 140, 250))
    })

    await vi.waitFor(() => expect(onFlipChange).toHaveBeenCalledWith({ horizontal: false, vertical: false }))
  })

  it('reports the flip layout returned by a drag to the caller', async () => {
    const onFlipChange = vi.fn()
    bridge.movePetBy.mockResolvedValueOnce(petWindowState({ flipped: { horizontal: false, vertical: true } }))
    const { result } = renderHook(() => usePetWindow(options({ onFlipChange })))

    act(() => {
      result.current.onPointerDown(pointer(20, 20, window, 120, 220))
      result.current.onPointerMove(pointer(40, 50, window, 140, 250))
      result.current.onPointerUp(pointer(40, 50, window, 140, 250))
    })

    await vi.waitFor(() => expect(onFlipChange).toHaveBeenCalledWith({ horizontal: false, vertical: true }))
  })

  it('does not start a drag from an interactive button', () => {
    const button = document.createElement('button')
    button.dataset.interactive = 'true'
    const { result } = renderHook(() => usePetWindow(options()))

    act(() => result.current.onPointerDown(pointer(20, 20, button)))

    expect(bridge.movePetBy).not.toHaveBeenCalled()
  })
})

describe('usePetWindow recovery and focus', () => {
  it('keeps the recovery card interactive before a model is active', () => {
    const card = document.createElement('section')
    card.dataset.interactive = 'true'
    const { result } = renderHook(() => usePetWindow(options({ active: false, hitTest: () => false })))

    act(() => result.current.onPointerMove(pointer(20, 20, card)))
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(true)

    act(() => result.current.onPointerMove(pointer(20, 20, window)))
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(false)
  })

  it('keeps explicit click-through authoritative over the recovery card', () => {
    const card = document.createElement('section')
    card.dataset.interactive = 'true'
    const { result } = renderHook(() =>
      usePetWindow(options({ active: false, clickThrough: true, hitTest: () => false }))
    )

    act(() => result.current.onPointerMove(pointer(20, 20, card)))

    expect(bridge.setPetInteractive).not.toHaveBeenCalledWith(true)
  })

  it('restores pass-through on Escape and blur', () => {
    const { result } = renderHook(() => usePetWindow(options()))
    act(() => result.current.onPointerMove(pointer(20, 20)))
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(true)

    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(false)

    act(() => result.current.onPointerMove(pointer(20, 20)))
    act(() => window.dispatchEvent(new Event('blur')))
    expect(bridge.setPetInteractive).toHaveBeenLastCalledWith(false)
  })

  it('keeps explicit click-through enabled while the canvas has keyboard focus', () => {
    const { result } = renderHook(() => usePetWindow(options({ clickThrough: true, focusVisible: true })))

    expect(result.current.menuVisible).toBe(false)
    expect(bridge.setPetInteractive).not.toHaveBeenCalledWith(true)
  })
})
