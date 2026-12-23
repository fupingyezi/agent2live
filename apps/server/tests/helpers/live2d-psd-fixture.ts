import { writePsdBuffer, type Layer } from 'ag-psd'
import sharp from 'sharp'
import type { Live2DLayerRole } from '@agent2live/contracts'

export const PSD_FIXTURE_WIDTH = 1024

export const PSD_FIXTURE_HEIGHT = 1024

/** 顺序即 PSD 存储顺序：ag-psd 的 children 自下而上，组条目紧跟其子图层。 */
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

export const FACIAL_FIXTURE_WIDTH = 256

export const FACIAL_FIXTURE_HEIGHT = 256

export type FacialFixtureVariant = 'default' | 'shared_eyes' | 'baked_face' | 'hole_face'

export interface FacialFixtureLayerSpec {
  id: string
  name: string
  role: Live2DLayerRole
  bbox: readonly [number, number, number, number]
  color: readonly [number, number, number, number]
  visible: boolean
  opacity: number
  blendMode: string
  locked: boolean
}

interface FacialLayerSeed {
  id: string
  name: string
  role: Live2DLayerRole
  bbox: readonly [number, number, number, number]
  color: readonly [number, number, number, number]
  visible?: boolean
}

const FACIAL_BASE_LAYERS: readonly FacialLayerSeed[] = [
  { id: 'body', name: 'body', role: 'body', bbox: [0, 160, 256, 256], color: [26, 60, 90, 255] },
  { id: 'face', name: 'face', role: 'face', bbox: [48, 24, 208, 232], color: [240, 205, 180, 255] }
]

const FACIAL_EYE_LAYERS: readonly FacialLayerSeed[] = [
  { id: 'eye_shadow', name: '双眼眼影', role: 'eyes', bbox: [60, 96, 196, 112], color: [120, 110, 150, 255] },
  {
    id: 'eye_left_white',
    name: '左眼白',
    role: 'eyes',
    bbox: [64, 100, 112, 140],
    color: [250, 248, 240, 255]
  },
  {
    id: 'eye_left_iris',
    name: '左虹膜',
    role: 'eyes',
    bbox: [76, 108, 100, 132],
    color: [40, 110, 200, 255]
  },
  { id: 'eye_left_pupil', name: '左瞳孔', role: 'eyes', bbox: [82, 114, 94, 126], color: [15, 15, 30, 255] },
  {
    id: 'eye_left_highlight',
    name: '左眼高光',
    role: 'eyes',
    bbox: [85, 116, 91, 122],
    color: [255, 240, 120, 255]
  },
  { id: 'eye_left_lash', name: '左睫毛', role: 'eyes', bbox: [64, 96, 112, 104], color: [30, 20, 20, 255] },
  {
    id: 'eye_right_white',
    name: '右眼白',
    role: 'eyes',
    bbox: [144, 100, 192, 140],
    color: [246, 244, 236, 255]
  },
  {
    id: 'eye_right_iris',
    name: '右虹膜',
    role: 'eyes',
    bbox: [156, 108, 180, 132],
    color: [50, 130, 190, 255]
  },
  {
    id: 'eye_right_pupil',
    name: '右瞳孔',
    role: 'eyes',
    bbox: [162, 114, 174, 126],
    color: [20, 12, 36, 255]
  },
  {
    id: 'eye_right_highlight',
    name: '右眼高光',
    role: 'eyes',
    bbox: [165, 116, 171, 122],
    color: [250, 230, 150, 255]
  },
  { id: 'eye_right_lash', name: '右睫毛', role: 'eyes', bbox: [144, 96, 192, 104], color: [36, 24, 24, 255] }
]

const FACIAL_SHARED_EYE_LAYERS: readonly FacialLayerSeed[] = [
  { id: 'eyes_shared', name: '双眼', role: 'eyes', bbox: [64, 96, 192, 140], color: [40, 110, 200, 255] }
]

const FACIAL_MOUTH_LAYERS: readonly FacialLayerSeed[] = [
  { id: 'mouth_inner', name: '口腔', role: 'mouth', bbox: [112, 164, 144, 184], color: [110, 30, 44, 255] },
  { id: 'mouth_teeth', name: '牙齿', role: 'mouth', bbox: [116, 166, 140, 174], color: [252, 252, 246, 255] },
  { id: 'mouth_line', name: '唇线', role: 'mouth', bbox: [104, 156, 152, 162], color: [196, 82, 92, 255] }
]

