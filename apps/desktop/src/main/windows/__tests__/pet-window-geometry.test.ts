import { describe, expect, it } from 'vitest'
import {
  collapseToBase,
  initialPetBounds,
  layoutPetWindow,
  movePetWindow,
  moveWithinWorkArea,
  resizeToModelBounds,
  resolveFlip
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
  it('keeps the model bottom-right anchored', () => {
    expect(
      resizeToModelBounds({ x: 800, y: 200, width: 200, height: 500 }, { width: 300, height: 700 }, WORK_AREA)
    ).toEqual({ x: 700, y: 0, width: 300, height: 700 })
  })

  it('rounds fractional metrics and clamps to the work area', () => {
    expect(
      resizeToModelBounds(
        { x: 1150, y: 700, width: 250, height: 180 },
        { width: 300.4, height: 240.6 },
        WORK_AREA
      )
    ).toEqual({ x: 1100, y: 639, width: 300, height: 241 })
  })
})

describe('layoutPetWindow', () => {
  it('keeps the model bottom-right anchored when the side panel expands left and up', () => {
    const base = { x: 1000, y: 300, width: 200, height: 500 }
    const flip = { horizontal: false, vertical: false }
    const next = layoutPetWindow(base, { width: 300, height: 700 }, flip, WORK_AREA)

    expect(next).toEqual({ x: 700, y: 100, width: 500, height: 700 })
    expect({ x: next.x + 300, y: next.y + 200 }).toEqual({ x: base.x, y: base.y })
  })

  it('expands the side panel to the right while keeping the window left edge when horizontally flipped', () => {
    const base = { x: 600, y: 300, width: 200, height: 500 }
    const flip = { horizontal: true, vertical: false }

    expect(layoutPetWindow(base, { width: 300, height: 700 }, flip, WORK_AREA)).toEqual({
      x: 300,
      y: 100,
      width: 800,
      height: 700
    })
  })

  it('expands downward while keeping the window top when vertically flipped', () => {
    const base = { x: 1000, y: 300, width: 200, height: 500 }
    const flip = { horizontal: false, vertical: true }

    expect(layoutPetWindow(base, { width: 300, height: 650 }, flip, WORK_AREA)).toEqual({
      x: 700,
      y: 0,
      width: 500,
      height: 800
    })
  })

  it('does not shrink the model when a side panel is shorter than it', () => {
    const base = { x: 600, y: 300, width: 200, height: 500 }
    const flip = { horizontal: true, vertical: false }

    expect(layoutPetWindow(base, { width: 300, height: 120 }, flip, WORK_AREA)).toEqual({
      x: 300,
      y: 300,
      width: 800,
      height: 500
    })
  })

  it('extends a right panel past the work-area edge without moving the model', () => {
    const base = { x: 1240, y: 300, width: 200, height: 500 }
    const flip = { horizontal: true, vertical: false }

    expect(layoutPetWindow(base, { width: 600, height: 500 }, flip, WORK_AREA)).toEqual({
      x: 640,
      y: 300,
      width: 1400,
      height: 500
    })
  })

  it('clips upward expansion when the work area is shorter than the panel', () => {
    const base = { x: 1000, y: 500, width: 200, height: 400 }
    const flip = { horizontal: false, vertical: false }

    expect(layoutPetWindow(base, { width: 300, height: 1100 }, flip, WORK_AREA)).toEqual({
      x: 700,
      y: 0,
      width: 500,
      height: 900
    })
  })

  it('keeps a vertically flipped base anchored when its lower zone extends past the work area', () => {
    const base = { x: 900, y: 419, width: 336, height: 548 }

    expect(
      layoutPetWindow(base, { width: 452, height: 648 }, { horizontal: false, vertical: true }, WORK_AREA)
    ).toEqual({ x: 448, y: 0, width: 788, height: 967 })
  })
})

describe('layoutPetWindow without a panel zone', () => {
  it('keeps the base width and extends only the flipped vertical side', () => {
    const base = { x: 1000, y: 500, width: 200, height: 400 }

    expect(layoutPetWindow(base, null, { horizontal: false, vertical: true }, WORK_AREA)).toEqual({
      x: 1000,
      y: 180,
      width: 200,
      height: 720
    })
  })
})

