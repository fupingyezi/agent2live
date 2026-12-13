import { describe, expect, it } from 'vitest'
import {
  collapseToBase,
  expandForPanel,
  initialPetBounds,
  moveWithinWorkArea,
  resizeToModelBounds
} from '../pet-window-geometry'

const WORK_AREA = { x: 0, y: 0, width: 1440, height: 900 }

describe('initialPetBounds', () => {
  it('uses the lower-right corner for the uninitialized default position', () => {
    expect(
      initialPetBounds({ x: 0, y: 0, displayId: -1, scale: 1, clickThrough: false }, WORK_AREA, {
        width: 336,
        height: 578
      })
    ).toEqual({ x: 1084, y: 302, width: 336, height: 578 })
  })

  it('restores a visible saved position using the configured scale', () => {
    expect(
      initialPetBounds({ x: 200, y: 300, displayId: 1, scale: 1.5, clickThrough: false }, WORK_AREA, {
        width: 200,
        height: 400
      })
    ).toEqual({ x: 200, y: 300, width: 300, height: 600 })
  })

  it('falls back to the lower-right corner with 20px margins when the display is gone', () => {
    expect(
      initialPetBounds({ x: 2400, y: 100, displayId: 9, scale: 1, clickThrough: false }, WORK_AREA, {
        width: 336,
        height: 578
      })
    ).toEqual({ x: 1084, y: 302, width: 336, height: 578 })
  })

  it('clamps a partially visible saved position into the current work area', () => {
    expect(
      initialPetBounds({ x: 1350, y: 850, displayId: 1, scale: 1, clickThrough: false }, WORK_AREA, {
        width: 200,
        height: 200
      })
    ).toEqual({ x: 1240, y: 700, width: 200, height: 200 })
  })

  it('caps the base size to the current work area', () => {
    expect(
      initialPetBounds({ x: 0, y: 0, displayId: 1, scale: 2, clickThrough: false }, WORK_AREA, {
        width: 1000,
        height: 600
      })
    ).toEqual({ x: 0, y: 0, width: 1440, height: 900 })
  })
})

describe('resizeToModelBounds', () => {
  it('keeps the model bottom-center anchored', () => {
    expect(
      resizeToModelBounds({ x: 800, y: 200, width: 200, height: 500 }, { width: 300, height: 700 }, WORK_AREA)
    ).toEqual({ x: 750, y: 0, width: 300, height: 700 })
  })

  it('rounds fractional metrics and clamps to the work area', () => {
    expect(
      resizeToModelBounds(
        { x: 1150, y: 700, width: 250, height: 180 },
        { width: 300.4, height: 240.6 },
        WORK_AREA
      )
    ).toEqual({ x: 1125, y: 639, width: 300, height: 241 })
  })
})

describe('expandForPanel', () => {
  it('keeps the model bottom-center anchored when a panel expands left and up', () => {
    const base = { x: 1000, y: 300, width: 200, height: 500 }
    const next = expandForPanel(base, base, { side: 'left', width: 300, height: 700 }, WORK_AREA)

    expect(next).toEqual({ x: 700, y: 100, width: 500, height: 700 })
    expect({ x: next.x + 300, y: next.y + 200 }).toEqual({ x: base.x, y: base.y })
  })

  it('keeps the model at the bottom-right when a panel expands above', () => {
    const base = { x: 1000, y: 300, width: 200, height: 500 }

    expect(expandForPanel(base, base, { side: 'above', width: 300, height: 650 }, WORK_AREA)).toEqual({
      x: 900,
      y: 150,
      width: 300,
      height: 650
    })
  })

  it('expands right without moving the model screen position', () => {
    const base = { x: 600, y: 300, width: 200, height: 500 }

    expect(expandForPanel(base, base, { side: 'right', width: 300, height: 700 }, WORK_AREA)).toEqual({
      x: 600,
      y: 100,
      width: 500,
      height: 700
    })
  })

  it('does not shrink the model when a side panel is shorter than it', () => {
    const base = { x: 600, y: 300, width: 200, height: 500 }

    expect(expandForPanel(base, base, { side: 'right', width: 300, height: 120 }, WORK_AREA)).toEqual({
      x: 600,
      y: 300,
      width: 500,
      height: 500
    })
  })

  it('clips a right panel at the work-area edge instead of moving the model', () => {
    const base = { x: 1240, y: 300, width: 200, height: 500 }

    expect(expandForPanel(base, base, { side: 'right', width: 600, height: 500 }, WORK_AREA)).toEqual({
      x: 1240,
      y: 300,
      width: 200,
      height: 500
    })
  })

  it('clips upward expansion when the work area is shorter than the panel', () => {
    const base = { x: 1000, y: 500, width: 200, height: 400 }

    expect(expandForPanel(base, base, { side: 'left', width: 300, height: 1100 }, WORK_AREA)).toEqual({
      x: 700,
      y: 0,
      width: 500,
      height: 900
    })
  })
})

describe('collapseToBase', () => {
  it('returns the original base bounds, not the currently expanded bounds', () => {
    expect(
      collapseToBase(
        { x: 600, y: 0, width: 700, height: 900 },
        { x: 1000, y: 300, width: 200, height: 500 },
        WORK_AREA
      )
    ).toEqual({ x: 1000, y: 300, width: 200, height: 500 })
  })

  it('clamps a stale base after a display layout change', () => {
    expect(
      collapseToBase(
        { x: 0, y: 0, width: 900, height: 900 },
        { x: 1700, y: 500, width: 200, height: 500 },
        WORK_AREA
      )
    ).toEqual({ x: 1240, y: 400, width: 200, height: 500 })
  })
})

describe('moveWithinWorkArea', () => {
  it('rounds fractional deltas and clamps at every edge', () => {
    expect(
      moveWithinWorkArea({ x: 10, y: 10 }, { width: 200, height: 300 }, { x: -50.6, y: -50.6 }, WORK_AREA)
    ).toEqual({ x: 0, y: 0 })

    expect(
      moveWithinWorkArea({ x: 1200, y: 500 }, { width: 200, height: 300 }, { x: 500.4, y: 500.4 }, WORK_AREA)
    ).toEqual({ x: 1240, y: 600 })
  })
})
