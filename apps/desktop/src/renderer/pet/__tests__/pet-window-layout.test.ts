import { describe, expect, it } from 'vitest'
import {
  PET_COMPLETE_BUBBLE_HEIGHT,
  PET_HOVER_MENU_HEIGHT,
  PET_OVERLAY_GAP,
  PET_OVERLAY_HEAD_GAP,
  PET_OVERLAY_MENU_OFFSET,
  petOverlayOffsets
} from '../pet-window-layout'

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

  it('clears the flipped menu zone before stacking downward', () => {
    const flipped = petOverlayOffsets({ barVisible: true, bubbleVisible: true, menuVisible: true })
    const menuBottom = PET_OVERLAY_MENU_OFFSET + PET_HOVER_MENU_HEIGHT + PET_OVERLAY_GAP
    expect(flipped.bubbleTop).toBe(menuBottom)
    expect(flipped.barTop).toBe(menuBottom + PET_COMPLETE_BUBBLE_HEIGHT + PET_OVERLAY_GAP)
  })
})
