import sharp from 'sharp'

export interface Live2DPreparationFixture {
  bytes: Buffer
  width: number
  height: number
}

type Background = 'transparent' | { color: string }

/** 合成图只用 SVG 描述几何，透明背景不铺底，实色背景铺满不透明矩形。 */
function svgOf(width: number, height: number, background: Background, shapes: string): string {
  const backdrop =
    background === 'transparent'
      ? ''
      : `<rect width="${width}" height="${height}" fill="${background.color}"/>`
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    backdrop,
    shapes,
    '</svg>'
  ].join('')
}

async function render(
  width: number,
  height: number,
  background: Background,
  shapes: string
): Promise<Live2DPreparationFixture> {
  const bytes = await sharp(Buffer.from(svgOf(width, height, background, shapes)))
    .png()
    .toBuffer()
  return { bytes, width, height }
}

/** EXIF orientation 6 表示存储的横向像素顺时针旋转后显示；fixture 记录显示尺寸。 */
async function renderOrientedJpeg(
  width: number,
  height: number,
  background: Background,
  shapes: string
): Promise<Live2DPreparationFixture> {
  const bytes = await sharp(Buffer.from(svgOf(width, height, background, shapes)))
    .jpeg({ quality: 95 })
    .withMetadata({ orientation: 6 })
    .toBuffer()
  return { bytes, width: height, height: width }
}

/** 单个主体完全落在画布内部，四周留出足够空白。 */
export const transparentSingle: Live2DPreparationFixture = await render(
  1024,
  1024,
  'transparent',
  '<circle cx="512" cy="512" r="220" fill="#2f6fdb"/>'
)

/** 不透明白底上的近白主体，颜色距离落在警告区间。 */
export const whiteOnWhite: Live2DPreparationFixture = await render(
  1024,
  1024,
  { color: '#ffffff' },
  '<circle cx="512" cy="512" r="220" fill="#f5f5f5"/>'
)

/** 不透明白底上的高对比主体，用于验证不会产生误报的前景与边界结论。 */
export const solidBackgroundSubject: Live2DPreparationFixture = await render(
  1024,
  1024,
  { color: '#ffffff' },
  '<circle cx="512" cy="512" r="220" fill="#2f6fdb"/>'
)

/** 左右分离的两个主体，用于验证主体计数。 */
export const twoSubjects: Live2DPreparationFixture = await render(
  1024,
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
  1024,
  'transparent',
  '<rect x="0" y="700" width="280" height="324" fill="#7a4bd2"/>'
)

/** 低于 512 像素下限的短边，用于验证分辨率检查。 */
export const lowResolution: Live2DPreparationFixture = await render(
  256,
  256,
  'transparent',
  '<circle cx="128" cy="128" r="90" fill="#2f6fdb"/>'
)

/** 存储尺寸 400x300、显示尺寸 300x400 的 EXIF orientation 6 JPEG。 */
export const orientationJpeg: Live2DPreparationFixture = await renderOrientedJpeg(
  400,
  300,
  { color: '#f2f2f2' },
  '<circle cx="200" cy="150" r="80" fill="#2f6fdb"/>'
)

/** 长边 1536 的图需要先缩小再统计，近白主体让背景距离落在警告区间。 */
export const largeCanvas: Live2DPreparationFixture = await render(
  1024,
  1536,
  { color: '#ffffff' },
  '<circle cx="512" cy="768" r="200" fill="#f0f0f0"/>'
)

/** 宽而矮的画布：脚部裁剪带低于资产下限，需要补透明边后才能入库。 */
export const wideShort: Live2DPreparationFixture = await render(
  1024,
  200,
  'transparent',
  '<circle cx="512" cy="100" r="70" fill="#2f6fdb"/>'
)

/** 长边超过观察上限的横向画布，用于验证等比降采样与长宽比例保持。 */
export const largeWide: Live2DPreparationFixture = await render(
  2048,
  1024,
  'transparent',
  '<circle cx="1024" cy="512" r="400" fill="#2f6fdb"/>'
)
