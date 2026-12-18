import sharp from 'sharp'
import {
  cutPathFragmentModelRef,
  cutPathFrontMask,
  LAYER_OCCLUSION_SPLIT_DEFAULTS,
  LAYER_PATH_SPLIT_DEFAULTS,
  LAYER_SPLIT_DEFAULTS,
  LAYER_SPLIT_LIMITS,
  live2dLayerDocumentStateSchema,
  type LayerMaskIntersection,
  type LayerIntersectMaskInput,
  type LayerOcclusionFrontRegion,
  type LayerSplitByColorInput,
  type LayerSplitByColorResult,
  type LayerSplitByOcclusionInput,
  type LayerSplitByOcclusionResult,
  type LayerSplitByPathInput,
  type LayerSplitFragment,
  type LayerSplitResult,
  type Live2DLayerCutPath,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AgentRuntimeError } from '@agent2live/agent-runtime'
import type { AssetService } from '../../../platform/services/assets'
import type { Live2DDocumentService } from '../documents'

/** 拆分算子的宿主依赖：只读取冻结层与资产、登记新资产，不写图层文档。 */
export interface LayerSplitOperatorDeps {
  documents: Pick<Live2DDocumentService, 'get'>
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestGenerated'>
}

/** 算子运行上下文：runId 用于写入资产 provenance，隔离于用户选区来源。 */
export interface LayerSplitOperatorContext {
  runId: string
}

interface RgbaImage {
  width: number
  height: number
  data: Buffer
}

interface LayerSplitLayer {
  state: Live2DLayerDocumentState
  item: Live2DLayerDocumentItem
  width: number
  height: number
  originX: number
  originY: number
}

interface SelectedPixel {
  index: number
  r: number
  g: number
  b: number
  a: number
  lab: readonly [number, number, number]
  luma: number
}

interface SplitParams {
  threshold: number
  initCluster: number
  minRegionArea: number
  featherRadius: number
}

const ASSET_PREFIX = 'live2d-layer-asset'

const MASK_PREFIX = 'live2d-layer-mask'

const MAX_CLUSTER_SAMPLES = 4096

const KMEANS_ITERATIONS = 12

const LAB_EPSILON = 0.0001

function splitFail(code: string, detail: string): never {
  throw new AgentRuntimeError(code, { detail })
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function layerStateOf(
  documents: Pick<Live2DDocumentService, 'get'>,
  documentId: string
): Live2DLayerDocumentState {
  let document
  try {
    document = documents.get(documentId)
  } catch {
    splitFail('LAYER_OPERATION_INVALID', `layer document is not available: ${documentId}`)
  }
  if (document.kind !== 'layers') {
    splitFail('LAYER_OPERATION_INVALID', `document is not a layers document: ${documentId}`)
  }
  const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
  if (!parsed.success) {
    splitFail('LAYER_OPERATION_INVALID', `layers document state is invalid: ${documentId}`)
  }
  return parsed.data
}

function targetLayerOf(state: Live2DLayerDocumentState, layerId: string): Live2DDocumentItem {
  const item = state.items.find((candidate) => candidate.id === layerId)
  if (!item) splitFail('LAYER_OPERATION_INVALID', `layer is not in the document: ${layerId}`)
  if (item.locked) splitFail('LAYER_OPERATION_INVALID', `layer is locked: ${layerId}`)
  return item
}

type Live2DDocumentItem = Live2DLayerDocumentItem

function layerGeometry(
  item: Live2DLayerDocumentItem
): LayerSplitLayer['width'] extends never
  ? never
  : { width: number; height: number; originX: number; originY: number } {
  const width = item.bbox[2] - item.bbox[0]
  const height = item.bbox[3] - item.bbox[1]
  if (width <= 0 || height <= 0) {
    splitFail('LAYER_OPERATION_INVALID', `layer bbox is empty: ${item.id}`)
  }
  return { width, height, originX: item.bbox[0], originY: item.bbox[1] }
}

async function decodePng(
  assets: LayerSplitOperatorDeps['assets'],
  assetId: string,
  purpose: string
): Promise<RgbaImage> {
  let bytes: Buffer
  let mediaType: string
  try {
    mediaType = assets.getAsset(assetId).mediaType
    bytes = assets.openContent(assetId).bytes
  } catch {
    splitFail('ASSET_INVALID', `${purpose} asset is not registered: ${assetId}`)
  }
  if (mediaType !== 'image/png') {
    splitFail('ASSET_INVALID', `${purpose} asset must be image/png: ${assetId}`)
  }
  try {
    const decoded = await sharp(bytes, { failOn: 'error' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true })
    if (decoded.info.channels !== 4) {
      splitFail('ASSET_INVALID', `${purpose} asset is not RGBA: ${assetId}`)
    }
    return { width: decoded.info.width, height: decoded.info.height, data: decoded.data }
  } catch (error) {
    if (error instanceof AgentRuntimeError) throw error
    splitFail('ASSET_INVALID', `${purpose} asset cannot be decoded: ${assetId}`)
  }
}

async function openLayerPixels(deps: LayerSplitOperatorDeps, layer: LayerSplitLayer): Promise<RgbaImage> {
  const assetId = layer.item.pixelAssetId ?? layer.item.previewAssetId
  if (!assetId) splitFail('ASSET_INVALID', `layer has no pixel or preview asset: ${layer.item.id}`)
  const image = await decodePng(deps.assets, assetId, 'layer pixel')
  if (image.width !== layer.width || image.height !== layer.height) {
    splitFail(
      'ASSET_INVALID',
      `layer pixel asset ${assetId} is ${image.width}x${image.height}, expected ${layer.width}x${layer.height}`
    )
  }
  return image
}

function resolveMaskGeometry(
  state: Live2DLayerDocumentState,
  layer: LayerSplitLayer,
  input: LayerIntersectMaskInput,
  mask: RgbaImage
): { selectionOriginX: number; selectionOriginY: number } {
  if (input.selectionLayerId === null) return { selectionOriginX: 0, selectionOriginY: 0 }
  const selectionLayer = state.items.find((item) => item.id === input.selectionLayerId)
  if (!selectionLayer) {
    splitFail('LAYER_OPERATION_INVALID', `selection layer is not in the document: ${input.selectionLayerId}`)
  }
  const width = selectionLayer.bbox[2] - selectionLayer.bbox[0]
  const height = selectionLayer.bbox[3] - selectionLayer.bbox[1]
  if (mask.width !== width || mask.height !== height) {
    splitFail(
      'ASSET_INVALID',
      `selection mask ${mask.width}x${mask.height} does not match selection layer size ${width}x${height}`
    )
  }
  return { selectionOriginX: selectionLayer.bbox[0], selectionOriginY: selectionLayer.bbox[1] }
}

function localCoordsOf(
  maskX: number,
  maskY: number,
  selectionOrigin: { selectionOriginX: number; selectionOriginY: number },
  layer: LayerSplitLayer
): { x: number; y: number } {
  return {
    x: maskX + selectionOrigin.selectionOriginX - layer.originX,
    y: maskY + selectionOrigin.selectionOriginY - layer.originY
  }
}

async function ingestPng(
  deps: LayerSplitOperatorDeps,
  image: RgbaImage,
  sourceRef: string,
  modelRef: string
): Promise<string> {
  const bytes = await sharp(image.data, {
    raw: { width: image.width, height: image.height, channels: 4 }
  })
    .png()
    .toBuffer()
  const ingested = await deps.assets.ingestGenerated({
    bytes,
    mimeType: 'image/png',
    sourceRef,
    modelRef
  })
  return ingested.asset.id
}

interface MaskPoint {
  x: number
  y: number
}

function maskPointsOf(mask: RgbaImage): MaskPoint[] {
  const points: MaskPoint[] = []
  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) {
      if ((mask.data[(y * mask.width + x) * 4 + 3] ?? 0) === 0) continue
      points.push({ x, y })
    }
  }
  return points
}

