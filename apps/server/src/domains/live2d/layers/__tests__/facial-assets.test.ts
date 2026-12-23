import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import {
  assessAndExtractFacialPart,
  facialAssetCacheKey,
  prepareTransparentPart,
  type RawImage
} from '../facial-assets'

const CANVAS = 96

const TARGET_BBOX: [number, number, number, number] = [20, 40, 76, 56]

const SKIN: [number, number, number, number] = [240, 205, 180, 255]

const INK: [number, number, number, number] = [30, 20, 20, 255]

function blank(w = CANVAS, h = CANVAS): RawImage {
  return { width: w, height: h, data: Buffer.alloc(w * h * 4) }
}

function fillRect(
  image: RawImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: readonly [number, number, number, number]
): void {
  for (let y = Math.max(0, y0); y < Math.min(image.height, y1); y += 1) {
    for (let x = Math.max(0, x0); x < Math.min(image.width, x1); x += 1) {
      const offset = (y * image.width + x) * 4
      image.data[offset] = color[0]
      image.data[offset + 1] = color[1]
      image.data[offset + 2] = color[2]
      image.data[offset + 3] = color[3]
    }
  }
}

function setPixel(
  image: RawImage,
  x: number,
  y: number,
  color: readonly [number, number, number, number]
): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return
  const offset = (y * image.width + x) * 4
  image.data[offset] = color[0]
  image.data[offset + 1] = color[1]
  image.data[offset + 2] = color[2]
  image.data[offset + 3] = color[3]
}

function clone(image: RawImage): RawImage {
  return { width: image.width, height: image.height, data: Buffer.from(image.data) }
}

function sample(image: RawImage, x: number, y: number): [number, number, number, number] {
  if (x < 0 || y < 0 || x > image.width - 1 || y > image.height - 1) return [0, 0, 0, 0]
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(image.width - 1, x0 + 1)
  const y1 = Math.min(image.height - 1, y0 + 1)
  const fx = x - x0
  const fy = y - y0
  const channel = (index: number): number => {
    const o00 = (y0 * image.width + x0) * 4 + index
    const o10 = (y0 * image.width + x1) * 4 + index
    const o01 = (y1 * image.width + x0) * 4 + index
    const o11 = (y1 * image.width + x1) * 4 + index
    const top = (image.data[o00] ?? 0) * (1 - fx) + (image.data[o10] ?? 0) * fx
    const bottom = (image.data[o01] ?? 0) * (1 - fx) + (image.data[o11] ?? 0) * fx
    return top * (1 - fy) + bottom * fy
  }
  return [channel(0), channel(1), channel(2), channel(3)]
}

