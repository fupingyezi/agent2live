import { describe, expect, it } from 'vitest'
import {
  cutPathFragmentModelRef,
  cutPathFrontMask,
  cutPathFrontMaskGeometry,
  cutPathHashOf,
  live2dLayerCutPathSchema,
  prepareCutPath,
  type LayerCutPathPoint
} from '../live2d-layer-cut-path'

const BBOX = [0, 0, 4, 4] as const

function path(points: LayerCutPathPoint[], frontPoint: LayerCutPathPoint, targetLayerId = 'l5') {
  return { targetLayerId, points, frontPoint }
}

describe('live2dLayerCutPathSchema', () => {
  it('accepts an open polyline with a front point', () => {
    const parsed = live2dLayerCutPathSchema.parse(
      path(
        [
          { x: 0, y: 2 },
          { x: 4, y: 2 }
        ],
        { x: 2, y: 1 }
      )
    )
    expect(parsed.targetLayerId).toBe('l5')
    expect(parsed.points).toHaveLength(2)
  })

  it('rejects missing points, non-finite numbers and unknown keys', () => {
    expect(live2dLayerCutPathSchema.safeParse(path([{ x: 1, y: 1 }], { x: 2, y: 1 })).success).toBe(false)
    expect(
      live2dLayerCutPathSchema.safeParse(
        path(
          [
            { x: Number.NaN, y: 1 },
            { x: 2, y: 1 }
          ],
          { x: 2, y: 1 }
        )
      ).success
    ).toBe(false)
    expect(
      live2dLayerCutPathSchema.safeParse({
        ...path(
          [
            { x: 0, y: 2 },
            { x: 4, y: 2 }
          ],
          { x: 2, y: 1 }
        ),
        extra: 1
      }).success
    ).toBe(false)
  })
})

describe('prepareCutPath', () => {
  it('extends endpoints to the layer bbox and resolves the front side by the front point', () => {
    const input = path(
      [
        { x: 1, y: 2 },
        { x: 3, y: 2 }
      ],
      { x: 2, y: 1 }
    )
    const prepared = prepareCutPath(input, BBOX)
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.value.extended[0]).toEqual({ x: 0, y: 2 })
    expect(prepared.value.extended.at(-1)).toEqual({ x: 4, y: 2 })
    expect(prepared.value.points).toEqual([
      { x: 1, y: 2 },
      { x: 3, y: 2 }
    ])
  })

  it('removes consecutive duplicate points', () => {
    const prepared = prepareCutPath(
      path(
        [
          { x: 1, y: 2 },
          { x: 1, y: 2 },
          { x: 2, y: 2 },
          { x: 3, y: 2 }
        ],
        { x: 2, y: 1 }
      ),
      BBOX
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.value.points).toHaveLength(3)
  })
})

describe('prepareCutPath geometry rejections', () => {
  it('rejects paths that leave the bbox, self-intersect or collapse to one point', () => {
    expect(
      prepareCutPath(
        path(
          [
            { x: -1, y: 2 },
            { x: 4, y: 2 }
          ],
          { x: 2, y: 1 }
        ),
        BBOX
      ).ok
    ).toBe(false)
    expect(
      prepareCutPath(
        path(
          [
            { x: 0.5, y: 0.5 },
            { x: 3.5, y: 3.5 },
            { x: 3.5, y: 0.5 },
            { x: 0.5, y: 3.5 }
          ],
          { x: 2, y: 1 }
        ),
        BBOX
      ).ok
    ).toBe(false)
    expect(
      prepareCutPath(
        path(
          [
            { x: 1, y: 1 },
            { x: 1, y: 1 }
          ],
          { x: 2, y: 1 }
        ),
        BBOX
      ).ok
    ).toBe(false)
  })

  it('rejects a front point on the path or outside the bbox', () => {
    expect(
      prepareCutPath(
        path(
          [
            { x: 0, y: 2 },
            { x: 4, y: 2 }
          ],
          { x: 2, y: 2 }
        ),
        BBOX
      ).ok
    ).toBe(false)
    expect(
      prepareCutPath(
        path(
          [
            { x: 0, y: 2 },
            { x: 4, y: 2 }
          ],
          { x: 2, y: 5 }
        ),
        BBOX
      ).ok
    ).toBe(false)
  })
})

