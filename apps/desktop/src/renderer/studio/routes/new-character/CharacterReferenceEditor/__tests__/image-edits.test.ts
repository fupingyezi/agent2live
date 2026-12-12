import { describe, expect, it } from 'vitest'
import { isCropSelectionUsable, selectionFromPoints, toSourceCropRect } from '../image-edits'

describe('selectionFromPoints', () => {
  it('normalizes a drag in any direction', () => {
    expect(selectionFromPoints({ x: 30, y: 40 }, { x: 10, y: 10 })).toEqual({
      x: 10,
      y: 10,
      width: 20,
      height: 30
    })
  })
})

describe('isCropSelectionUsable', () => {
  it('requires both dimensions to reach the display threshold', () => {
    expect(isCropSelectionUsable({ x: 0, y: 0, width: 8, height: 8 })).toBe(true)
    expect(isCropSelectionUsable({ x: 0, y: 0, width: 7, height: 40 })).toBe(false)
  })
})

describe('toSourceCropRect', () => {
  it('scales display selections to source pixels', () => {
    expect(
      toSourceCropRect(
        { x: 10, y: 20, width: 100, height: 50 },
        { width: 200, height: 100 },
        { width: 400, height: 200 }
      )
    ).toEqual({ x: 20, y: 40, width: 200, height: 100 })
  })

  it('clamps to the source bounds', () => {
    expect(
      toSourceCropRect(
        { x: 195, y: 95, width: 10, height: 10 },
        { width: 200, height: 100 },
        { width: 400, height: 200 }
      )
    ).toEqual({ x: 390, y: 190, width: 10, height: 10 })
  })

  it('returns null when the display area is empty', () => {
    expect(
      toSourceCropRect(
        { x: 0, y: 0, width: 10, height: 10 },
        { width: 0, height: 100 },
        { width: 400, height: 200 }
      )
    ).toBeNull()
  })
})
