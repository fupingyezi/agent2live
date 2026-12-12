import { describe, expect, it } from 'vitest'
import { magicWandMask, type MagicWandImage } from '../magic-wand'
import { lassoPathMask, polygonMask } from '../lasso'
import { applyMaskOp, contractMask, expandMask, MASK_RADIUS_LIMIT } from '../mask-ops'
import { rectangleMask } from '../rectangle'

type Rgba = readonly [number, number, number, number]

const RED: Rgba = [220, 30, 30, 255]

const BLUE: Rgba = [30, 30, 220, 255]

function fakeImage(width: number, height: number, colorAt: (x: number, y: number) => Rgba): MagicWandImage {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [red, green, blue, alpha] = colorAt(x, y)
      const offset = (y * width + x) * 4
      data[offset] = red
      data[offset + 1] = green
      data[offset + 2] = blue
      data[offset + 3] = alpha
    }
  }
  return { data, width, height }
}

/** 两块同色区域被蓝像素隔开，用来区分连续填充与全局填充。 */
function splitImage(): MagicWandImage {
  return fakeImage(5, 3, (x, y) => {
    if (x < 2 && y < 2) return RED
    if (x === 3 && (y === 1 || y === 2)) return RED
    return BLUE
  })
}

function countSelected(mask: Uint8Array): number {
  let count = 0
  for (const value of mask) {
    if (value !== 0) count += 1
  }
  return count
}

describe('magicWandMask', () => {
  it('fills only the connected region for a contiguous selection', () => {
    const image = splitImage()
    const mask = magicWandMask(image, { x: 0, y: 0 }, { tolerance: 0, contiguous: true })
    expect(mask).toHaveLength(15)
    expect(countSelected(mask)).toBe(4)
    expect(mask[0]).toBe(1)
    expect(mask[1 * 5 + 3]).toBe(0)
  })

  it('fills every matching pixel for a global selection', () => {
    const mask = magicWandMask(splitImage(), { x: 0, y: 0 }, { tolerance: 0, contiguous: false })
    expect(countSelected(mask)).toBe(6)
    expect(mask[1 * 5 + 3]).toBe(1)
    expect(mask[2 * 5 + 3]).toBe(1)
  })

  it('treats tolerance as an RGBA euclidean distance and includes alpha', () => {
    const image = fakeImage(3, 1, (x) => {
      if (x === 1) return [20, 0, 0, 255]
      if (x === 2) return [0, 0, 0, 200]
      return [0, 0, 0, 255]
    })
    const options = { contiguous: false }
    expect(countSelected(magicWandMask(image, { x: 0, y: 0 }, { ...options, tolerance: 19 }))).toBe(1)
    expect(countSelected(magicWandMask(image, { x: 0, y: 0 }, { ...options, tolerance: 20 }))).toBe(2)
    expect(countSelected(magicWandMask(image, { x: 0, y: 0 }, { ...options, tolerance: 55 }))).toBe(3)
  })

  it('returns an empty mask for seeds outside the image', () => {
    const image = splitImage()
    const options = { tolerance: 0, contiguous: true }
    expect(countSelected(magicWandMask(image, { x: -1, y: 0 }, options))).toBe(0)
    expect(countSelected(magicWandMask(image, { x: 5, y: 0 }, options))).toBe(0)
    expect(countSelected(magicWandMask(image, { x: 0, y: 3 }, options))).toBe(0)
    expect(countSelected(magicWandMask(image, { x: Number.NaN, y: 0 }, options))).toBe(0)
  })

  it('floors fractional seed coordinates to the containing pixel', () => {
    const image = fakeImage(3, 3, () => RED)
    const mask = magicWandMask(image, { x: 1.9, y: 1.2 }, { tolerance: 0, contiguous: true })
    expect(countSelected(mask)).toBe(9)
  })

  it('restricts both modes to the provided base mask', () => {
    const image = fakeImage(5, 1, () => RED)
    const baseMask = Uint8Array.from([0, 1, 1, 1, 0])
    const options = { tolerance: 0, baseMask }
    expect(countSelected(magicWandMask(image, { x: 0, y: 0 }, { ...options, contiguous: true }))).toBe(0)
    expect(countSelected(magicWandMask(image, { x: 1, y: 0 }, { ...options, contiguous: true }))).toBe(3)
    expect(countSelected(magicWandMask(image, { x: 1, y: 0 }, { ...options, contiguous: false }))).toBe(3)
  })

  it('rejects inconsistent buffers and base masks', () => {
    expect(() =>
      magicWandMask(
        { data: new Uint8ClampedArray(4), width: 2, height: 2 },
        { x: 0, y: 0 },
        { tolerance: 0, contiguous: true }
      )
    ).toThrow(RangeError)
    expect(() =>
      magicWandMask(
        fakeImage(2, 2, () => RED),
        { x: 0, y: 0 },
        { tolerance: 0, contiguous: true, baseMask: new Uint8Array(3) }
      )
    ).toThrow(RangeError)
  })

  it('is deterministic and leaves the source pixels untouched', () => {
    const image = splitImage()
    const before = Uint8ClampedArray.from(image.data)
    const first = magicWandMask(image, { x: 3, y: 2 }, { tolerance: 0, contiguous: true })
    const second = magicWandMask(image, { x: 3, y: 2 }, { tolerance: 0, contiguous: true })
    expect(first).toEqual(second)
    expect(countSelected(first)).toBe(2)
    expect(image.data).toEqual(before)
  })
})