describe('resolveFlip', () => {
  const base = { x: 1084, y: 302, width: 336, height: 548 }
  const panel = { width: 452, height: 648 }

  it('keeps the panel left and top content above when there is room', () => {
    expect(resolveFlip(base, panel, WORK_AREA)).toEqual({ horizontal: false, vertical: false })
  })

  it('flips horizontally when the left side cannot fit the panel zone', () => {
    expect(resolveFlip({ ...base, x: 100 }, panel, WORK_AREA)).toEqual({
      horizontal: true,
      vertical: false
    })
  })

  it('flips vertically when the top cannot fit the extra panel height above the base', () => {
    expect(resolveFlip({ ...base, y: 0 }, panel, WORK_AREA)).toEqual({
      horizontal: false,
      vertical: true
    })
  })

  it('does not flip vertically when the base itself is tall enough', () => {
    expect(resolveFlip({ ...base, y: 0, height: 800 }, panel, WORK_AREA).vertical).toBe(false)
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

describe('movePetWindow vertical', () => {
  const base = { x: 100, y: 400, width: 320, height: 620 }
  const flip = { horizontal: false, vertical: false }

  it('drags by the model canvas and keeps the window inside the work area', () => {
    // 立绘顶 = base.top + 320 = 720，但立绘高 300、工作区高 900，立绘顶上限 600；
    // 上拖 100 的 620 被夹到 600，base 顶回到 280，窗口顶同为 280，无需翻转。
    const moved = movePetWindow(base, null, flip, { x: 0, y: -100 }, WORK_AREA)
    expect(moved.flipped).toEqual({ horizontal: false, vertical: false })
    expect(moved.base.y).toBe(280)
    expect(moved.bounds.y).toBe(280)
  })

  it('flips vertically when the top would cross the work area', () => {
    // 上拖到立绘顶贴 0；不翻转时窗口顶会是 -320，翻转后 base 贴顶、窗口顶为 0。
    const moved = movePetWindow(base, null, flip, { x: 0, y: -1000 }, WORK_AREA)
    expect(moved.flipped).toEqual({ horizontal: false, vertical: true })
    expect(moved.base.y).toBe(0)
    expect(moved.bounds.y).toBe(0)
  })

  it('lets the model stay pinned to the top while vertically flipped', () => {
    const flippedBase = { ...base, y: 0 }
    const moved = movePetWindow(
      flippedBase,
      null,
      { horizontal: false, vertical: true },
      { x: 0, y: -100 },
      WORK_AREA
    )
    expect(moved.flipped.vertical).toBe(true)
    expect(moved.base.y).toBe(0)
    expect(moved.bounds.y).toBe(0)
  })

  it('flips back vertically with hysteresis after the model moves far from the top', () => {
    const flippedBase = { ...base, y: 0 }
    // 下拖超过 320+24 后翻回正常态，立绘重新贴 base 底、base 下移 320。
    const moved = movePetWindow(
      flippedBase,
      null,
      { horizontal: false, vertical: true },
      { x: 0, y: 400 },
      WORK_AREA
    )
    expect(moved.flipped.vertical).toBe(false)
    expect(moved.base.y).toBe(80)
    expect(moved.bounds.y).toBe(80)
  })

  it('keeps vertical hysteresis for small downward drags', () => {
    const flippedBase = { ...base, y: 0 }
    const moved = movePetWindow(
      flippedBase,
      null,
      { horizontal: false, vertical: true },
      { x: 0, y: 100 },
      WORK_AREA
    )
    expect(moved.flipped.vertical).toBe(true)
    expect(moved.base.y).toBe(100)
    expect(moved.bounds.y).toBe(0)
    expect(moved.bounds.y + moved.bounds.height - moved.base.height).toBe(100)
  })

  it('keeps the canvas screen top fixed when flipping at the top edge', () => {
    const placed = { x: 900, y: 300, width: 336, height: 548 }
    const panel = { width: 452, height: 648 }
    const moved = movePetWindow(placed, panel, flip, { x: 0, y: -201 }, WORK_AREA)

    // 画布顶从 300+320=620 上拖 201 到 419；翻转后窗口保持左上边缘不动，画布仍在窗口内同一位置。
    expect(moved.flipped.vertical).toBe(true)
    expect(moved.base.y).toBe(419)
    expect(moved.bounds.y).toBe(0)
    expect(moved.bounds.y + moved.bounds.height - placed.height).toBe(419)
  })
})

describe('movePetWindow horizontal', () => {
  const panel = { width: 452, height: 648 }
  const flip = { horizontal: false, vertical: false }

  it('flips horizontally when the left side cannot fit the panel zone', () => {
    const placed = { x: 900, y: 300, width: 336, height: 548 }
    const moved = movePetWindow(placed, panel, flip, { x: -500, y: 0 }, WORK_AREA)

    expect(moved.flipped).toEqual({ horizontal: true, vertical: false })
    expect(moved.base.x).toBe(400)
    // 翻转后窗口左边缘保持未翻转位置，只向右扩展侧栏区。
    expect(moved.bounds).toEqual({ x: 0, y: 200, width: 1188, height: 648 })
  })

  it('flips back horizontally with hysteresis after moving right', () => {
    const placed = { x: 400, y: 300, width: 336, height: 548 }
    const flipped = { horizontal: true, vertical: false }

    expect(movePetWindow(placed, panel, flipped, { x: 50, y: 0 }, WORK_AREA).flipped.horizontal).toBe(true)
    const moved = movePetWindow(placed, panel, flipped, { x: 100, y: 0 }, WORK_AREA)
    expect(moved.flipped.horizontal).toBe(false)
    expect(moved.bounds).toEqual({ x: 48, y: 200, width: 788, height: 648 })
  })

  it('flips horizontally only when a panel zone is reserved', () => {
    const base = { x: 10, y: 400, width: 320, height: 620 }
    const moved = movePetWindow(base, null, flip, { x: -50, y: 0 }, WORK_AREA)
    expect(moved.flipped.horizontal).toBe(false)
    expect(moved.base.x).toBe(0)
  })
})