interface IntersectionScan {
  output: Uint8Array
  selected: number
  insideBox: number
  pixelCount: number
  bbox: [number, number, number, number]
}

function scanIntersection(
  mask: RgbaImage,
  pixels: RgbaImage,
  selectionOrigin: { selectionOriginX: number; selectionOriginY: number },
  layer: LayerSplitLayer
): IntersectionScan {
  const output = new Uint8Array(layer.width * layer.height * 4)
  const points = maskPointsOf(mask)
  let insideBox = 0
  let pixelCount = 0
  let minX = layer.width
  let minY = layer.height
  let maxX = -1
  let maxY = -1
  for (const point of points) {
    const { x, y } = localCoordsOf(point.x, point.y, selectionOrigin, layer)
    if (x < 0 || y < 0 || x >= layer.width || y >= layer.height) continue
    insideBox += 1
    if ((pixels.data[(y * layer.width + x) * 4 + 3] ?? 0) === 0) continue
    const offset = (y * layer.width + x) * 4
    output.fill(255, offset, offset + 4)
    pixelCount += 1
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }
  return { output, selected: points.length, insideBox, pixelCount, bbox: [minX, minY, maxX + 1, maxY + 1] }
}

/** 把用户选区 mask 映射到目标图层本地坐标并与图层实际像素求交，登记新 mask 资产。 */
export async function intersectLayerMask(
  deps: LayerSplitOperatorDeps,
  input: LayerIntersectMaskInput,
  context: LayerSplitOperatorContext
): Promise<LayerMaskIntersection> {
  const state = layerStateOf(deps.documents, input.documentId)
  const item = targetLayerOf(state, input.layerId)
  const geometry = layerGeometry(item)
  const layer: LayerSplitLayer = { state, item, ...geometry }
  const mask = await decodePng(deps.assets, input.maskAssetId, 'selection mask')
  const selectionOrigin = resolveMaskGeometry(state, layer, input, mask)
  const pixels = await openLayerPixels(deps, layer)
  const scan = scanIntersection(mask, pixels, selectionOrigin, layer)
  if (scan.selected === 0) splitFail('NO_REGION', 'selection mask has no selected pixels')
  if (scan.insideBox === 0)
    splitFail('MASK_OUTSIDE', 'selection mask does not overlap the target layer bounds')
  if (scan.pixelCount === 0)
    splitFail('NO_REGION', 'selection has no overlap with opaque target layer pixels')
  const maskAssetId = await ingestPng(
    deps,
    { width: layer.width, height: layer.height, data: Buffer.from(scan.output) },
    `${MASK_PREFIX}:${context.runId}`,
    `${MASK_PREFIX}@${layer.width}x${layer.height}`
  )
  return {
    schemaVersion: 'live2d-mask-intersection/1',
    documentId: input.documentId,
    layerId: item.id,
    maskAssetId,
    width: layer.width,
    height: layer.height,
    origin: [layer.originX, layer.originY],
    bbox: scan.bbox,
    pixelCount: scan.pixelCount,
    coverage: Number((scan.pixelCount / (layer.width * layer.height)).toFixed(6)),
    outsideRatio: Number(((scan.selected - scan.pixelCount) / scan.selected).toFixed(6))
  }
}

