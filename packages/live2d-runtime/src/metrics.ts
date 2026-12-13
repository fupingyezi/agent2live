export interface DrawableBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface Live2DViewport {
  width: number
  height: number
}

export interface Live2DMetrics {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
  headAnchor: { x: number; y: number }
  viewport: Live2DViewport
}

const HEAD_BAND_HEIGHT = 0.2

function validBounds(bounds: DrawableBounds): boolean {
  return (
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
  )
}

export function measureDrawableBounds(
  boundsOf: (index: number) => DrawableBounds,
  count: number,
  viewport: Live2DViewport
): Live2DMetrics | null {
  if (
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null
  }

  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (let index = 0; index < count; index += 1) {
    const bounds = boundsOf(index)
    if (!validBounds(bounds)) continue
    left = Math.min(left, bounds.x)
    top = Math.min(top, bounds.y)
    right = Math.max(right, bounds.x + bounds.width)
    bottom = Math.max(bottom, bounds.y + bounds.height)
  }
  if (left > right || top > bottom) return null

  const bandBottom = top + (bottom - top) * HEAD_BAND_HEIGHT
  let headLeft = Infinity
  let headRight = -Infinity
  for (let index = 0; index < count; index += 1) {
    const bounds = boundsOf(index)
    if (!validBounds(bounds)) continue
    if (bounds.y >= bandBottom || bounds.y + bounds.height <= top) continue
    headLeft = Math.min(headLeft, bounds.x)
    headRight = Math.max(headRight, bounds.x + bounds.width)
  }
  if (headLeft > headRight) {
    headLeft = left
    headRight = right
  }

  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    headAnchor: {
      x: (headLeft + headRight) / 2,
      y: top
    },
    viewport: { width: viewport.width, height: viewport.height }
  }
}

export function headAnchorOffset(metrics: Live2DMetrics, scale: number): { x: number; y: number } | null {
  if (!Number.isFinite(scale) || scale <= 0) return null
  return {
    x: (metrics.headAnchor.x - metrics.viewport.width / 2) * scale,
    y: (metrics.headAnchor.y - metrics.viewport.height) * scale
  }
}

export function hitAnyDrawable(
  boundsOf: (index: number) => DrawableBounds,
  count: number,
  x: number,
  y: number
): boolean {
  for (let index = 0; index < count; index += 1) {
    const bounds = boundsOf(index)
    if (!validBounds(bounds)) continue
    if (x >= bounds.x && x <= bounds.x + bounds.width && y >= bounds.y && y <= bounds.y + bounds.height) {
      return true
    }
  }
  return false
}