describe('polygonMask', () => {
  it('fills a four-point rectangle', () => {
    const mask = polygonMask(
      [
        { x: 2, y: 1 },
        { x: 6, y: 1 },
        { x: 6, y: 4 },
        { x: 2, y: 4 }
      ],
      8,
      6
    )
    expect(countSelected(mask)).toBe(12)
    expect(mask[1 * 8 + 2]).toBe(1)
    expect(mask[3 * 8 + 5]).toBe(1)
    expect(mask[1 * 8 + 1]).toBe(0)
    expect(mask[4 * 8 + 2]).toBe(0)
  })

  it('applies the even-odd rule so a bridged inner ring becomes a hole', () => {
    const mask = polygonMask(
      [
        { x: 0, y: 0 },
        { x: 8, y: 0 },
        { x: 8, y: 8 },
        { x: 0, y: 8 },
        { x: 0, y: 0 },
        { x: 2, y: 2 },
        { x: 6, y: 2 },
        { x: 6, y: 6 },
        { x: 2, y: 6 },
        { x: 2, y: 2 },
        { x: 0, y: 0 }
      ],
      8,
      8
    )
    expect(countSelected(mask)).toBe(48)
    expect(mask[4 * 8 + 4]).toBe(0)
    expect(mask[4 * 8 + 1]).toBe(1)
    expect(mask[4 * 8 + 6]).toBe(1)
    expect(mask[0]).toBe(1)
  })

  it('resolves a self-intersecting outline with the even-odd rule', () => {
    const mask = polygonMask(
      [
        { x: 0, y: 0 },
        { x: 8, y: 8 },
        { x: 8, y: 0 },
        { x: 0, y: 8 }
      ],
      8,
      8
    )
    expect(mask[1 * 8 + 0]).toBe(1)
    expect(mask[1 * 8 + 7]).toBe(1)
    expect(mask[1 * 8 + 4]).toBe(0)
  })

  it('clips shapes that extend past the canvas', () => {
    const mask = polygonMask(
      [
        { x: -4, y: -4 },
        { x: 4, y: -4 },
        { x: 4, y: 4 },
        { x: -4, y: 4 }
      ],
      8,
      8
    )
    expect(countSelected(mask)).toBe(16)
    expect(mask[0]).toBe(1)
    expect(mask[3 * 8 + 3]).toBe(1)
    expect(mask[4 * 8 + 4]).toBe(0)
  })

  it('returns an empty mask for degenerate or invalid point lists', () => {
    expect(countSelected(polygonMask([], 8, 8))).toBe(0)
    expect(
      countSelected(
        polygonMask(
          [
            { x: 0, y: 0 },
            { x: 8, y: 8 }
          ],
          8,
          8
        )
      )
    ).toBe(0)
    expect(
      countSelected(
        polygonMask(
          [
            { x: 0, y: 0 },
            { x: 8, y: 0 },
            { x: Number.POSITIVE_INFINITY, y: 4 }
          ],
          8,
          8
        )
      )
    ).toBe(0)
  })

  it('keeps masks in the original layer space when the layer origin is offset', () => {
    const bbox: [number, number, number, number] = [40, 20, 48, 24]
    const width = bbox[2] - bbox[0]
    const height = bbox[3] - bbox[1]
    const documentPoints = [
      { x: 42, y: 21 },
      { x: 46, y: 21 },
      { x: 46, y: 23 },
      { x: 42, y: 23 }
    ]
    const localPoints = documentPoints.map((point) => ({ x: point.x - bbox[0], y: point.y - bbox[1] }))
    const mask = polygonMask(localPoints, width, height)
    expect(mask).toHaveLength(32)
    expect(countSelected(mask)).toBe(8)
    expect(mask[1 * width + 2]).toBe(1)
    expect(mask[3 * width + 5]).toBe(0)

    const wand = magicWandMask(
      fakeImage(width, height, () => RED),
      { x: 0, y: 0 },
      {
        tolerance: 0,
        contiguous: true
      }
    )
    expect(wand).toHaveLength(32)
    expect(countSelected(wand)).toBe(32)
  })

  it('is deterministic', () => {
    const points = [
      { x: 1, y: 1 },
      { x: 7, y: 2 },
      { x: 4, y: 7 }
    ]
    expect(polygonMask(points, 8, 8)).toEqual(polygonMask(points, 8, 8))
  })
})