/** 按策略解析默认参数并拒绝策略不支持的参数组合。 */
export function resolveSplitParams(input: LayerSplitByColorInput): SplitParams {
  const defaults = LAYER_SPLIT_DEFAULTS[input.strategy]
  if (input.strategy === 'luma' && input.initCluster !== undefined) {
    splitFail('LAYER_OPERATION_INVALID', 'luma strategy does not accept initCluster')
  }
  const threshold = input.threshold ?? defaults.threshold
  if (input.strategy === 'ciede2000' && threshold > LAYER_SPLIT_LIMITS.ciedeThresholdMax) {
    splitFail(
      'LAYER_OPERATION_INVALID',
      `ciede2000 threshold must be <= ${LAYER_SPLIT_LIMITS.ciedeThresholdMax}`
    )
  }
  if (input.strategy === 'luma' && threshold > LAYER_SPLIT_LIMITS.lumaThresholdMax) {
    splitFail('LAYER_OPERATION_INVALID', `luma threshold must be <= ${LAYER_SPLIT_LIMITS.lumaThresholdMax}`)
  }
  return {
    threshold,
    initCluster:
      input.strategy === 'ciede2000' && 'initCluster' in defaults
        ? (input.initCluster ?? defaults.initCluster)
        : 0,
    minRegionArea: input.minRegionArea ?? defaults.minRegionArea,
    featherRadius: input.featherRadius ?? defaults.featherRadius
  }
}

interface OcclusionSplitParams {
  featherRadius: number
  minRegionArea: number
}

/** 按遮挡拆分的参数表只含视觉平滑参数，不依赖颜色阈值。 */
export function resolveOcclusionSplitParams(input: LayerSplitByOcclusionInput): OcclusionSplitParams {
  return {
    featherRadius: input.featherRadius ?? LAYER_OCCLUSION_SPLIT_DEFAULTS.featherRadius,
    minRegionArea: input.minRegionArea ?? LAYER_OCCLUSION_SPLIT_DEFAULTS.minRegionArea
  }
}

function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const linear = (channel: number): number => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  const red = linear(r)
  const green = linear(g)
  const blue = linear(b)
  const x = (red * 0.4124564 + green * 0.3575761 + blue * 0.1804375) / 0.95047
  const y = red * 0.2126729 + green * 0.7151522 + blue * 0.072175
  const z = (red * 0.0193339 + green * 0.119192 + blue * 0.9503041) / 1.08883
  const f = (value: number): number => (value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116)
  const fx = f(x)
  const fy = f(y)
  const fz = f(z)
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}

function lumaOf(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b
}

/* eslint-disable next-line no-loss-of-precision -- CIEDE2000 standard constants */
function ciede2000(one: readonly [number, number, number], two: readonly [number, number, number]): number {
  const [l1, a1, b1] = one
  const [l2, a2, b2] = two
  const averageL = (l1 + l2) / 2
  const c1 = Math.hypot(a1, b1)
  const c2 = Math.hypot(a2, b2)
  const averageC = (c1 + c2) / 2
  const g = 0.5 * (1 - Math.sqrt(averageC ** 7 / (averageC ** 7 + 25 ** 7)))
  const a1p = (1 + g) * a1
  const a2p = (1 + g) * a2
  const c1p = Math.hypot(a1p, b1)
  const c2p = Math.hypot(a2p, b2)
  const averageCp = (c1p + c2p) / 2
  const hueOf = (a: number, b: number): number => (Math.atan2(b, a) * 180) / Math.PI
  const h1p = (hueOf(a1p, b1) + 360) % 360
  const h2p = (hueOf(a2p, b2) + 360) % 360
  let deltaHue = 0
  if (c1p * c2p !== 0) {
    deltaHue = h2p - h1p
    if (deltaHue > 180) deltaHue -= 360
    else if (deltaHue < -180) deltaHue += 360
  }
  const deltaHp = 2 * Math.sqrt(c1p * c2p) * Math.sin((deltaHue / 2) * (Math.PI / 180))
  const averageHp =
    c1p * c2p === 0
      ? h1p + h2p
      : Math.abs(h1p - h2p) <= 180
        ? (h1p + h2p) / 2
        : h1p + h2p < 360
          ? (h1p + h2p + 360) / 2
          : (h1p + h2p - 360) / 2
  const rad = (degrees: number): number => (degrees * Math.PI) / 180
  const t =
    1 -
    0.17 * Math.cos(rad(averageHp - 30)) +
    0.24 * Math.cos(rad(2 * averageHp)) +
    0.32 * Math.cos(rad(3 * averageHp + 6)) -
    0.2 * Math.cos(rad(4 * averageHp - 63))
  const deltaTheta = 30 * Math.exp(-(((averageHp - 275) / 25) ** 2))
  const rc = 2 * Math.sqrt(averageCp ** 7 / (averageCp ** 7 + 25 ** 7))
  const sl = 1 + (0.015 * (averageL - 50) ** 2) / Math.sqrt(20 + (averageL - 50) ** 2)
  const sc = 1 + 0.045 * averageCp
  const sh = 1 + 0.015 * averageCp * t
  const rt = -Math.sin(rad(2 * deltaTheta)) * rc
  const lTerm = (l2 - l1) / sl
  const cTerm = (c2p - c1p) / sc
  const hTerm = deltaHp / sh
  return Math.sqrt(lTerm ** 2 + cTerm ** 2 + hTerm ** 2 + rt * cTerm * hTerm)
}
/* eslint-enable next-line no-loss-of-precision -- CIEDE2000 standard constants */

function selectedPixelsOf(layerPixels: RgbaImage, mask: RgbaImage | null): SelectedPixel[] {
  const pixels: SelectedPixel[] = []
  for (let y = 0; y < layerPixels.height; y += 1) {
    for (let x = 0; x < layerPixels.width; x += 1) {
      const index = y * layerPixels.width + x
      const offset = index * 4
      const alpha = layerPixels.data[offset + 3] ?? 0
      if (alpha === 0) continue
      if (mask !== null && (mask.data[offset + 3] ?? 0) === 0) continue
      const r = layerPixels.data[offset] ?? 0
      const g = layerPixels.data[offset + 1] ?? 0
      const b = layerPixels.data[offset + 2] ?? 0
      pixels.push({ index, r, g, b, a: alpha, lab: rgbToLab(r, g, b), luma: lumaOf(r, g, b) })
    }
  }
  return pixels
}

type Lab = readonly [number, number, number]