function synthesizeReference(
  ideal: RawImage,
  transform: { scale: number; rotationDeg: number; offsetX: number; offsetY: number }
): RawImage {
  const out = blank(ideal.width, ideal.height)
  const cx = ideal.width / 2
  const cy = ideal.height / 2
  const radians = (transform.rotationDeg * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  for (let y = 0; y < ideal.height; y += 1) {
    for (let x = 0; x < ideal.width; x += 1) {
      const dx = x - cx
      const dy = y - cy
      const canvasX = cx + transform.scale * (cos * dx - sin * dy) + transform.offsetX
      const canvasY = cy + transform.scale * (sin * dx + cos * dy) + transform.offsetY
      const [r, g, b, a] = sample(ideal, canvasX, canvasY)
      setPixel(out, x, y, [Math.round(r), Math.round(g), Math.round(b), Math.round(a)])
    }
  }
  return out
}

function baseScene(): RawImage {
  const image = blank()
  fillRect(image, 8, 8, 88, 88, SKIN)
  fillRect(image, 8, 8, 88, 28, [70, 48, 38, 255])
  fillRect(image, 12, 60, 26, 74, [40, 110, 200, 255])
  fillRect(image, 70, 60, 84, 74, [30, 150, 70, 255])
  fillRect(image, 40, 78, 56, 86, [150, 60, 90, 255])
  fillRect(image, 24, 42, 44, 54, [250, 248, 240, 255])
  fillRect(image, 30, 45, 38, 51, [15, 15, 30, 255])
  fillRect(image, 52, 42, 72, 54, [246, 244, 236, 255])
  fillRect(image, 58, 45, 66, 51, [20, 12, 36, 255])
  return image
}

function hiddenScene(current: RawImage): RawImage {
  const hidden = clone(current)
  fillRect(hidden, TARGET_BBOX[0], TARGET_BBOX[1], TARGET_BBOX[2], TARGET_BBOX[3], SKIN)
  return hidden
}

function drawClosedLines(image: RawImage): void {
  for (let x = 26; x <= 42; x += 2) {
    setPixel(image, x, 47 + (x % 4 === 0 ? 1 : 0), INK)
  }
  for (let x = 54; x <= 70; x += 2) {
    setPixel(image, x, 47 + (x % 4 === 0 ? 1 : 0), INK)
  }
}

function referenceIdealScene(): RawImage {
  const current = baseScene()
  const ideal = hiddenScene(current)
  drawClosedLines(ideal)
  return ideal
}

async function pngOf(image: RawImage): Promise<Buffer> {
  return sharp(image.data, {
    raw: { width: image.width, height: image.height, channels: 4 }
  })
    .png()
    .toBuffer()
}

async function extract(input: {
  reference: RawImage
  current: RawImage
  hidden: RawImage
}): Promise<Awaited<ReturnType<typeof assessAndExtractFacialPart>>> {
  return assessAndExtractFacialPart({
    referenceBytes: await pngOf(input.reference),
    referenceMeta: null,
    currentComposite: input.current,
    hiddenBase: input.hidden,
    actionKey: 'eyes.closed',
    actionScope: 'eyes',
    targetBbox: TARGET_BBOX,
    maskBytes: null,
    baseFingerprint: 'a'.repeat(64)
  })
}

describe('assessAndExtractFacialPart', () => {
  it('extracts two transparent eye line parts from a same-canvas reference', async () => {
    const current = baseScene()
    const hidden = hiddenScene(current)
    const reference = referenceIdealScene()
    const result = await extract({ reference, current, hidden })
    expect(result.quality).toBe('extractable')
    expect(result.reason).toBeNull()
    expect(result.transform).toMatchObject({
      scale: expect.closeTo(1, 2),
      rotationDeg: expect.closeTo(0, 2),
      offsetX: expect.closeTo(0, 2),
      offsetY: expect.closeTo(0, 2)
    })
    expect(result.parts).toHaveLength(2)
    expect(result.parts.map((part) => part.name)).toEqual(['左眼线', '右眼线'])
    for (const part of result.parts) {
      expect(part.bbox[0]).toBeGreaterThanOrEqual(TARGET_BBOX[0])
      expect(part.bbox[2]).toBeLessThanOrEqual(TARGET_BBOX[2])
      const decoded = await sharp(part.bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
      expect(decoded.info.width).toBe(part.width)
      expect(decoded.info.height).toBe(part.height)
      let transparent = 0
      for (let index = 3; index < decoded.data.length; index += 4) {
        if ((decoded.data[index] ?? 0) === 0) transparent += 1
      }
      expect(transparent).toBeGreaterThan(0)
    }
  })

  it('recovers a scaled, rotated and translated reference before extracting pixels', async () => {
    const current = baseScene()
    const hidden = hiddenScene(current)
    const reference = synthesizeReference(referenceIdealScene(), {
      scale: 1.04,
      rotationDeg: 1.4,
      offsetX: 2.5,
      offsetY: -1.5
    })
    const result = await extract({ reference, current, hidden })
    expect(result.quality).toBe('extractable')
    expect(result.transform?.scale).toBeGreaterThan(1.0)
    expect(result.transform?.scale).toBeLessThan(1.08)
    expect(Math.abs(result.transform?.rotationDeg ?? 0)).toBeGreaterThan(0.4)
    expect(Math.abs(result.transform?.rotationDeg ?? 0)).toBeLessThan(2.6)
    expect(result.parts.length).toBeGreaterThan(0)
  })

  it('rejects a rectangular skin patch instead of pasting it over the face', async () => {
    const current = baseScene()
    const hidden = hiddenScene(current)
    const reference = clone(hidden)
    fillRect(reference, 28, 44, 68, 52, [220, 185, 160, 255])
    const result = await extract({ reference, current, hidden })
    expect(result.quality).toBe('reference_only')
    expect(result.parts).toEqual([])
    expect(result.reason).toMatch(/矩形|肤色/)
  })

  it('rejects a reference whose unedited region does not match the current canvas', async () => {
    const current = baseScene()
    const hidden = hiddenScene(current)
    const reference = clone(referenceIdealScene())
    fillRect(reference, 8, 8, 88, 28, [20, 20, 120, 255])
    fillRect(reference, 12, 60, 26, 74, [200, 200, 10, 255])
    const result = await extract({ reference, current, hidden })
    expect(result.quality).toBe('reference_only')
    expect(result.reason).toContain('对齐')
  })
})

describe('prepareTransparentPart', () => {
  it('accepts a transparent line-art part inside the target area', async () => {
    const part = blank()
    drawClosedLines(part)
    const checked = await prepareTransparentPart({
      bytes: await pngOf(part),
      canvas: { width: CANVAS, height: CANVAS },
      targetBbox: TARGET_BBOX
    })
    expect(checked.ok).toBe(true)
    if (checked.ok) {
      expect(checked.bbox[0]).toBeGreaterThanOrEqual(TARGET_BBOX[0])
      expect(checked.bbox[2]).toBeLessThanOrEqual(TARGET_BBOX[2])
    }
  })

  it('rejects a full-face image and an opaque rectangle as transparent parts', async () => {
    const fullFace = baseScene()
    const rejectedFace = await prepareTransparentPart({
      bytes: await pngOf(fullFace),
      canvas: { width: CANVAS, height: CANVAS },
      targetBbox: TARGET_BBOX
    })
    expect(rejectedFace.ok).toBe(false)
    if (!rejectedFace.ok) expect(rejectedFace.reason).toContain('透明')

    const rectangle = blank()
    fillRect(rectangle, 30, 44, 60, 52, INK)
    const rejectedRect = await prepareTransparentPart({
      bytes: await pngOf(rectangle),
      canvas: { width: CANVAS, height: CANVAS },
      targetBbox: TARGET_BBOX
    })
    expect(rejectedRect.ok).toBe(false)
    if (!rejectedRect.ok) expect(rejectedRect.reason).toMatch(/矩形/)
  })

  it('rejects parts with a canvas size mismatch or outside the target area', async () => {
    const small = blank(48, 48)
    drawClosedLines(small)
    const mismatch = await prepareTransparentPart({
      bytes: await pngOf(small),
      canvas: { width: CANVAS, height: CANVAS },
      targetBbox: TARGET_BBOX
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.reason).toContain('尺寸')

    const outside = blank()
    fillRect(outside, 2, 2, 10, 4, INK)
    const away = await prepareTransparentPart({
      bytes: await pngOf(outside),
      canvas: { width: CANVAS, height: CANVAS },
      targetBbox: TARGET_BBOX
    })
    expect(away.ok).toBe(false)
    if (!away.ok) expect(away.reason).toContain('动作区域')
  })
})

describe('facialAssetCacheKey', () => {
  it('changes when the main image, action, transform, mask or base layers change', () => {
    const base = {
      mainContentHash: 'a'.repeat(64),
      actionKey: 'eyes.closed',
      transform: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 },
      maskAssetId: null,
      baseFingerprint: 'b'.repeat(64)
    }
    const key = facialAssetCacheKey(base)
    expect(facialAssetCacheKey({ ...base, mainContentHash: 'c'.repeat(64) })).not.toBe(key)
    expect(facialAssetCacheKey({ ...base, actionKey: 'mouth.open' })).not.toBe(key)
    expect(
      facialAssetCacheKey({
        ...base,
        transform: { scale: 1.02, offsetX: 0, offsetY: 0, rotationDeg: 0 }
      })
    ).not.toBe(key)
    expect(facialAssetCacheKey({ ...base, maskAssetId: 'ast_mask' })).not.toBe(key)
    expect(facialAssetCacheKey({ ...base, baseFingerprint: 'd'.repeat(64) })).not.toBe(key)
  })
})
