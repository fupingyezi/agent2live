import { describe, expect, it } from 'vitest'
import {
  PET_COMPLETE_BUBBLE_HEIGHT,
  PET_HOVER_MENU_HEIGHT,
  PET_OVERLAY_GAP,
  PET_OVERLAY_HEAD_GAP,
  flippedFromState,
  flippedModelBottom,
  petOverlayOffsets
} from '../pet-window-layout'
import { petWindowState } from './window-state'

describe('petOverlayOffsets', () => {
  it('anchors the status bar to the head when nothing else is visible', () => {
    expect(petOverlayOffsets({ barVisible: true, bubbleVisible: false, menuVisible: false })).toEqual({
      barBottom: PET_OVERLAY_HEAD_GAP,
      bubbleBottom: null,
      barTop: PET_OVERLAY_HEAD_GAP,
      bubbleTop: null
    })
  })

  it('stack layers upward when the hover menu and completion bubble appear', () => {
    const menuOnly = petOverlayOffsets({ barVisible: true, bubbleVisible: false, menuVisible: true })
    expect(menuOnly.barBottom).toBe(PET_OVERLAY_HEAD_GAP + PET_HOVER_MENU_HEIGHT + PET_OVERLAY_GAP)
    const stacked = petOverlayOffsets({ barVisible: true, bubbleVisible: true, menuVisible: true })
    const bubbleBottom = PET_OVERLAY_HEAD_GAP + PET_HOVER_MENU_HEIGHT + PET_OVERLAY_GAP
    expect(stacked.bubbleBottom).toBe(bubbleBottom)
    expect(stacked.barBottom).toBe(bubbleBottom + PET_COMPLETE_BUBBLE_HEIGHT + PET_OVERLAY_GAP)
    expect(stacked.barTop).toBeGreaterThan(stacked.bubbleTop!)
  })

  it('places the bubble right above the head when the bar is hidden', () => {
    expect(petOverlayOffsets({ barVisible: false, bubbleVisible: true, menuVisible: false })).toMatchObject({
      barBottom: null,
      bubbleBottom: PET_OVERLAY_HEAD_GAP,
      bubbleTop: PET_OVERLAY_HEAD_GAP
    })
  })

  it('mirrors the downward stack from the model bottom with the same gaps', () => {
    const flipped = petOverlayOffsets({ barVisible: true, bubbleVisible: true, menuVisible: true })
    const menuBottom = PET_OVERLAY_HEAD_GAP + PET_HOVER_MENU_HEIGHT + PET_OVERLAY_GAP
    expect(flipped.bubbleTop).toBe(menuBottom)
    expect(flipped.barTop).toBe(menuBottom + PET_COMPLETE_BUBBLE_HEIGHT + PET_OVERLAY_GAP)
    expect(flipped.bubbleTop).toBe(flipped.bubbleBottom)
    expect(flipped.barTop).toBe(flipped.barBottom)
  })
})

describe('flippedModelBottom', () => {
  it('locates the model bottom inside the overlay area below the canvas', () => {
    expect(flippedModelBottom({ bottom: 220, viewport: { width: 220, height: 228 } })).toBe(-8)
    expect(flippedModelBottom({ bottom: 110, viewport: { width: 220, height: 228 } })).toBe(-118)
  })
})

describe('flippedFromState', () => {
  it('returns the flip layout carried by the window state', () => {
    const state = petWindowState({ flipped: { horizontal: true, vertical: true } })
    expect(flippedFromState(state)).toEqual({ horizontal: true, vertical: true })
  })

  it('falls back to the unflipped layout when the state is unavailable', () => {
    expect(flippedFromState(null)).toEqual({ horizontal: false, vertical: false })
    expect(flippedFromState(undefined)).toEqual({ horizontal: false, vertical: false })
  })
})