interface ColorCluster {
  center: Lab
  weight: number
}

function nearestLab(center: Lab, pixel: SelectedPixel): number {
  return ciede2000(center, pixel.lab)
}

function seedClusterCenters(samples: readonly SelectedPixel[], count: number): ColorCluster[] {
  const sorted = [...samples].sort((left, right) => left.luma - right.luma)
  const centers: ColorCluster[] = []
  for (let index = 0; index < count && sorted.length > 0; index += 1) {
    const offset = Math.min(sorted.length - 1, Math.floor(((index + 0.5) * sorted.length) / count))
    centers.push({ center: sorted[offset]!.lab, weight: 0 })
  }
  return centers
}

function nearestLabCenterIndex(sample: SelectedPixel, centers: readonly ColorCluster[]): number {
  let best = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let centerIndex = 0; centerIndex < centers.length; centerIndex += 1) {
    const center = centers[centerIndex]!.center
    const distance =
      (sample.lab[0] - center[0]) ** 2 + (sample.lab[1] - center[1]) ** 2 + (sample.lab[2] - center[2]) ** 2
    if (distance < bestDistance) {
      bestDistance = distance
      best = centerIndex
    }
  }
  return best
}

function runLabKmeans(samples: readonly SelectedPixel[], count: number): ColorCluster[] {
  let centers = seedClusterCenters(samples, count)
  const assignment = new Uint16Array(samples.length)
  for (let iteration = 0; iteration < KMEANS_ITERATIONS; iteration += 1) {
    const sums = centers.map(() => ({ l: 0, a: 0, b: 0, count: 0 }))
    let changed = false
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index]!
      const best = nearestLabCenterIndex(sample, centers)
      if (assignment[index] !== best) {
        assignment[index] = best
        changed = true
      }
      const sum = sums[best]!
      sum.l += sample.lab[0]
      sum.a += sample.lab[1]
      sum.b += sample.lab[2]
      sum.count += 1
    }
    centers = sums.map((sum, index) => ({
      center:
        sum.count > 0
          ? ([sum.l / sum.count, sum.a / sum.count, sum.b / sum.count] as Lab)
          : centers[index]!.center,
      weight: sum.count
    }))
    if (!changed) break
  }
  return centers.filter((center) => center.weight > 0)
}

function mergeClustersByCiede(centers: readonly ColorCluster[], threshold: number): ColorCluster[] {
  const active = centers.map((center) => ({ ...center }))
  for (;;) {
    let merged = false
    for (let left = 0; left < active.length && !merged; left += 1) {
      for (let right = left + 1; right < active.length; right += 1) {
        if (ciede2000(active[left]!.center, active[right]!.center) > threshold) continue
        const first = active[left]!
        const second = active[right]!
        const weight = first.weight + second.weight
        first.center = first.center.map(
          (value, index) => (value * first.weight + second.center[index]! * second.weight) / weight
        ) as unknown as Lab
        first.weight = weight
        active.splice(right, 1)
        merged = true
        break
      }
    }
    if (!merged) return active
  }
}

function twoGroupCentersByCiede(centers: readonly ColorCluster[]): { a: Lab; b: Lab } {
  if (centers.length === 2) return { a: centers[0]!.center, b: centers[1]!.center }
  let bestLeft = 0
  let bestRight = 1
  let bestDistance = -1
  for (let left = 0; left < centers.length; left += 1) {
    for (let right = left + 1; right < centers.length; right += 1) {
      const distance = ciede2000(centers[left]!.center, centers[right]!.center)
      if (distance > bestDistance) {
        bestDistance = distance
        bestLeft = left
        bestRight = right
      }
    }
  }
  const groupOf = centers.map((cluster) => {
    const left = ciede2000(cluster.center, centers[bestLeft]!.center)
    const right = ciede2000(cluster.center, centers[bestRight]!.center)
    return left <= right ? 0 : 1
  })
  const means = [0, 1].map((group) => {
    let weight = 0
    let sumL = 0
    let sumA = 0
    let sumB = 0
    centers.forEach((cluster, index) => {
      if (groupOf[index] !== group) return
      weight += cluster.weight
      sumL += cluster.center[0] * cluster.weight
      sumA += cluster.center[1] * cluster.weight
      sumB += cluster.center[2] * cluster.weight
    })
    const center: Lab = weight > 0 ? [sumL / weight, sumA / weight, sumB / weight] : [0, 0, 0]
    return { center, weight }
  })
  return { a: means[0]!.center, b: means[1]!.center }
}

function assignByCiede(pixels: readonly SelectedPixel[], params: SplitParams): Uint8Array {
  const samples = samplePixels(pixels)
  const clusters = runLabKmeans(samples, params.initCluster)
  const merged = mergeClustersByCiede(clusters, params.threshold)
  if (merged.length < 2)
    splitFail('LAYER_SPLIT_UNSUPPORTED', 'ciede2000 clusters could not be split into two parts')
  const groups = twoGroupCentersByCiede(merged)
  const labels = new Uint8Array(pixels.length)
  for (let index = 0; index < pixels.length; index += 1) {
    const distanceA = nearestLab(groups.a, pixels[index]!)
    const distanceB = nearestLab(groups.b, pixels[index]!)
    labels[index] = distanceA <= distanceB ? 0 : 1
  }
  return labels
}

function samplePixels(pixels: readonly SelectedPixel[]): SelectedPixel[] {
  if (pixels.length <= MAX_CLUSTER_SAMPLES) return [...pixels]
  const stride = Math.ceil(pixels.length / MAX_CLUSTER_SAMPLES)
  const samples: SelectedPixel[] = []
  for (let index = 0; index < pixels.length; index += stride) samples.push(pixels[index]!)
  return samples
}

