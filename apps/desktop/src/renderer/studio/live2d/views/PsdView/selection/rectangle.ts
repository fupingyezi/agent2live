export interface RectanglePoint {
  x: number
  y: number
}

function assertDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('mask dimensions must be non-negative integers')
  }
}

/**
 * 矩形选区按像素中心采样：两个角点排序后再夹到图层范围内，
 * 因此任意方向的拖动都会得到同一份 mask，落到图层外的部分直接丢弃。
 */
export function rectangleMask(
  start: RectanglePoint,
  end: RectanglePoint,
  width: number,
  height: number
): Uint8Array {
  assertDimensions(width, height)
  const mask = new Uint8Array(width * height)
  if (
    !Number.isFinite(start.x) ||
    !Number.isFinite(start.y) ||
    !Number.isFinite(end.x) ||
    !Number.isFinite(end.y)
  ) {
    return mask
  }

  const left = Math.min(start.x, end.x)
  const right = Math.max(start.x, end.x)
  const top = Math.min(start.y, end.y)
  const bottom = Math.max(start.y, end.y)

  const columnFrom = Math.max(0, Math.ceil(left - 0.5))
  const columnTo = Math.min(width, Math.ceil(right - 0.5))
  const rowFrom = Math.max(0, Math.ceil(top - 0.5))
  const rowTo = Math.min(height, Math.ceil(bottom - 0.5))
  if (columnFrom >= columnTo || rowFrom >= rowTo) return mask

  for (let row = rowFrom; row < rowTo; row += 1) {
    const offset = row * width
    for (let column = columnFrom; column < columnTo; column += 1) {
      mask[offset + column] = 1
    }
  }
  return mask
}