const FACIAL_PROTECTED_LAYERS: readonly FacialLayerSeed[] = [
  { id: 'brows', name: '眉毛', role: 'other', bbox: [72, 88, 184, 98], color: [66, 44, 32, 255] },
  { id: 'glasses', name: '眼镜框', role: 'other', bbox: [56, 104, 200, 110], color: [36, 44, 60, 255] },
  { id: 'bangs', name: '刘海', role: 'hair_front', bbox: [48, 24, 208, 80], color: [74, 48, 38, 255] },
  {
    id: 'decoration',
    name: '星星装饰',
    role: 'other',
    bbox: [8, 8, 40, 40],
    color: [230, 200, 70, 255],
    visible: false
  }
]

function finalizedSpecs(seeds: readonly FacialLayerSeed[]): FacialFixtureLayerSpec[] {
  return seeds.map((seed) => ({
    ...seed,
    visible: seed.visible ?? true,
    opacity: 1,
    blendMode: 'normal',
    locked: false
  }))
}

/** 双眼各五层加共用眼影共十一层，外加眉毛、镜框、刘海、多层嘴与默认隐藏装饰。 */
export function facialFixtureLayers(variant: FacialFixtureVariant = 'default'): FacialFixtureLayerSpec[] {
  const eyeLayers =
    variant === 'shared_eyes' ? FACIAL_SHARED_EYE_LAYERS : variant === 'baked_face' ? [] : FACIAL_EYE_LAYERS
  const faceLayers =
    variant === 'baked_face'
      ? [
          {
            id: 'face',
            name: '脸部含眼睛',
            role: 'face' as const,
            bbox: [48, 24, 208, 232] as const,
            color: [240, 205, 180, 255] as const
          }
        ]
      : FACIAL_BASE_LAYERS.filter((layer) => layer.id === 'face')
  const baseLayers =
    variant === 'baked_face' ? FACIAL_BASE_LAYERS.filter((layer) => layer.id === 'body') : FACIAL_BASE_LAYERS
  return finalizedSpecs([
    ...baseLayers.filter((layer) => layer.id === 'body'),
    ...faceLayers,
    ...eyeLayers,
    ...FACIAL_MOUTH_LAYERS,
    ...FACIAL_PROTECTED_LAYERS
  ])
}

/** 每层一个落在自身不透明区域、且不被上层遮挡的采样点，用于合成前后颜色核对。 */
export const FACIAL_FIXTURE_SAMPLE_POINTS: Readonly<Record<string, readonly [number, number]>> = {
  body: [12, 240],
  face: [56, 200],
  eye_shadow: [120, 100],
  eye_left_white: [68, 130],
  eye_left_iris: [78, 120],
  eye_left_pupil: [92, 124],
  eye_left_highlight: [88, 119],
  eye_left_lash: [88, 99],
  eye_right_white: [188, 130],
  eye_right_iris: [178, 120],
  eye_right_pupil: [172, 124],
  eye_right_highlight: [168, 119],
  eye_right_lash: [168, 99],
  mouth_inner: [114, 181],
  mouth_teeth: [120, 170],
  mouth_line: [128, 159],
  brows: [128, 93],
  glasses: [128, 107],
  bangs: [128, 50],
  decoration: [20, 20]
}

/** 底图脸部在眼睛区域透明，隐藏原眼组后会露出透明穿孔。 */
export const FACIAL_FIXTURE_FACE_HOLE: readonly [number, number, number, number] = [60, 96, 196, 144]

export const FACIAL_FIXTURE_BASE_POSE = { eyes: 'open', mouth: 'closed' } as const

export const FACIAL_FIXTURE_MOUTH_OPEN_POSE = { eyes: 'open', mouth: 'open' } as const

/** 按图层包围盒生成纯色 RGBA PNG；可选全局坐标的透明孔用于构造隐藏后穿孔样例。 */
export async function facialFixtureLayerPng(
  spec: FacialFixtureLayerSpec,
  options: { hole?: readonly [number, number, number, number] } = {}
): Promise<Buffer> {
  const width = spec.bbox[2] - spec.bbox[0]
  const height = spec.bbox[3] - spec.bbox[1]
  const [r, g, b, a] = spec.color
  if (options.hole === undefined) {
    return sharp({
      create: { width, height, channels: 4, background: { r, g, b, alpha: a / 255 } }
    })
      .png()
      .toBuffer()
  }
  const [hx0, hy0, hx1, hy1] = options.hole
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const canvasX = spec.bbox[0] + x
      const canvasY = spec.bbox[1] + y
      const offset = (y * width + x) * 4
      const inHole = canvasX >= hx0 && canvasX < hx1 && canvasY >= hy0 && canvasY < hy1
      data[offset] = r
      data[offset + 1] = g
      data[offset + 2] = b
      data[offset + 3] = inHole ? 0 : a
    }
  }
  return sharp(Buffer.from(data), { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()
}