function lumaIteration(
  pixels: readonly SelectedPixel[],
  labels: Uint8Array,
  low: number,
  high: number
): [number, number] {
  const sums = [
    { sum: 0, count: 0 },
    { sum: 0, count: 0 }
  ]
  for (let index = 0; index < pixels.length; index += 1) {
    const luma = pixels[index]!.luma
    const side = Math.abs(luma - low) <= Math.abs(luma - high) ? 0 : 1
    labels[index] = side
    sums[side]!.sum += luma
    sums[side]!.count += 1
  }
  return [
    sums[0]!.count > 0 ? sums[0]!.sum / sums[0]!.count : low,
    sums[1]!.count > 0 ? sums[1]!.sum / sums[1]!.count : high
  ]
}

function assignByLuma(pixels: readonly SelectedPixel[], params: SplitParams): Uint8Array {
  const sorted = [...pixels].sort((left, right) => left.luma - right.luma)
  let low = sorted[Math.floor(sorted.length * 0.25)]!.luma
  let high = sorted[Math.floor(sorted.length * 0.75)]!.luma
  const labels = new Uint8Array(pixels.length)
  for (let iteration = 0; iteration < KMEANS_ITERATIONS; iteration += 1) {
    const [nextLow, nextHigh] = lumaIteration(pixels, labels, low, high)
    if (Math.abs(nextLow - low) < LAB_EPSILON && Math.abs(nextHigh - high) < LAB_EPSILON) break
    low = nextLow
    high = nextHigh
  }
  if (Math.abs(high - low) <= params.threshold) {
    splitFail('LAYER_SPLIT_UNSUPPORTED', 'luma split contrast is below the threshold')
  }
  return labels
}

function labelGrid(
  width: number,
  height: number,
  pixels: readonly SelectedPixel[],
  labels: Uint8Array
): Uint8Array {
  const grid = new Uint8Array(width * height).fill(255)
  for (let index = 0; index < pixels.length; index += 1) grid[pixels[index]!.index] = labels[index]!
  return grid
}

function neighborsOf(index: number, width: number, height: number): number[] {
  const x = index % width
  const y = Math.floor(index / width)
  const result: number[] = []
  if (x > 0) result.push(index - 1)
  if (x + 1 < width) result.push(index + 1)
  if (y > 0) result.push(index - width)
  if (y + 1 < height) result.push(index + width)
  return result
}

function collectComponent(
  grid: Uint8Array,
  start: number,
  width: number,
  height: number,
  visited: Uint8Array
): { members: number[]; touchesOther: boolean } {
  const label = grid[start]!
  const members: number[] = []
  const queue = [start]
  visited[start] = 1
  let touchesOther = false
  while (queue.length > 0) {
    const current = queue.pop()!
    members.push(current)
    for (const neighbor of neighborsOf(current, width, height)) {
      const other = grid[neighbor]
      if (other === 1 - label) touchesOther = true
      if (other === label && visited[neighbor] === 0) {
        visited[neighbor] = 1
        queue.push(neighbor)
      }
    }
  }
  return { members, touchesOther }
}

function smallComponentFixes(
  grid: Uint8Array,
  width: number,
  height: number,
  minRegionArea: number
): Array<{ index: number; label: number }> {
  const visited = new Uint8Array(grid.length)
  const fixes: Array<{ index: number; label: number }> = []
  for (let start = 0; start < grid.length; start += 1) {
    const label = grid[start]!
    if (label > 1 || visited[start] === 1) continue
    const component = collectComponent(grid, start, width, height, visited)
    if (component.members.length >= minRegionArea || !component.touchesOther) continue
    for (const index of component.members) fixes.push({ index, label: 1 - label })
  }
  return fixes
}

function applyMinRegionArea(grid: Uint8Array, width: number, height: number, minRegionArea: number): void {
  if (minRegionArea <= 1) return
  for (const fix of smallComponentFixes(grid, width, height, minRegionArea)) grid[fix.index] = fix.label
}

function prefixTablesOf(
  grid: Uint8Array,
  layer: RgbaImage,
  width: number,
  height: number
): { sums: Float64Array; counts: Float64Array; stride: number } {
  const stride = width + 1
  const sums = new Float64Array(stride * (height + 1))
  const counts = new Float64Array(stride * (height + 1))
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const opaque = (layer.data[index * 4 + 3] ?? 0) === 0 ? 0 : 1
      const weight = opaque === 1 && grid[index] !== 1 ? 1 : 0
      const position = (y + 1) * stride + (x + 1)
      sums[position] = weight + sums[position - stride]! + sums[position - 1]! - sums[position - stride - 1]!
      counts[position] =
        opaque + counts[position - stride]! + counts[position - 1]! - counts[position - stride - 1]!
    }
  }
  return { sums, counts, stride }
}

function rectSum(
  table: Float64Array,
  stride: number,
  left: number,
  top: number,
  right: number,
  bottom: number
): number {
  return (
    table[bottom * stride + right]! -
    table[top * stride + right]! -
    table[bottom * stride + left]! +
    table[top * stride + left]!
  )
}

function boxBlurWeights(
  grid: Uint8Array,
  layer: RgbaImage,
  width: number,
  height: number,
  radius: number
): Float32Array {
  const weights = new Float32Array(width * height)
  if (radius <= 0) {
    for (let index = 0; index < weights.length; index += 1) weights[index] = grid[index] === 1 ? 0 : 1
    return weights
  }
  const { sums, counts, stride } = prefixTablesOf(grid, layer, width, height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - radius)
      const top = Math.max(0, y - radius)
      const right = Math.min(width, x + radius + 1)
      const bottom = Math.min(height, y + radius + 1)
      const count = rectSum(counts, stride, left, top, right, bottom)
      const sum = rectSum(sums, stride, left, top, right, bottom)
      weights[y * width + x] = count > 0 ? sum / count : 1
    }
  }
  return weights
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/**
 * 上片（前片）按权重取 alpha，下片按 source-over 反解 alpha，使前片盖回下片后
 * 合成 alpha 等于原像素；两片各自按权重取整会在羽化边缘留下透明缝。
 */
