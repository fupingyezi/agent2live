/** 形态学半径上限把单次扩边/收边的代价限制在可交互范围内。 */
export const MASK_RADIUS_LIMIT = 64

export type MaskBooleanOperation = 'replace' | 'add' | 'subtract' | 'intersect' | 'invert'

function assertMask(mask: Uint8Array, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('mask dimensions must be non-negative integers')
  }
  if (mask.length !== width * height) {
    throw new RangeError('mask length does not match its dimensions')
  }
}

function isSelected(mask: Uint8Array, index: number): number {
  return (mask[index] ?? 0) === 0 ? 0 : 1
}

/** 布尔运算只读取 0/1 语义，任何非零字节都按选中处理。 */
export function applyMaskOp(base: Uint8Array, next: Uint8Array, operation: MaskBooleanOperation): Uint8Array {
  if (base.length !== next.length) {
    throw new RangeError('mask boolean operations require equally sized masks')
  }
  const result = new Uint8Array(base.length)
  for (let index = 0; index < base.length; index += 1) {
    const left = isSelected(base, index)
    const right = isSelected(next, index)
    switch (operation) {
      case 'replace':
        result[index] = right
        break
      case 'add':
        result[index] = left === 1 || right === 1 ? 1 : 0
        break
      case 'subtract':
        result[index] = left === 1 && right === 0 ? 1 : 0
        break
      case 'intersect':
        result[index] = left === 1 && right === 1 ? 1 : 0
        break
      case 'invert':
        result[index] = left === 1 ? 0 : 1
        break
    }
  }
  return result
}

function boundedRadius(radius: number): number {
  if (!Number.isFinite(radius)) return 0
  return Math.min(MASK_RADIUS_LIMIT, Math.max(0, Math.trunc(radius)))
}

function rowPass(
  source: Uint8Array,
  width: number,
  height: number,
  radius: number,
  grow: boolean
): Uint8Array {
  const target = new Uint8Array(source.length)
  const fullWindow = radius * 2 + 1
  for (let row = 0; row < height; row += 1) {
    const offset = row * width
    let count = 0
    let right = -1
    let left = 0
    for (let column = 0; column < width; column += 1) {
      const windowRight = Math.min(width - 1, column + radius)
      while (right < windowRight) {
        right += 1
        count += isSelected(source, offset + right)
      }
      const windowLeft = Math.max(0, column - radius)
      while (left < windowLeft) {
        count -= isSelected(source, offset + left)
        left += 1
      }
      target[offset + column] = (grow ? count > 0 : count === fullWindow) ? 1 : 0
    }
  }
  return target
}

function columnPass(
  source: Uint8Array,
  width: number,
  height: number,
  radius: number,
  grow: boolean
): Uint8Array {
  const target = new Uint8Array(source.length)
  const fullWindow = radius * 2 + 1
  for (let column = 0; column < width; column += 1) {
    let count = 0
    let bottom = -1
    let top = 0
    for (let row = 0; row < height; row += 1) {
      const windowBottom = Math.min(height - 1, row + radius)
      while (bottom < windowBottom) {
        bottom += 1
        count += isSelected(source, bottom * width + column)
      }
      const windowTop = Math.max(0, row - radius)
      while (top < windowTop) {
        count -= isSelected(source, top * width + column)
        top += 1
      }
      target[row * width + column] = (grow ? count > 0 : count === fullWindow) ? 1 : 0
    }
  }
  return target
}

/** 方形结构元可拆成一次行扩张加一次列扩张，保持结果与半径阈值确定。 */
export function expandMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  assertMask(mask, width, height)
  const bounded = boundedRadius(radius)
  if (bounded === 0) return Uint8Array.from(mask)
  return columnPass(rowPass(mask, width, height, bounded, true), width, height, bounded, true)
}

/** 画布外的像素视为未选中，所以贴边的选中区域收边后同样向内退。 */
export function contractMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  assertMask(mask, width, height)
  const bounded = boundedRadius(radius)
  if (bounded === 0) return Uint8Array.from(mask)
  return columnPass(rowPass(mask, width, height, bounded, false), width, height, bounded, false)
}
