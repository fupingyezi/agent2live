export interface MaskPoint {
  x: number
  y: number
}

function assertDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('mask dimensions must be non-negative integers')
  }
}

/**
 * 以像素中心做扫描线采样，并按奇偶规则配对交点；
 * 顶点顺序中重复走过的桥接边会被抵消，因此同一个轮廓也能表达孔洞。
 */
export function polygonMask(points: readonly MaskPoint[], width: number, height: number): Uint8Array {
  assertDimensions(width, height)
  const mask = new Uint8Array(width * height)
  if (points.length < 3) return mask
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return mask
  }

  const crossings: number[] = []
  for (let row = 0; row < height; row += 1) {
    const scanY = row + 0.5
    crossings.length = 0
    for (let index = 0; index < points.length; index += 1) {
      const start = points[index]!
      const end = points[(index + 1) % points.length]!
      if (start.y === end.y) continue
      const minY = Math.min(start.y, end.y)
      const maxY = Math.max(start.y, end.y)
      if (scanY < minY || scanY >= maxY) continue
      crossings.push(start.x + ((scanY - start.y) * (end.x - start.x)) / (end.y - start.y))
    }
    crossings.sort((left, right) => left - right)
    for (let pair = 0; pair + 1 < crossings.length; pair += 2) {
      const from = Math.max(0, Math.ceil((crossings[pair] ?? 0) - 0.5))
      const to = Math.min(width, Math.ceil((crossings[pair + 1] ?? 0) - 0.5))
      const rowOffset = row * width
      for (let column = from; column < to; column += 1) mask[rowOffset + column] = 1
    }
  }
  return mask
}

/** 自由套索按闭合多边形近似；连续重复点只增加无长度边，先合并保持后续处理线性。 */
export function lassoPathMask(points: readonly MaskPoint[], width: number, height: number): Uint8Array {
  const compact: MaskPoint[] = []
  for (const point of points) {
    const previous = compact[compact.length - 1]
    if (previous !== undefined && previous.x === point.x && previous.y === point.y) continue
    compact.push({ x: point.x, y: point.y })
  }
  return polygonMask(compact, width, height)
}
