import { writePsdBuffer, type Layer } from 'ag-psd'

export const PSD_FIXTURE_WIDTH = 1024

export const PSD_FIXTURE_HEIGHT = 1024

/** 顺序即解析结果的期望顺序：ag-psd 的 children 与面板一致自上而下，组条目紧跟其子图层。 */
export const PSD_FIXTURE_LAYER_NAMES = [
  'body',
  'face',
  'hair',
  'eyes',
  'mouth',
  'extras',
  'eyebrows',
  'note',
  'adjust'
] as const

type Rgba = readonly [number, number, number, number]

interface LayerBox {
  left: number
  top: number
  width: number
  height: number
}

function solid(width: number, height: number, color: Rgba): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < data.length; index += 4) {
    data[index] = color[0]!
    data[index + 1] = color[1]!
    data[index + 2] = color[2]!
    data[index + 3] = color[3]!
  }
  return data
}

function raster(
  name: string,
  box: LayerBox,
  color: Rgba,
  extra: Omit<Partial<Layer>, 'imageData'> = {}
): Layer {
  return {
    name,
    left: box.left,
    top: box.top,
    right: box.left + box.width,
    bottom: box.top + box.height,
    imageData: { width: box.width, height: box.height, data: solid(box.width, box.height, color) },
    ...extra
  }
}

let cached: Buffer | null = null

/** 真实可解析的分层 PSD：覆盖可见性、透明度、混合模式、组、文本与调整图层。 */
export function fixturePsdBytes(): Buffer {
  if (cached) return cached
  const children: Layer[] = [
    raster('body', { left: 0, top: 0, width: 1024, height: 1024 }, [28, 86, 104, 255]),
    raster('face', { left: 252, top: 140, width: 520, height: 560 }, [242, 205, 180, 255]),
    raster('hair', { left: 172, top: 20, width: 680, height: 820 }, [70, 48, 36, 255], {
      hidden: true,
      opacity: 0.6,
      blendMode: 'multiply'
    }),
    raster('eyes', { left: 332, top: 360, width: 360, height: 110 }, [40, 72, 110, 255], { opacity: 0.9 }),
    raster('mouth', { left: 422, top: 580, width: 180, height: 70 }, [190, 94, 88, 255]),
    {
      name: 'extras',
      opened: true,
      children: [
        raster('eyebrows', { left: 352, top: 320, width: 320, height: 36 }, [65, 45, 35, 255]),
        {
          name: 'note',
          left: 340,
          top: 660,
          right: 680,
          bottom: 730,
          text: { text: 'agent2live', left: 340, top: 660, right: 680, bottom: 730 },
          imageData: { width: 340, height: 70, data: solid(340, 70, [20, 20, 20, 255]) }
        }
      ]
    },
    {
      name: 'adjust',
      left: 0,
      top: 0,
      right: 1024,
      bottom: 1024,
      adjustment: { type: 'invert' }
    }
  ]
  cached = writePsdBuffer(
    { width: PSD_FIXTURE_WIDTH, height: PSD_FIXTURE_HEIGHT, children },
    { noBackground: true }
  )
  return cached
}

/** 小尺寸 PSD，用来覆盖命名与资源守卫，避免重复生成大图。 */
export function buildPsdWithLayerNames(
  names: readonly string[],
  options: { width?: number; height?: number } = {}
): Buffer {
  const width = options.width ?? 128
  const height = options.height ?? 128
  const children: Layer[] = names.map((name, index) => ({
    name,
    imageData: {
      width,
      height,
      data: solid(width, height, [20 + index * 10, 60, 90, 255])
    }
  }))
  return writePsdBuffer({ width, height, children }, { noBackground: true })
}

/** 带活动矢量蒙版的图层，用于验证解析器拒绝无法栅格化的蒙版。 */
export function buildPsdWithVectorMask(): Buffer {
  const width = 128
  const height = 128
  const children: Layer[] = [
    {
      name: 'face',
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      imageData: { width, height, data: solid(width, height, [230, 200, 180, 255]) },
      vectorMask: { paths: [], invert: false, disable: false }
    }
  ]
  return writePsdBuffer({ width, height, children }, { noBackground: true })
}

/** 两图层小 PSD，与依赖完整文档形状的断言解耦。 */
export function tinyPsdBytes(): Buffer {
  return buildPsdWithLayerNames(['body', 'face'])
}
