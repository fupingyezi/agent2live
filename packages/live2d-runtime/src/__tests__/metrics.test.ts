import { describe, expect, it } from 'vitest'
import { headAnchorOffset, hitAnyDrawable, measureDrawableBounds } from '../metrics'

describe('measureDrawableBounds', () => {
  it('fits the visual bounds and computes a head anchor from the top band', () => {
    const bounds = [
      { x: 20, y: 10, width: 80, height: 40 },
      { x: 30, y: 50, width: 60, height: 180 }
    ]

    expect(
      measureDrawableBounds((index) => bounds[index]!, bounds.length, {
        width: 120,
        height: 240
      })
    ).toEqual({
      left: 20,
      top: 10,
      right: 100,
      bottom: 230,
      width: 80,
      height: 220,
      headAnchor: { x: 60, y: 10 },
      viewport: { width: 120, height: 240 }
    })
  })

  it('ignores invalid drawables and returns null when no area remains', () => {
    const bounds = [
      { x: Number.NaN, y: 1, width: 20, height: 20 },
      { x: 0, y: 0, width: 0, height: 0 }
    ]

    expect(
      measureDrawableBounds((index) => bounds[index]!, bounds.length, {
        width: 120,
        height: 240
      })
    ).toBeNull()
  })
})

describe('headAnchorOffset', () => {
  it('returns the non-centered head position relative to the bottom-center model origin', () => {
    expect(
      headAnchorOffset(
        {
          left: 10,
          top: 20,
          right: 110,
          bottom: 220,
          width: 100,
          height: 200,
          headAnchor: { x: 80, y: 20 },
          viewport: { width: 120, height: 240 }
        },
        1.5
      )
    ).toEqual({ x: 30, y: -330 })
  })
})

describe('hitAnyDrawable', () => {
  it('hits a transformed drawable rectangle and misses transparent space', () => {
    const bounds = [
      { x: 20, y: 30, width: 40, height: 60 },
      { x: 70, y: 80, width: 30, height: 20 }
    ]
    const boundsOf = (index: number) => bounds[index]!

    expect(hitAnyDrawable(boundsOf, bounds.length, 25, 35)).toBe(true)
    expect(hitAnyDrawable(boundsOf, bounds.length, 65, 70)).toBe(false)
  })
})
