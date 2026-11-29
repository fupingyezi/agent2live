import sharp from 'sharp'

export interface Live2DPreparationFixture {
  bytes: Buffer
  width: number
  height: number
}

/** 合成图只用 SVG 描述几何，透明背景不铺底，白色背景铺满不透明矩形。 */
function svgOf(size: number, background: 'transparent' | 'white', shapes: string): string {
  const backdrop =
    background === 'transparent' ? '' : `<rect width="${size}" height="${size}" fill="#ffffff"/>`
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`,
    backdrop,
    shapes,
    '</svg>'
  ].join('')
}

async function render(
  size: number,
  background: 'transparent' | 'white',
  shapes: string
): Promise<Live2DPreparationFixture> {
  const bytes = await sharp(Buffer.from(svgOf(size, background, shapes)))
    .png()
    .toBuffer()
  return { bytes, width: size, height: size }
}

/** 单个主体完全落在画布内部，四周留出足够空白。 */
export const transparentSingle: Live2DPreparationFixture = await render(
  1024,
  'transparent',
  '<circle cx="512" cy="512" r="220" fill="#2f6fdb"/>'
)

/** 不透明白底上的近白主体，用于验证背景与主体颜色距离过近。 */
export const whiteOnWhite: Live2DPreparationFixture = await render(
  1024,
  'white',
  '<circle cx="512" cy="512" r="220" fill="#f5f5f5"/>'
)

/** 左右分离的两个主体，用于验证主体计数。 */
export const twoSubjects: Live2DPreparationFixture = await render(
  1024,
  'transparent',
  [
    '<circle cx="256" cy="512" r="140" fill="#d24b4b"/>',
    '<circle cx="768" cy="512" r="140" fill="#3f63d9"/>'
  ].join('')
)

/** 上下左右都由留白分隔的四格排版，用于验证蒙太奇检测。 */
export const montage: Live2DPreparationFixture = await render(
  1024,
  'transparent',
  [
    '<circle cx="256" cy="256" r="150" fill="#d24b4b"/>',
    '<circle cx="768" cy="256" r="150" fill="#3f63d9"/>',
    '<circle cx="256" cy="768" r="150" fill="#3fa36b"/>',
    '<circle cx="768" cy="768" r="150" fill="#e0a63c"/>'
  ].join('')
)

/** 主体同时贴住左边和底边，且覆盖面积远小于一半画布。 */
export const edgeTouching: Live2DPreparationFixture = await render(
  1024,
  'transparent',
  '<rect x="0" y="700" width="280" height="324" fill="#7a4bd2"/>'
)

/** 低于 512 像素下限的短边，用于验证分辨率检查。 */
export const lowResolution: Live2DPreparationFixture = await render(
  256,
  'transparent',
  '<circle cx="128" cy="128" r="90" fill="#2f6fdb"/>'
)