function splitAlphaPair(alpha: number, frontWeight: number): { front: number; back: number } {
  const front = Math.min(alpha, Math.max(0, Math.round(alpha * clampUnit(frontWeight))))
  if (front >= alpha) return { front: alpha, back: 0 }
  if (front <= 0) return { front: 0, back: alpha }
  const back = Math.min(255, Math.ceil((alpha - front) / (1 - front / 255) - 1e-9))
  return { front, back }
}

function paintFragment(
  layerPixels: RgbaImage,
  weights: Float32Array,
  which: 'a' | 'b'
): { data: Uint8Array; pixelCount: number; bbox: [number, number, number, number] } {
  const { width, height } = layerPixels
  const data = new Uint8Array(width * height * 4)
  let pixelCount = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const offset = index * 4
      const alpha = layerPixels.data[offset + 3] ?? 0
      if (alpha === 0) continue
      const pair = splitAlphaPair(alpha, weights[index]!)
      const nextAlpha = which === 'a' ? pair.front : pair.back
      if (nextAlpha <= 0) continue
      data.set(layerPixels.data.subarray(offset, offset + 3), offset)
      data[offset + 3] = nextAlpha
      pixelCount += 1
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  if (pixelCount === 0) splitFail('LAYER_SPLIT_UNSUPPORTED', `fragment ${which} is empty`)
  return { data, pixelCount, bbox: [minX, minY, maxX + 1, maxY + 1] }
}

function maskImageOf(
  width: number,
  height: number,
  fragment: Uint8Array
): { width: number; height: number; data: Buffer } {
  const data = Buffer.alloc(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    const offset = index * 4
    const alpha = fragment[offset + 3] ?? 0
    if (alpha === 0) continue
    data[offset] = 255
    data[offset + 1] = 255
    data[offset + 2] = 255
    data[offset + 3] = alpha
  }
  return { width, height, data }
}

async function ingestFragment(
  deps: LayerSplitOperatorDeps,
  context: LayerSplitOperatorContext,
  layer: LayerSplitLayer,
  slot: 'a' | 'b',
  fragment: { data: Uint8Array; pixelCount: number; bbox: [number, number, number, number] },
  modelRefTag?: string
): Promise<LayerSplitFragment> {
  const width = layer.width
  const height = layer.height
  const pixelsData = Buffer.from(fragment.data)
  const pixelImage = { width, height, data: pixelsData }
  const pixelAssetId = await ingestPng(
    deps,
    pixelImage,
    `${ASSET_PREFIX}:${context.runId}`,
    modelRefTag ?? `live2d-layer-split@${width}x${height}`
  )
  const previewAssetId = await ingestPng(
    deps,
    pixelImage,
    `${ASSET_PREFIX}:${context.runId}`,
    modelRefTag ?? `live2d-layer-split-preview@${width}x${height}`
  )
  const maskAssetId = await ingestPng(
    deps,
    maskImageOf(width, height, fragment.data),
    `${MASK_PREFIX}:${context.runId}`,
    modelRefTag ?? `${MASK_PREFIX}@${width}x${height}`
  )
  const local = fragment.bbox
  return {
    slot,
    pixelAssetId,
    previewAssetId,
    maskAssetId,
    bbox: [layer.originX, layer.originY, layer.originX + width, layer.originY + height],
    contentBbox: [
      layer.originX + local[0],
      layer.originY + local[1],
      layer.originX + local[2],
      layer.originY + local[3]
    ],
    pixelCount: fragment.pixelCount
  }
}

async function readSplitMask(
  deps: LayerSplitOperatorDeps,
  input: LayerSplitByColorInput,
  layer: LayerSplitLayer
): Promise<RgbaImage | null> {
  if (input.maskAssetId === null) return null
  const mask = await decodePng(deps.assets, input.maskAssetId, 'split mask')
  if (mask.width !== layer.width || mask.height !== layer.height) {
    splitFail(
      'ASSET_INVALID',
      `split mask ${mask.width}x${mask.height} does not match target layer size ${layer.width}x${layer.height}`
    )
  }
  return mask
}

function labelsOfSelected(
  input: LayerSplitByColorInput,
  pixels: readonly SelectedPixel[],
  params: SplitParams
): Uint8Array {
  try {
    return input.strategy === 'ciede2000' ? assignByCiede(pixels, params) : assignByLuma(pixels, params)
  } catch (error) {
    if (error instanceof AgentRuntimeError) throw error
    splitFail('LAYER_SPLIT_UNSUPPORTED', 'color split failed')
  }
}

/** 按感知色差或亮度把选区内的目标图层拆成两个同画布片段，并登记像素/预览/蒙版资产。 */
export async function splitLayerByColor(
  deps: LayerSplitOperatorDeps,
  input: LayerSplitByColorInput,
  context: LayerSplitOperatorContext
): Promise<LayerSplitByColorResult> {
  const params = resolveSplitParams(input)
  const state = layerStateOf(deps.documents, input.documentId)
  const item = targetLayerOf(state, input.layerId)
  const geometry = layerGeometry(item)
  const layer: LayerSplitLayer = { state, item, ...geometry }
  const layerPixels = await openLayerPixels(deps, layer)
  const mask = await readSplitMask(deps, input, layer)
  const pixels = selectedPixelsOf(layerPixels, mask)
  if (pixels.length === 0) splitFail('NO_REGION', 'split region has no opaque target layer pixels')
  const labels = labelsOfSelected(input, pixels, params)
  const grid = labelGrid(layer.width, layer.height, pixels, labels)
  applyMinRegionArea(grid, layer.width, layer.height, params.minRegionArea)
  if (!grid.includes(0) || !grid.includes(1)) {
    splitFail('LAYER_SPLIT_UNSUPPORTED', 'split produced an empty fragment')
  }
  const weights = boxBlurWeights(grid, layerPixels, layer.width, layer.height, params.featherRadius)
  const fragmentA = paintFragment(layerPixels, weights, 'a')
  const fragmentB = paintFragment(layerPixels, weights, 'b')
  const first = await ingestFragment(deps, context, layer, 'a', fragmentA)
  const second = await ingestFragment(deps, context, layer, 'b', fragmentB)
  return {
    schemaVersion: 'live2d-layer-split/1',
    documentId: input.documentId,
    layerId: item.id,
    width: layer.width,
    height: layer.height,
    fragments: [first, second]
  }
}

