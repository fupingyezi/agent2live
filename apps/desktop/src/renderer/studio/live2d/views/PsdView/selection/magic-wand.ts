export interface MagicWandImage {
  data: Uint8ClampedArray
  width: number
  height: number
}

export interface MagicWandSeed {
  x: number
  y: number
}

export interface MagicWandOptions {
  /** 容差按单通道 0–255 的 RGBA 欧氏距离解释。 */
  tolerance: number
  contiguous: boolean
  /** 限定在已有叶子选区之内，例如当前图层的 alpha 范围。 */
  baseMask?: Uint8Array | null
}

/** 尺寸与缓冲区必须先自洽，否则像素索引会静默读到相邻行。 */
function assertImage(image: MagicWandImage): number {
  const { width, height } = image
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('magic wand image dimensions must be non-negative integers')
  }
  const pixels = width * height
  if (image.data.length !== pixels * 4) {
    throw new RangeError('magic wand image data length does not match its dimensions')
  }
  return pixels
}

export function magicWandMask(
  image: MagicWandImage,
  seed: MagicWandSeed,
  options: MagicWandOptions
): Uint8Array {
  const pixels = assertImage(image)
  const mask = new Uint8Array(pixels)
  const baseMask = options.baseMask ?? null
  if (baseMask !== null && baseMask.length !== pixels) {
    throw new RangeError('magic wand base mask length does not match the image')
  }
  if (pixels === 0 || !Number.isFinite(seed.x) || !Number.isFinite(seed.y)) return mask

  const seedX = Math.floor(seed.x)
  const seedY = Math.floor(seed.y)
  if (seedX < 0 || seedY < 0 || seedX >= image.width || seedY >= image.height) return mask

  const seedPixel = seedY * image.width + seedX
  // 起点落在限定范围之外时整次点选无意义，连续与全局模式都返回空选区。
  if (baseMask !== null && (baseMask[seedPixel] ?? 0) === 0) return mask

  const data = image.data
  const seedOffset = seedPixel * 4
  const seedRed = data[seedOffset] ?? 0
  const seedGreen = data[seedOffset + 1] ?? 0
  const seedBlue = data[seedOffset + 2] ?? 0
  const seedAlpha = data[seedOffset + 3] ?? 0
  const tolerance = Number.isNaN(options.tolerance) ? 0 : Math.max(0, options.tolerance)
  const limit = tolerance * tolerance

  const qualifies = (pixel: number): boolean => {
    if (baseMask !== null && (baseMask[pixel] ?? 0) === 0) return false
    const offset = pixel * 4
    const red = (data[offset] ?? 0) - seedRed
    const green = (data[offset + 1] ?? 0) - seedGreen
    const blue = (data[offset + 2] ?? 0) - seedBlue
    const alpha = (data[offset + 3] ?? 0) - seedAlpha
    return red * red + green * green + blue * blue + alpha * alpha <= limit
  }

  if (!options.contiguous) {
    for (let pixel = 0; pixel < pixels; pixel += 1) {
      if (qualifies(pixel)) mask[pixel] = 1
    }
    return mask
  }

  const { width } = image
  const stack = new Int32Array(pixels)
  let top = 0
  const visit = (pixel: number): void => {
    if (mask[pixel] === 1) return
    if (!qualifies(pixel)) return
    mask[pixel] = 1
    stack[top] = pixel
    top += 1
  }

  visit(seedPixel)
  while (top > 0) {
    top -= 1
    const pixel = stack[top] ?? 0
    const column = pixel % width
    if (column > 0) visit(pixel - 1)
    if (column < width - 1) visit(pixel + 1)
    if (pixel >= width) visit(pixel - width)
    if (pixel < pixels - width) visit(pixel + width)
  }
  return mask
}