describe('lassoPathMask', () => {
  it('treats a freehand path as a closed polygon and drops duplicate neighbours', () => {
    const points = [
      { x: 1, y: 1 },
      { x: 1, y: 1 },
      { x: 6, y: 1 },
      { x: 6, y: 6 },
      { x: 1, y: 6 }
    ]
    const mask = lassoPathMask(points, 8, 8)
    expect(countSelected(mask)).toBe(25)
    expect(mask[3 * 8 + 3]).toBe(1)
  })

  it('returns an empty mask when the path has fewer than three points', () => {
    expect(countSelected(lassoPathMask([{ x: 0, y: 0 }], 8, 8))).toBe(0)
  })
})

describe('rectangleMask', () => {
  it('fills the pixels whose centres fall inside the dragged rectangle', () => {
    const mask = rectangleMask({ x: 2, y: 1 }, { x: 6, y: 4 }, 8, 6)
    expect(mask).toHaveLength(48)
    expect(countSelected(mask)).toBe(12)
    expect(mask[1 * 8 + 2]).toBe(1)
    expect(mask[3 * 8 + 5]).toBe(1)
    expect(mask[1 * 8 + 1]).toBe(0)
    expect(mask[4 * 8 + 2]).toBe(0)
  })

  it('produces the same mask for reversed drag directions', () => {
    const forward = rectangleMask({ x: 2, y: 1 }, { x: 6, y: 4 }, 8, 6)
    const reversed = rectangleMask({ x: 6, y: 4 }, { x: 2, y: 1 }, 8, 6)
    expect(reversed).toEqual(forward)
    expect(rectangleMask({ x: 6, y: 1 }, { x: 2, y: 4 }, 8, 6)).toEqual(forward)
  })

  it('clamps rectangles to the layer bounds without wrapping', () => {
    const outside = rectangleMask({ x: -4, y: -4 }, { x: 4, y: 4 }, 8, 8)
    expect(countSelected(outside)).toBe(16)
    expect(outside[0]).toBe(1)
    expect(outside[3 * 8 + 3]).toBe(1)
    expect(outside[4 * 8 + 4]).toBe(0)

    const bottomRight = rectangleMask({ x: 6, y: 6 }, { x: 20, y: 20 }, 8, 8)
    expect(countSelected(bottomRight)).toBe(4)
    expect(bottomRight[6 * 8 + 6]).toBe(1)
    expect(bottomRight[7 * 8 + 7]).toBe(1)
  })

  it('returns an empty mask for degenerate, fully outside or non-finite rectangles', () => {
    expect(countSelected(rectangleMask({ x: 2, y: 2 }, { x: 2, y: 2 }, 8, 8))).toBe(0)
    expect(countSelected(rectangleMask({ x: 9, y: 0 }, { x: 12, y: 2 }, 8, 8))).toBe(0)
    expect(countSelected(rectangleMask({ x: 0, y: 9 }, { x: 2, y: 12 }, 8, 8))).toBe(0)
    expect(countSelected(rectangleMask({ x: Number.NaN, y: 0 }, { x: 2, y: 2 }, 8, 8))).toBe(0)
    expect(countSelected(rectangleMask({ x: 0, y: 0 }, { x: 2, y: Number.POSITIVE_INFINITY }, 8, 8))).toBe(0)
  })

  it('rejects inconsistent mask dimensions', () => {
    expect(() => rectangleMask({ x: 0, y: 0 }, { x: 1, y: 1 }, -1, 2)).toThrow(RangeError)
    expect(() => rectangleMask({ x: 0, y: 0 }, { x: 1, y: 1 }, 2, 1.5)).toThrow(RangeError)
  })

  it('combines with replace, add, subtract and intersect mask operations', () => {
    const left = rectangleMask({ x: 0, y: 0 }, { x: 4, y: 4 }, 8, 8)
    const right = rectangleMask({ x: 2, y: 0 }, { x: 6, y: 4 }, 8, 8)
    expect(countSelected(applyMaskOp(left, right, 'replace'))).toBe(16)
    expect(countSelected(applyMaskOp(left, right, 'add'))).toBe(24)
    expect(countSelected(applyMaskOp(left, right, 'subtract'))).toBe(8)
    expect(countSelected(applyMaskOp(left, right, 'intersect'))).toBe(8)
  })

  it('is deterministic and does not mutate its inputs', () => {
    const start = { x: 1.5, y: 2.5 }
    const end = { x: 6.5, y: 5.5 }
    expect(rectangleMask(start, end, 8, 8)).toEqual(rectangleMask(start, end, 8, 8))
    expect(start).toEqual({ x: 1.5, y: 2.5 })
    expect(end).toEqual({ x: 6.5, y: 5.5 })
  })
})