/**
 * 参照层轮廓在目标层 bbox 内的占位：每个目标层本地像素查画布坐标对应的参照层 alpha，
 * bbox 之外视为透明。整块 bbox 内没有任何不透明参照像素时无法定位边界。
 */
function silhouetteGridOf(
  layer: LayerSplitLayer,
  reference: LayerSplitLayer,
  referencePixels: RgbaImage
): Uint8Array {
  const inside = new Uint8Array(layer.width * layer.height)
  let overlap = 0
  for (let y = 0; y < layer.height; y += 1) {
    for (let x = 0; x < layer.width; x += 1) {
      const rx = layer.originX + x - reference.originX
      const ry = layer.originY + y - reference.originY
      if (rx < 0 || ry < 0 || rx >= reference.width || ry >= reference.height) continue
      const alpha = referencePixels.data[(ry * reference.width + rx) * 4 + 3] ?? 0
      if (alpha === 0) continue
      inside[y * layer.width + x] = 1
      overlap += 1
    }
  }
  if (overlap === 0) {
    splitFail('NO_REFERENCE_CONTOUR', 'reference layer has no opaque pixel inside the target layer bounds')
  }
  return inside
}

/** 标签 0 表示前片、1 表示后片；与 boxBlurWeights 的权重语义保持一致。 */
function occlusionRegionGrid(inside: Uint8Array, frontRegion: LayerOcclusionFrontRegion): Uint8Array {
  const grid = new Uint8Array(inside.length)
  for (let index = 0; index < inside.length; index += 1) {
    const inSilhouette = inside[index] === 1
    const front = frontRegion === 'overlap' ? inSilhouette : !inSilhouette
    grid[index] = front ? 0 : 1
  }
  return grid
}

/** 前片标签（0）的前缀和表；标签约定与 boxBlurWeights 一致，1 表示后片。 */
function frontPrefixTable(
  grid: Uint8Array,
  width: number,
  height: number
): { sums: Float64Array; stride: number } {
  const stride = width + 1
  const sums = new Float64Array(stride * (height + 1))
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const front = 1 - grid[y * width + x]!
      const position = (y + 1) * stride + (x + 1)
      sums[position] = front + sums[position - stride]! + sums[position - 1]! - sums[position - stride - 1]!
    }
  }
  return { sums, stride }
}

/** 整块 bbox 覆盖的二值网格做盒式均值，透明区域同样参与，供生成补全使用同一权重。 */
function regionBlurWeights(grid: Uint8Array, width: number, height: number, radius: number): Float32Array {
  const weights = new Float32Array(width * height)
  if (radius <= 0) {
    for (let index = 0; index < weights.length; index += 1) weights[index] = 1 - grid[index]!
    return weights
  }
  const { sums, stride } = frontPrefixTable(grid, width, height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - radius)
      const top = Math.max(0, y - radius)
      const right = Math.min(width, x + radius + 1)
      const bottom = Math.min(height, y + radius + 1)
      const sum = rectSum(sums, stride, left, top, right, bottom)
      const count = (right - left) * (bottom - top)
      weights[y * width + x] = count > 0 ? sum / count : 1
    }
  }
  return weights
}

async function readGeneratedFill(
  deps: LayerSplitOperatorDeps,
  assetId: string | undefined,
  width: number,
  height: number
): Promise<RgbaImage | null> {
  if (assetId === undefined) return null
  const image = await decodePng(deps.assets, assetId, 'generated fill')
  if (image.width !== width || image.height !== height) {
    splitFail(
      'ASSET_INVALID',
      `generated fill asset ${assetId} is ${image.width}x${image.height}, expected ${width}x${height}`
    )
  }
  return image
}

function occlusionFragmentPixel(
  target: RgbaImage,
  generated: RgbaImage | null,
  weights: Float32Array,
  index: number,
  back: boolean
): { source: Uint8Array; offset: number; alpha: number } | null {
  const offset = index * 4
  const targetAlpha = target.data[offset + 3] ?? 0
  if (targetAlpha > 0) {
    const pair = splitAlphaPair(targetAlpha, weights[index]!)
    const alpha = back ? pair.back : pair.front
    return alpha > 0 ? { source: target.data, offset, alpha } : null
  }
  if (!back || generated === null) return null
  const generatedAlpha = generated.data[offset + 3] ?? 0
  const alpha = Math.round(generatedAlpha * (1 - clampUnit(weights[index]!)))
  return alpha > 0 ? { source: generated.data, offset, alpha } : null
}

/**
 * 前片只取目标层原像素；后片取目标层原像素，原像素透明处由生成补全资产按同一权重填补，
 * 原像素上两片 alpha 按 source-over 互补，合成不会出现透明缝或变淡的接缝。
 */
function paintOcclusionFragment(
  target: RgbaImage,
  generated: RgbaImage | null,
  weights: Float32Array,
  which: 'front' | 'back'
): { data: Uint8Array; pixelCount: number; bbox: [number, number, number, number] } {
  const { width, height } = target
  const back = which === 'back'
  const data = new Uint8Array(width * height * 4)
  let pixelCount = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixel = occlusionFragmentPixel(target, generated, weights, y * width + x, back)
      if (pixel === null) continue
      data.set(pixel.source.subarray(pixel.offset, pixel.offset + 3), pixel.offset)
      data[pixel.offset + 3] = pixel.alpha
      pixelCount += 1
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  return { data, pixelCount, bbox: [minX, minY, maxX + 1, maxY + 1] }
}