describe('prepareCutPath boundary rejections', () => {
  it('rejects 180-degree backtracks and paths that touch the boundary in the middle', () => {
    expect(
      prepareCutPath(
        path(
          [
            { x: 1, y: 1 },
            { x: 3, y: 1 },
            { x: 2, y: 1 }
          ],
          { x: 2, y: 3 }
        ),
        BBOX
      ).ok
    ).toBe(false)
    expect(
      prepareCutPath(
        path(
          [
            { x: 0.5, y: 2 },
            { x: 2, y: 0 },
            { x: 3.5, y: 2 }
          ],
          { x: 2, y: 2 }
        ),
        BBOX
      ).ok
    ).toBe(false)
  })
})

describe('cutPathFrontMask', () => {
  it('splits pixels at the path and complements when the front point flips', () => {
    const topFront = path(
      [
        { x: 0, y: 2 },
        { x: 4, y: 2 }
      ],
      { x: 2, y: 1 }
    )
    const bottomFront = path(
      [
        { x: 0, y: 2 },
        { x: 4, y: 2 }
      ],
      { x: 2, y: 3 }
    )
    const first = cutPathFrontMask({ path: topFront, bbox: BBOX })
    const second = cutPathFrontMask({ path: bottomFront, bbox: BBOX })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(first.width).toBe(4)
    expect(first.height).toBe(4)
    const rows = Array.from({ length: 4 }, (_, row) =>
      Array.from(first.frontMask.slice(row * 4, row * 4 + 4))
    )
    expect(rows).toEqual([
      [1, 1, 1, 1],
      [1, 1, 1, 1],
      [0, 0, 0, 0],
      [0, 0, 0, 0]
    ])
    expect(Array.from(second.frontMask)).toEqual(Array.from(first.frontMask, (value) => 1 - value))
  })

  it('keeps a curved line deterministic and reports the same hash for the same path', () => {
    const curve = path(
      [
        { x: 1, y: 2 },
        { x: 3, y: 3 },
        { x: 5, y: 2 }
      ],
      { x: 3, y: 5 }
    )
    const bbox = [0, 0, 6, 6] as const
    const one = cutPathFrontMask({ path: curve, bbox })
    const two = cutPathFrontMask({ path: curve, bbox })
    expect(one.ok).toBe(true)
    expect(two.ok).toBe(true)
    if (!one.ok || !two.ok) return
    expect(Array.from(one.frontMask)).toEqual(Array.from(two.frontMask))
    expect(one.cutPathHash).toBe(cutPathHashOf(curve))
    expect(one.frontMask[4 * 6 + 3]).toBe(1)
    expect(one.frontMask[0 * 6 + 3]).toBe(0)
  })
  it('computes front mask geometry without Node crypto', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process')
    Object.defineProperty(globalThis, 'process', {
      value: undefined,
      configurable: true,
      writable: true
    })
    try {
      const result = cutPathFrontMaskGeometry({
        path: path(
          [
            { x: 0, y: 2 },
            { x: 4, y: 2 }
          ],
          { x: 2, y: 1 }
        ),
        bbox: BBOX
      })
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.frontMask.reduce((sum, value) => sum + value, 0)).toBe(8)
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'process', descriptor)
    }
  })
})

describe('cutPathHashOf and cutPathFragmentModelRef', () => {
  it('hashes the cut path including the chosen front side', () => {
    const left = path(
      [
        { x: 0, y: 2 },
        { x: 4, y: 2 }
      ],
      { x: 2, y: 1 }
    )
    const right = path(
      [
        { x: 0, y: 2 },
        { x: 4, y: 2 }
      ],
      { x: 2, y: 3 }
    )
    expect(cutPathHashOf(left)).toMatch(/^[0-9a-f]{64}$/)
    expect(cutPathHashOf(left)).toBe(cutPathHashOf(left))
    expect(cutPathHashOf(left)).not.toBe(cutPathHashOf(right))
  })

  it('formats the fragment provenance marker', () => {
    expect(cutPathFragmentModelRef({ width: 4, height: 3, slot: 'a', cutPathHash: 'f'.repeat(64) })).toBe(
      `live2d-layer-cut-path@4x3:a:${'f'.repeat(64)}`
    )
  })
})