describe('applyMaskOp', () => {
  const base = Uint8Array.from([1, 1, 0, 0])
  const next = Uint8Array.from([0, 1, 1, 0])

  it('replaces pixels with the incoming mask', () => {
    expect(Array.from(applyMaskOp(base, next, 'replace'))).toEqual([0, 1, 1, 0])
  })

  it('adds, subtracts and intersects masks', () => {
    expect(Array.from(applyMaskOp(base, next, 'add'))).toEqual([1, 1, 1, 0])
    expect(Array.from(applyMaskOp(base, next, 'subtract'))).toEqual([1, 0, 0, 0])
    expect(Array.from(applyMaskOp(base, next, 'intersect'))).toEqual([0, 1, 0, 0])
  })

  it('inverts the base mask', () => {
    expect(Array.from(applyMaskOp(base, next, 'invert'))).toEqual([0, 0, 1, 1])
  })

  it('returns an independent buffer', () => {
    const result = applyMaskOp(base, next, 'replace')
    result[1] = 9
    expect(next[1]).toBe(1)
  })

  it('rejects masks with different lengths', () => {
    expect(() => applyMaskOp(base, Uint8Array.from([1, 0, 1]), 'add')).toThrow(RangeError)
  })
})

describe('expandMask and contractMask', () => {
  function centerPixel(size: number): Uint8Array {
    const mask = new Uint8Array(size * size)
    mask[Math.floor((size * size) / 2)] = 1
    return mask
  }

  it('expands a pixel by one step in every direction', () => {
    const mask = expandMask(centerPixel(5), 5, 5, 1)
    expect(countSelected(mask)).toBe(9)
    expect(mask[1 * 5 + 1]).toBe(1)
    expect(mask[3 * 5 + 3]).toBe(1)
    expect(mask[0]).toBe(0)
  })

  it('contracts a block back to its core', () => {
    const block = expandMask(centerPixel(5), 5, 5, 1)
    const contracted = contractMask(block, 5, 5, 1)
    expect(countSelected(contracted)).toBe(1)
    expect(contracted[12]).toBe(1)
  })

  it('treats pixels outside the canvas as unselected', () => {
    const full = new Uint8Array(9).fill(1)
    const contracted = contractMask(full, 3, 3, 1)
    expect(countSelected(contracted)).toBe(1)
    expect(contracted[0]).toBe(0)
    expect(contracted[4]).toBe(1)

    const corner = new Uint8Array(9)
    corner[0] = 1
    expect(countSelected(expandMask(corner, 3, 3, 1))).toBe(4)
  })

  it('returns a copy for a zero radius and clamps the radius bound', () => {
    const mask = centerPixel(5)
    const copy = expandMask(mask, 5, 5, 0)
    expect(copy).toEqual(mask)
    expect(copy).not.toBe(mask)
    expect(countSelected(contractMask(mask, 5, 5, -3))).toBe(1)

    const huge = expandMask(mask, 5, 5, MASK_RADIUS_LIMIT + 100)
    expect(countSelected(huge)).toBe(25)
    expect(countSelected(contractMask(new Uint8Array(25).fill(1), 5, 5, MASK_RADIUS_LIMIT + 100))).toBe(0)
  })

  it('is deterministic and does not mutate the input', () => {
    const mask = centerPixel(5)
    const before = Uint8Array.from(mask)
    expect(expandMask(mask, 5, 5, 2)).toEqual(expandMask(mask, 5, 5, 2))
    expect(mask).toEqual(before)
  })

  it('rejects inconsistent dimensions and buffers', () => {
    expect(() => expandMask(new Uint8Array(3), 2, 2, 1)).toThrow(RangeError)
    expect(() => contractMask(new Uint8Array(4), 2, -2, 1)).toThrow(RangeError)
  })
})