/**
 * 沿参照层 alpha 轮廓把目标层拆成前后两片：轮廓占位在目标层 bbox 内确定，
 * frontRegion 决定哪一侧归前片；后片缺失的原像素可由 generatedAssetId 补全。
 */
export async function splitLayerByOcclusion(
  deps: LayerSplitOperatorDeps,
  input: LayerSplitByOcclusionInput,
  context: LayerSplitOperatorContext
): Promise<LayerSplitByOcclusionResult> {
  const params = resolveOcclusionSplitParams(input)
  const state = layerStateOf(deps.documents, input.documentId)
  const item = targetLayerOf(state, input.layerId)
  const geometry = layerGeometry(item)
  const layer: LayerSplitLayer = { state, item, ...geometry }
  if (input.referenceLayerId === item.id) {
    splitFail('BOUNDARY_INVALID', 'reference layer must differ from the target layer')
  }
  const referenceItem = state.items.find((candidate) => candidate.id === input.referenceLayerId)
  if (!referenceItem) {
    splitFail('LAYER_OPERATION_INVALID', `reference layer is not in the document: ${input.referenceLayerId}`)
  }
  const reference: LayerSplitLayer = { state, item: referenceItem, ...layerGeometry(referenceItem) }
  const layerPixels = await openLayerPixels(deps, layer)
  const referencePixels = await openLayerPixels(deps, reference)
  const generated = await readGeneratedFill(deps, input.generatedAssetId, layer.width, layer.height)
  const inside = silhouetteGridOf(layer, reference, referencePixels)
  const grid = occlusionRegionGrid(inside, input.frontRegion)
  applyMinRegionArea(grid, layer.width, layer.height, params.minRegionArea)
  const weights = regionBlurWeights(grid, layer.width, layer.height, params.featherRadius)
  const front = paintOcclusionFragment(layerPixels, null, weights, 'front')
  if (front.pixelCount === 0) {
    splitFail('BOUNDARY_INVALID', 'front fragment has no opaque target pixels')
  }
  const back = paintOcclusionFragment(layerPixels, generated, weights, 'back')
  if (back.pixelCount === 0) {
    splitFail(
      'MISSING_PIXELS_UNSUPPORTED',
      'back fragment has no opaque pixels; provide generatedAssetId to fill the hidden side'
    )
  }
  const first = await ingestFragment(deps, context, layer, 'a', front)
  const second = await ingestFragment(deps, context, layer, 'b', back)
  return {
    schemaVersion: 'live2d-layer-split/1',
    documentId: input.documentId,
    layerId: item.id,
    width: layer.width,
    height: layer.height,
    fragments: [first, second]
  }
}

/**
 * 按用户冻结切分线把目标层拆成前片（slot a）与后片（slot b）：
 * 切分线与 frontPoint 决定像素归属；两侧按 source-over 互补拆分，不做小连通域修正。
 */
export async function splitLayerByPath(
  deps: LayerSplitOperatorDeps,
  input: LayerSplitByPathInput & { cutPath: Live2DLayerCutPath },
  context: LayerSplitOperatorContext
): Promise<LayerSplitResult> {
  const state = layerStateOf(deps.documents, input.documentId)
  const item = targetLayerOf(state, input.layerId)
  if (input.cutPath.targetLayerId !== item.id) {
    splitFail('CUT_PATH_TARGET_MISMATCH', `cut path targets ${input.cutPath.targetLayerId}, not ${item.id}`)
  }
  const geometry = layerGeometry(item)
  const layer: LayerSplitLayer = { state, item, ...geometry }
  const layerPixels = await openLayerPixels(deps, layer)
  const maskResult = cutPathFrontMask({
    path: input.cutPath,
    bbox: [item.bbox[0], item.bbox[1], item.bbox[2], item.bbox[3]]
  })
  if (!maskResult.ok) splitFail('CUT_PATH_INVALID', maskResult.detail)
  if (maskResult.width !== layer.width || maskResult.height !== layer.height) {
    splitFail('CUT_PATH_INVALID', 'cut path mask does not match the target layer size')
  }
  const grid = new Uint8Array(layer.width * layer.height)
  let frontOpaque = 0
  let backOpaque = 0
  for (let index = 0; index < grid.length; index += 1) {
    const alpha = layerPixels.data[index * 4 + 3] ?? 0
    if (alpha === 0) continue
    const front = maskResult.frontMask[index] === 1
    grid[index] = front ? 0 : 1
    if (front) frontOpaque += 1
    else backOpaque += 1
  }
  if (frontOpaque === 0) splitFail('NO_REGION', 'front side has no opaque target layer pixels')
  if (backOpaque === 0) splitFail('NO_REGION', 'back side has no opaque target layer pixels')
  const weights = boxBlurWeights(
    grid,
    layerPixels,
    layer.width,
    layer.height,
    LAYER_PATH_SPLIT_DEFAULTS.featherRadius
  )
  const front = paintFragment(layerPixels, weights, 'a')
  const back = paintFragment(layerPixels, weights, 'b')
  const first = await ingestFragment(
    deps,
    context,
    layer,
    'a',
    front,
    cutPathFragmentModelRef({
      width: layer.width,
      height: layer.height,
      slot: 'a',
      cutPathHash: maskResult.cutPathHash
    })
  )
  const second = await ingestFragment(
    deps,
    context,
    layer,
    'b',
    back,
    cutPathFragmentModelRef({
      width: layer.width,
      height: layer.height,
      slot: 'b',
      cutPathHash: maskResult.cutPathHash
    })
  )
  return {
    schemaVersion: 'live2d-layer-split/1',
    documentId: input.documentId,
    layerId: item.id,
    width: layer.width,
    height: layer.height,
    fragments: [first, second]
  }
}
