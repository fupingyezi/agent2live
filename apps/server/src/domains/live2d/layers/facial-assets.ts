import sharp from 'sharp'
import {
  hashCanonical,
  type BoardExpressionReferenceMeta,
  type BoardExpressionTransform,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'

const ALPHA_MIN = 16

const ALPHA_OPAQUE = 200

const ALIGN_WORK_EDGE = 64

const MAX_ALIGN_ANCHORS = 1200

const MAX_REFINE_ANCHORS = 1500

const MAX_ALIGNMENT_RESIDUAL = 10

const MAX_NON_TARGET_CHANGE_RATIO = 0.04

const MIN_ANCHORS = 40

const MAX_ALIGNMENT_PIXELS = 4_194_304

const MIN_BACKGROUND_ALPHA = 16

const EXTRACTION_DIFF_FLOOR = 12

const EXTRACTION_DIFF_OPAQUE = 80

const MAX_SKIN_RATIO = 0.2

const MAX_BBOX_COVERAGE = 0.85

const MAX_RECONSTRUCT_MEAN_ERROR = 18

const MAX_REUSABLE_OPAQUE_RATIO = 0.35

const MAX_REUSABLE_NONZERO_RATIO = 0.5

export interface RawImage {
  width: number
  height: number
  data: Buffer
}

export interface FacialPartAssetSpec {
  bytes: Buffer
  bbox: [number, number, number, number]
  name: string
  width: number
  height: number
}

export interface FacialExtractionInput {
  referenceBytes: Buffer
  referenceMeta: BoardExpressionReferenceMeta | null
  currentComposite: RawImage
  hiddenBase: RawImage
  actionKey: string
  actionScope: string
  targetBbox: [number, number, number, number]
  maskBytes: Buffer | null
  baseFingerprint: string
}

export interface FacialExtractionResult {
  quality: 'extractable' | 'reference_only'
  parts: FacialPartAssetSpec[]
  transform: BoardExpressionTransform | null
  reason: string | null
  cacheKey: string
  residual: number | null
}

export interface FacialAssetFailover {
  quality: 'reference_only'
  reason: string
}

interface AnchorPoint {
  x: number
  y: number
  r: number
  g: number
  b: number
  a: number
}

interface TransformParams {
  deltaScale: number
  rotationDeg: number
  offsetX: number
  offsetY: number
}

async function decodeRgba(bytes: Buffer): Promise<RawImage> {
  const decoded = await sharp(bytes, { failOn: 'error' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { data: decoded.data, width: decoded.info.width, height: decoded.info.height }
}

async function resizeRaw(bytes: Buffer, width: number, height: number): Promise<RawImage> {
  const decoded = await sharp(bytes, { failOn: 'error' })
    .resize(width, height, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { data: decoded.data, width: decoded.info.width, height: decoded.info.height }
}

async function encodePng(raw: RawImage): Promise<Buffer> {
  return sharp(raw.data, {
    raw: { width: raw.width, height: raw.height, channels: 4 }
  })
    .png()
    .toBuffer()
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

async function decodeLayerRaw(
  bytes: Buffer,
  state: Live2DLayerDocumentState,
  item: Live2DLayerDocumentState['items'][number]
): Promise<RawImage> {
  const width = item.bbox[2] - item.bbox[0]
  const height = item.bbox[3] - item.bbox[1]
  if (item.pixelAssetId !== undefined || state.previewSpace === 'layer') {
    return resizeRaw(bytes, width, height)
  }
  const full = await decodeRgba(bytes)
  const scaleX = full.width / state.width
  const scaleY = full.height / state.height
  const left = Math.min(full.width - 1, Math.max(0, Math.round(item.bbox[0] * scaleX)))
  const top = Math.min(full.height - 1, Math.max(0, Math.round(item.bbox[1] * scaleY)))
  const cropWidth = Math.min(full.width - left, Math.max(1, Math.round(width * scaleX)))
  const cropHeight = Math.min(full.height - top, Math.max(1, Math.round(height * scaleY)))
  return resizeRaw(
    await sharp(bytes, { failOn: 'error' })
      .ensureAlpha()
      .extract({ left, top, width: cropWidth, height: cropHeight })
      .png()
      .toBuffer(),
    width,
    height
  )
}

/** 在文档坐标下把可见基础层合成为 RGBA，用于对齐基准与隐藏原组后的干净底图。 */
export async function compositeDocumentRaw(input: {
  state: Live2DLayerDocumentState
  openContent: (assetId: string) => { bytes: Buffer }
  excludeLayerIds?: ReadonlySet<string>
}): Promise<RawImage> {
  const { state } = input
  const out = Buffer.alloc(state.width * state.height * 4)
  const stateLayerIds = new Set((state.layerStates ?? []).flatMap((layerState) => layerState.showLayerIds))
  for (const item of state.items) {
    if (!item.visible || item.opacity <= 0) continue
    if (item.source?.kind === 'layer_state' || stateLayerIds.has(item.id)) continue
    if (input.excludeLayerIds?.has(item.id) === true) continue
    const assetId = item.pixelAssetId ?? item.previewAssetId
    const bytes = input.openContent(assetId).bytes
    const layer = await decodeLayerRaw(bytes, state, item)
    const [bx0, by0] = item.bbox
    for (let ly = 0; ly < layer.height; ly += 1) {
      const cy = by0 + ly
      if (cy < 0 || cy >= state.height) continue
      for (let lx = 0; lx < layer.width; lx += 1) {
        const cx = bx0 + lx
        if (cx < 0 || cx >= state.width) continue
        const srcOffset = (ly * layer.width + lx) * 4
        const srcA = ((layer.data[srcOffset + 3] ?? 0) / 255) * item.opacity
        if (srcA <= 0) continue
        const dstOffset = (cy * state.width + cx) * 4
        const dstA = (out[dstOffset + 3] ?? 0) / 255
        const outA = srcA + dstA * (1 - srcA)
        if (outA <= 0) continue
        const srcR = (layer.data[srcOffset] ?? 0) * srcA
        const srcG = (layer.data[srcOffset + 1] ?? 0) * srcA
        const srcB = (layer.data[srcOffset + 2] ?? 0) * srcA
        const dstR = (out[dstOffset] ?? 0) * dstA * (1 - srcA)
        const dstG = (out[dstOffset + 1] ?? 0) * dstA * (1 - srcA)
        const dstB = (out[dstOffset + 2] ?? 0) * dstA * (1 - srcA)
        out[dstOffset] = clampChannel((srcR + dstR) / outA)
        out[dstOffset + 1] = clampChannel((srcG + dstG) / outA)
        out[dstOffset + 2] = clampChannel((srcB + dstB) / outA)
        out[dstOffset + 3] = clampChannel(outA * 255)
      }
    }
  }
  return { width: state.width, height: state.height, data: out }
}

function sampleBilinear(image: RawImage, x: number, y: number): [number, number, number, number] {
  if (x < 0 || y < 0 || x > image.width - 1 || y > image.height - 1) return [0, 0, 0, 0]
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(image.width - 1, x0 + 1)
  const y1 = Math.min(image.height - 1, y0 + 1)
  const fx = x - x0
  const fy = y - y0
  const offset00 = (y0 * image.width + x0) * 4
  const offset10 = (y0 * image.width + x1) * 4
  const offset01 = (y1 * image.width + x0) * 4
  const offset11 = (y1 * image.width + x1) * 4
  const channel = (index: number): number => {
    const top = (image.data[offset00 + index] ?? 0) * (1 - fx) + (image.data[offset10 + index] ?? 0) * fx
    const bottom = (image.data[offset01 + index] ?? 0) * (1 - fx) + (image.data[offset11 + index] ?? 0) * fx
    return top * (1 - fy) + bottom * fy
  }
  return [channel(0), channel(1), channel(2), channel(3)]
}

function collectAnchors(
  image: RawImage,
  targetBbox: readonly [number, number, number, number],
  limit: number,
  margin = 2
): AnchorPoint[] {
  const x0 = targetBbox[0] - margin
  const y0 = targetBbox[1] - margin
  const x1 = targetBbox[2] + margin
  const y1 = targetBbox[3] + margin
  const candidates: AnchorPoint[] = []
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue
      const offset = (y * image.width + x) * 4
      if ((image.data[offset + 3] ?? 0) < ALPHA_MIN) continue
      candidates.push({
        x,
        y,
        r: image.data[offset] ?? 0,
        g: image.data[offset + 1] ?? 0,
        b: image.data[offset + 2] ?? 0,
        a: image.data[offset + 3] ?? 0
      })
    }
  }
  if (candidates.length <= limit) return candidates
  const stride = Math.ceil(candidates.length / limit)
  return candidates.filter((_, index) => index % stride === 0)
}

function evaluateTransform(
  anchors: readonly AnchorPoint[],
  reference: RawImage,
  params: TransformParams,
  canvasWidth: number,
  canvasHeight: number
): { residual: number; changedRatio: number } {
  const centerX = canvasWidth / 2
  const centerY = canvasHeight / 2
  const refCenterX = reference.width / 2
  const refCenterY = reference.height / 2
  const radians = (params.rotationDeg * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  const invScale = 1 / params.deltaScale
  let total = 0
  let changed = 0
  for (const anchor of anchors) {
    const dx = anchor.x - centerX - params.offsetX
    const dy = anchor.y - centerY - params.offsetY
    const refX = refCenterX + invScale * (cos * dx + sin * dy)
    const refY = refCenterY + invScale * (-sin * dx + cos * dy)
    const [r, g, b, a] = sampleBilinear(reference, refX, refY)
    const diff =
      (Math.abs(anchor.r - r) + Math.abs(anchor.g - g) + Math.abs(anchor.b - b) + Math.abs(anchor.a - a)) / 4
    total += diff
    if (diff > 24) changed += 1
  }
  const count = Math.max(1, anchors.length)
  return { residual: total / count, changedRatio: changed / count }
}

function transformParamsKey(params: TransformParams): string {
  return `${params.deltaScale.toFixed(4)}:${params.rotationDeg.toFixed(2)}:${params.offsetX.toFixed(2)}:${params.offsetY.toFixed(2)}`
}

interface AlignmentOutcome {
  ok: true
  baseScale: number
  deltaScale: number
  rotationDeg: number
  offsetX: number
  offsetY: number
  residual: number
  nonTargetChangeRatio: number
  referenceCanvas: RawImage
}

interface AlignmentFailure {
  ok: false
  reason: string
}

async function alignReference(input: {
  referenceBytes: Buffer
  current: RawImage
  targetBbox: readonly [number, number, number, number]
}): Promise<AlignmentOutcome | AlignmentFailure> {
  const { current } = input
  const pixels = current.width * current.height
  if (pixels > MAX_ALIGNMENT_PIXELS) {
    return { ok: false, reason: '画布尺寸过大，无法自动对齐参考图' }
  }
  let referenceRaw: RawImage
  try {
    referenceRaw = await decodeRgba(input.referenceBytes)
  } catch {
    return { ok: false, reason: '参考图无法解码' }
  }
  const aspectDiff = Math.abs(referenceRaw.width / referenceRaw.height - current.width / current.height)
  if (aspectDiff > 0.03 * (current.width / current.height)) {
    return { ok: false, reason: '参考图与当前画布的宽高比不一致' }
  }
  const baseScale = current.width / referenceRaw.width
  const referenceCanvas = await resizeRaw(input.referenceBytes, current.width, current.height)
  const anchors = collectAnchors(current, input.targetBbox, MAX_REFINE_ANCHORS)
  if (anchors.length < MIN_ANCHORS) {
    return { ok: false, reason: '未编辑区域缺少稳定的对齐锚点' }
  }
  const workWidth = Math.max(
    8,
    Math.round((ALIGN_WORK_EDGE * current.width) / Math.max(current.width, current.height))
  )
  const workHeight = Math.max(
    8,
    Math.round((ALIGN_WORK_EDGE * current.height) / Math.max(current.width, current.height))
  )
  const workScale = workWidth / current.width
  const workCurrent = await sharp(current.data, {
    raw: { width: current.width, height: current.height, channels: 4 }
  })
    .resize(workWidth, workHeight, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const workReference = await sharp(referenceCanvas.data, {
    raw: { width: referenceCanvas.width, height: referenceCanvas.height, channels: 4 }
  })
    .resize(workWidth, workHeight, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const workCurrentImage: RawImage = {
    width: workCurrent.info.width,
    height: workCurrent.info.height,
    data: workCurrent.data
  }
  const workReferenceImage: RawImage = {
    width: workReference.info.width,
    height: workReference.info.height,
    data: workReference.data
  }
  const workTarget: [number, number, number, number] = [
    Math.floor(input.targetBbox[0] * workScale) - 1,
    Math.floor(input.targetBbox[1] * workScale) - 1,
    Math.ceil(input.targetBbox[2] * workScale) + 1,
    Math.ceil(input.targetBbox[3] * workScale) + 1
  ]
  const workAnchors = collectAnchors(workCurrentImage, workTarget, MAX_ALIGN_ANCHORS, 0)
  if (workAnchors.length < 10) return { ok: false, reason: '未编辑区域缺少稳定的对齐锚点' }
  const maxShiftCanvas = Math.max(2, Math.round(Math.min(current.width, current.height) * 0.08))
  const coarseStepCanvas = Math.max(1, Math.round(1 / workScale))
  const maxShiftWork = Math.ceil(maxShiftCanvas * workScale)
  let best: TransformParams = { deltaScale: 1, rotationDeg: 0, offsetX: 0, offsetY: 0 }
  let bestResidual = Number.POSITIVE_INFINITY
  for (let dy = -maxShiftWork; dy <= maxShiftWork; dy += 1) {
    for (let dx = -maxShiftWork; dx <= maxShiftWork; dx += 1) {
      const params: TransformParams = {
        deltaScale: 1,
        rotationDeg: 0,
        offsetX: dx,
        offsetY: dy
      }
      const score = evaluateTransform(workAnchors, workReferenceImage, params, workWidth, workHeight)
      if (score.residual < bestResidual) {
        bestResidual = score.residual
        best = params
      }
    }
  }
  best = {
    ...best,
    offsetX: best.offsetX / workScale,
    offsetY: best.offsetY / workScale
  }
  bestResidual = evaluateTransform(anchors, referenceCanvas, best, current.width, current.height).residual
  const refine = (candidate: TransformParams): boolean => {
    const score = evaluateTransform(anchors, referenceCanvas, candidate, current.width, current.height)
    if (score.residual < bestResidual) {
      best = candidate
      bestResidual = score.residual
      return true
    }
    return false
  }
  const translationRange = Math.max(4, coarseStepCanvas * 2)
  const translationStep = translationRange <= 8 ? 1 : Math.ceil(translationRange / 8)
  const baseTx = best.offsetX
  const baseTy = best.offsetY
  for (let dy = -translationRange; dy <= translationRange; dy += translationStep) {
    for (let dx = -translationRange; dx <= translationRange; dx += translationStep) {
      refine({ ...best, offsetX: baseTx + dx, offsetY: baseTy + dy })
    }
  }
  const scaleBase = best.deltaScale
  for (let step = -6; step <= 6; step += 1) {
    refine({ ...best, deltaScale: scaleBase * (1 + step * 0.01) })
  }
  const rotationBase = best.rotationDeg
  for (let step = -8; step <= 8; step += 1) {
    refine({ ...best, rotationDeg: rotationBase + step * 0.5 })
  }
  const finalTx = best.offsetX
  const finalTy = best.offsetY
  for (const dx of [-1, -0.5, 0, 0.5, 1]) {
    for (const dy of [-1, -0.5, 0, 0.5, 1]) {
      refine({ ...best, offsetX: finalTx + dx, offsetY: finalTy + dy })
    }
  }
  const finalScore = evaluateTransform(anchors, referenceCanvas, best, current.width, current.height)
  if (finalScore.residual > MAX_ALIGNMENT_RESIDUAL) {
    return { ok: false, reason: '参考图与当前画面差异过大，无法可靠对齐' }
  }
  if (finalScore.changedRatio > MAX_NON_TARGET_CHANGE_RATIO) {
    return { ok: false, reason: '参考图在动作区域外存在明显变化，无法可靠对齐' }
  }
  if (
    best.deltaScale < 0.84 ||
    best.deltaScale > 1.16 ||
    Math.abs(best.rotationDeg) > 6 ||
    Math.abs(best.offsetX) > current.width * 0.18 ||
    Math.abs(best.offsetY) > current.height * 0.18
  ) {
    return { ok: false, reason: '参考图偏移或形变超出可回贴范围' }
  }
  return {
    ok: true,
    baseScale,
    deltaScale: best.deltaScale,
    rotationDeg: best.rotationDeg,
    offsetX: best.offsetX,
    offsetY: best.offsetY,
    residual: finalScore.residual,
    nonTargetChangeRatio: finalScore.changedRatio,
    referenceCanvas
  }
}

function alignedSampler(
  alignment: Extract<AlignmentOutcome, { ok: true }>,
  width: number,
  height: number
): (x: number, y: number) => [number, number, number, number] {
  const centerX = width / 2
  const centerY = height / 2
  const ref = alignment.referenceCanvas
  const refCenterX = ref.width / 2
  const refCenterY = ref.height / 2
  const radians = (alignment.rotationDeg * Math.PI) / 180
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  const invScale = 1 / alignment.deltaScale
  return (x: number, y: number) => {
    const dx = x - centerX - alignment.offsetX
    const dy = y - centerY - alignment.offsetY
    const refX = refCenterX + invScale * (cos * dx + sin * dy)
    const refY = refCenterY + invScale * (-sin * dx + cos * dy)
    return sampleBilinear(ref, refX, refY)
  }
}

function pixelOffset(image: RawImage, x: number, y: number): number {
  return (y * image.width + x) * 4
}

function averageRegionColor(
  image: RawImage,
  bbox: readonly [number, number, number, number]
): [number, number, number] {
  let r = 0
  let g = 0
  let b = 0
  let count = 0
  for (let y = bbox[1]; y < bbox[3]; y += 1) {
    for (let x = bbox[0]; x < bbox[2]; x += 1) {
      if (x < 0 || y < 0 || x >= image.width || y >= image.height) continue
      const offset = pixelOffset(image, x, y)
      if ((image.data[offset + 3] ?? 0) < ALPHA_OPAQUE) continue
      r += image.data[offset] ?? 0
      g += image.data[offset + 1] ?? 0
      b += image.data[offset + 2] ?? 0
      count += 1
    }
  }
  return count === 0 ? [0, 0, 0] : [r / count, g / count, b / count]
}

export function facialAssetCacheKey(input: {
  mainContentHash: string | null
  actionKey: string
  transform: BoardExpressionTransform | null
  maskAssetId: string | null
  baseFingerprint: string
}): string {
  return hashCanonical({
    mainContentHash: input.mainContentHash,
    actionKey: input.actionKey,
    transform: input.transform,
    maskAssetId: input.maskAssetId,
    baseFingerprint: input.baseFingerprint
  })
}

/**
 * 对齐并提取透明部件：先核对未编辑区域锚点残差，再用隐藏原组后的干净底图分离前景线稿，
 * 最后按原坐标回贴验证误差、肤色块与矩形贴脸等不合格情况。
 */
export async function assessAndExtractFacialPart(
  input: FacialExtractionInput
): Promise<FacialExtractionResult> {
  const meta = input.referenceMeta
  const metaCacheKey = facialAssetCacheKey({
    mainContentHash: meta?.mainContentHash ?? null,
    actionKey: input.actionKey,
    transform: meta?.transform ?? null,
    maskAssetId: meta?.maskAssetId ?? null,
    baseFingerprint: input.baseFingerprint
  })
  const fail = (
    reason: string,
    transform: BoardExpressionTransform | null = null
  ): FacialExtractionResult => ({
    quality: 'reference_only',
    parts: [],
    transform,
    reason,
    cacheKey: metaCacheKey,
    residual: null
  })
  const { currentComposite } = input
  if (
    currentComposite.width !== input.hiddenBase.width ||
    currentComposite.height !== input.hiddenBase.height
  ) {
    return fail('当前合成与隐藏底图尺寸不一致')
  }
  let maskRaw: RawImage | null = null
  if (input.maskBytes !== null) {
    try {
      maskRaw = await decodeRgba(input.maskBytes)
    } catch {
      return fail('参考蒙版无法解码')
    }
    if (maskRaw.width !== currentComposite.width || maskRaw.height !== currentComposite.height) {
      return fail('参考蒙版与当前画布尺寸不一致')
    }
  }
  const alignment = await alignReference({
    referenceBytes: input.referenceBytes,
    current: currentComposite,
    targetBbox: input.targetBbox
  })
  if (!alignment.ok) return fail(alignment.reason)
  const transform: BoardExpressionTransform = {
    scale: alignment.baseScale * alignment.deltaScale,
    offsetX: alignment.offsetX,
    offsetY: alignment.offsetY,
    rotationDeg: alignment.rotationDeg
  }
  const cacheKey = facialAssetCacheKey({
    mainContentHash: meta?.mainContentHash ?? null,
    actionKey: input.actionKey,
    transform,
    maskAssetId: meta?.maskAssetId ?? null,
    baseFingerprint: input.baseFingerprint
  })
  const width = currentComposite.width
  const height = currentComposite.height
  const x0 = Math.max(0, Math.min(width, input.targetBbox[0]))
  const y0 = Math.max(0, Math.min(height, input.targetBbox[1]))
  const x1 = Math.max(0, Math.min(width, input.targetBbox[2]))
  const y1 = Math.max(0, Math.min(height, input.targetBbox[3]))
  if (x1 <= x0 || y1 <= y0) return fail('动作区域为空')
  const regionWidth = x1 - x0
  const regionHeight = y1 - y0
  const foreground = Buffer.alloc(regionWidth * regionHeight * 4)
  const sample = alignedSampler(alignment, width, height)
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const baseOffset = pixelOffset(input.hiddenBase, x, y)
      const baseAlpha = input.hiddenBase.data[baseOffset + 3] ?? 0
      if (baseAlpha < MIN_BACKGROUND_ALPHA) continue
      const [refR, refG, refB, refA] = sample(x, y)
      if (refA < ALPHA_MIN) continue
      if (maskRaw !== null) {
        const maskAlpha = maskRaw.data[pixelOffset(maskRaw, x, y) + 3] ?? 0
        if (maskAlpha < ALPHA_MIN) continue
      }
      const baseR = input.hiddenBase.data[baseOffset] ?? 0
      const baseG = input.hiddenBase.data[baseOffset + 1] ?? 0
      const baseB = input.hiddenBase.data[baseOffset + 2] ?? 0
      const diff = Math.max(Math.abs(refR - baseR), Math.abs(refG - baseG), Math.abs(refB - baseB))
      if (diff < EXTRACTION_DIFF_FLOOR) continue
      let alpha =
        diff >= EXTRACTION_DIFF_OPAQUE
          ? 255
          : clampChannel(
              ((diff - EXTRACTION_DIFF_FLOOR) / (EXTRACTION_DIFF_OPAQUE - EXTRACTION_DIFF_FLOOR)) * 255
            )
      if (alpha <= 0) alpha = 1
      if (maskRaw !== null) {
        const maskAlpha = maskRaw.data[pixelOffset(maskRaw, x, y) + 3] ?? 0
        alpha = clampChannel((alpha * maskAlpha) / 255)
        if (alpha <= 0) continue
      }
      const a = alpha / 255
      const color = (ref: number, base: number): number =>
        clampChannel((ref - (1 - a) * base) / Math.max(a, 0.001))
      const outOffset = ((y - y0) * regionWidth + (x - x0)) * 4
      foreground[outOffset] = color(refR, baseR)
      foreground[outOffset + 1] = color(refG, baseG)
      foreground[outOffset + 2] = color(refB, baseB)
      foreground[outOffset + 3] = alpha
    }
  }
  let nonzero = 0
  let opaque = 0
  let minX = regionWidth
  let minY = regionHeight
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < regionHeight; y += 1) {
    for (let x = 0; x < regionWidth; x += 1) {
      const alpha = foreground[(y * regionWidth + x) * 4 + 3] ?? 0
      if (alpha < ALPHA_MIN) continue
      nonzero += 1
      if (alpha >= ALPHA_OPAQUE) opaque += 1
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) return fail('目标区域没有可用于提取的前景变化')
  const bboxWidth = maxX - minX + 1
  const bboxHeight = maxY - minY + 1
  const coverage = nonzero / (bboxWidth * bboxHeight)
  if (coverage > MAX_BBOX_COVERAGE) return fail('提取区域呈矩形块，无法作为透明部件')
  const background = averageRegionColor(input.hiddenBase, [x0, y0, x1, y1])
  let skinLike = 0
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const offset = (y * regionWidth + x) * 4
      if ((foreground[offset + 3] ?? 0) < ALPHA_OPAQUE) continue
      const distance = Math.max(
        Math.abs((foreground[offset] ?? 0) - background[0]),
        Math.abs((foreground[offset + 1] ?? 0) - background[1]),
        Math.abs((foreground[offset + 2] ?? 0) - background[2])
      )
      if (distance < 28) skinLike += 1
    }
  }
  if (opaque > 0 && skinLike / opaque > MAX_SKIN_RATIO) {
    return fail('提取结果主要是肤色块，无法分离透明线稿')
  }
  let borderTotal = 0
  let borderCount = 0
  for (let x = minX; x <= maxX; x += 1) {
    borderTotal += foreground[(minY * regionWidth + x) * 4 + 3] ?? 0
    borderTotal += foreground[(maxY * regionWidth + x) * 4 + 3] ?? 0
    borderCount += 2
  }
  for (let y = minY + 1; y < maxY; y += 1) {
    borderTotal += foreground[(y * regionWidth + minX) * 4 + 3] ?? 0
    borderTotal += foreground[(y * regionWidth + maxX) * 4 + 3] ?? 0
    borderCount += 2
  }
  if (borderCount > 0 && borderTotal / borderCount > 170) {
    return fail('提取区域边缘不透明，疑似矩形贴脸')
  }
  let reconstructTotal = 0
  let reconstructCount = 0
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const baseOffset = pixelOffset(input.hiddenBase, x, y)
      const baseAlpha = input.hiddenBase.data[baseOffset + 3] ?? 0
      const [refR, refG, refB, refA] = sample(x, y)
      const fgOffset = ((y - y0) * regionWidth + (x - x0)) * 4
      const fgAlpha = (foreground[fgOffset + 3] ?? 0) / 255
      if (baseAlpha < MIN_BACKGROUND_ALPHA && fgAlpha <= 0) continue
      const baseR = baseAlpha < MIN_BACKGROUND_ALPHA ? 0 : (input.hiddenBase.data[baseOffset] ?? 0)
      const baseG = baseAlpha < MIN_BACKGROUND_ALPHA ? 0 : (input.hiddenBase.data[baseOffset + 1] ?? 0)
      const baseB = baseAlpha < MIN_BACKGROUND_ALPHA ? 0 : (input.hiddenBase.data[baseOffset + 2] ?? 0)
      const outR = (foreground[fgOffset] ?? 0) * fgAlpha + baseR * (1 - fgAlpha)
      const outG = (foreground[fgOffset + 1] ?? 0) * fgAlpha + baseG * (1 - fgAlpha)
      const outB = (foreground[fgOffset + 2] ?? 0) * fgAlpha + baseB * (1 - fgAlpha)
      reconstructTotal +=
        (Math.abs(outR - refR) + Math.abs(outG - refG) + Math.abs(outB - refB) + Math.abs(refA - 255)) / 4
      reconstructCount += 1
    }
  }
  if (reconstructCount === 0 || reconstructTotal / reconstructCount > MAX_RECONSTRUCT_MEAN_ERROR) {
    return fail('提取结果与原参考差异过大')
  }
  const parts = await splitForegroundParts({
    foreground,
    regionWidth,
    minX,
    minY,
    maxX,
    maxY,
    originX: x0,
    originY: y0,
    actionKey: input.actionKey,
    actionScope: input.actionScope
  })
  return {
    quality: 'extractable',
    parts,
    transform,
    reason: null,
    cacheKey,
    residual: alignment.residual
  }
}

async function cropPart(
  foreground: Buffer,
  regionWidth: number,
  rect: { x0: number; y0: number; x1: number; y1: number },
  originX: number,
  originY: number,
  name: string
): Promise<FacialPartAssetSpec> {
  const width = rect.x1 - rect.x0 + 1
  const height = rect.y1 - rect.y0 + 1
  const cropped = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const srcOffset = ((rect.y0 + y) * regionWidth + (rect.x0 + x)) * 4
      const dstOffset = (y * width + x) * 4
      cropped[dstOffset] = foreground[srcOffset] ?? 0
      cropped[dstOffset + 1] = foreground[srcOffset + 1] ?? 0
      cropped[dstOffset + 2] = foreground[srcOffset + 2] ?? 0
      cropped[dstOffset + 3] = foreground[srcOffset + 3] ?? 0
    }
  }
  const bytes = await encodePng({ width, height, data: cropped })
  return {
    bytes,
    bbox: [originX + rect.x0, originY + rect.y0, originX + rect.x1 + 1, originY + rect.y1 + 1],
    name,
    width,
    height
  }
}

async function splitForegroundParts(input: {
  foreground: Buffer
  regionWidth: number
  minX: number
  minY: number
  maxX: number
  maxY: number
  originX: number
  originY: number
  actionKey: string
  actionScope: string
}): Promise<FacialPartAssetSpec[]> {
  const { foreground, regionWidth, minX, minY, maxX, maxY } = input
  const columns: boolean[] = []
  for (let x = minX; x <= maxX; x += 1) {
    let hasPixel = false
    for (let y = minY; y <= maxY; y += 1) {
      if ((foreground[(y * regionWidth + x) * 4 + 3] ?? 0) >= ALPHA_MIN) {
        hasPixel = true
        break
      }
    }
    columns[x - minX] = hasPixel
  }
  const clusters: Array<{ x0: number; x1: number }> = []
  let current: { x0: number; x1: number } | null = null
  let gap = 0
  for (let index = 0; index < columns.length; index += 1) {
    const columnX = minX + index
    if (columns[index] === true) {
      if (current === null) current = { x0: columnX, x1: columnX }
      else current.x1 = columnX
      gap = 0
      continue
    }
    if (current !== null) {
      gap += 1
      if (gap >= 2) {
        clusters.push(current)
        current = null
        gap = 0
      }
    }
  }
  if (current !== null) clusters.push(current)
  let totalArea = 0
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      if ((foreground[(y * regionWidth + x) * 4 + 3] ?? 0) >= ALPHA_MIN) totalArea += 1
    }
  }
  const isEyes = input.actionScope === 'eyes'
  if (isEyes && clusters.length === 2) {
    const areas = clusters.map((cluster) => {
      let area = 0
      for (let x = cluster.x0; x <= cluster.x1; x += 1) {
        for (let y = minY; y <= maxY; y += 1) {
          if ((foreground[(y * regionWidth + x) * 4 + 3] ?? 0) >= ALPHA_MIN) area += 1
        }
      }
      return area
    })
    if (areas.every((area) => area >= totalArea * 0.1)) {
      const parts: FacialPartAssetSpec[] = []
      for (const [index, cluster] of clusters.entries()) {
        parts.push(
          await cropPart(
            foreground,
            regionWidth,
            { x0: cluster.x0, y0: minY, x1: cluster.x1, y1: maxY },
            input.originX,
            input.originY,
            index === 0 ? '左眼线' : '右眼线'
          )
        )
      }
      return parts
    }
  }
  return [
    await cropPart(
      foreground,
      regionWidth,
      { x0: minX, y0: minY, x1: maxX, y1: maxY },
      input.originX,
      input.originY,
      input.actionScope === 'mouth' ? '唇线' : '眼线'
    )
  ]
}

export interface TransparentPartCheckSuccess {
  ok: true
  bytes: Buffer
  bbox: [number, number, number, number]
  width: number
  height: number
  opaqueRatio: number
}

export interface TransparentPartCheckFailure {
  ok: false
  reason: string
}

/** 验证透明部件：必须是画布尺寸的透明 PNG，含透明边缘，不能是整脸图或矩形块。 */
export async function prepareTransparentPart(input: {
  bytes: Buffer
  canvas: { width: number; height: number }
  targetBbox: readonly [number, number, number, number]
}): Promise<TransparentPartCheckSuccess | TransparentPartCheckFailure> {
  let image: RawImage
  try {
    image = await decodeRgba(input.bytes)
  } catch {
    return { ok: false, reason: '透明部件无法解码' }
  }
  if (image.width !== input.canvas.width || image.height !== input.canvas.height) {
    return { ok: false, reason: '透明部件尺寸与画布不一致' }
  }
  let opaque = 0
  let nonzero = 0
  let minX = image.width
  let minY = image.height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const alpha = image.data[(y * image.width + x) * 4 + 3] ?? 0
      if (alpha < ALPHA_MIN) continue
      nonzero += 1
      if (alpha >= ALPHA_OPAQUE) opaque += 1
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  const totalPixels = image.width * image.height
  if (maxX < 0) return { ok: false, reason: '透明部件为空' }
  const opaqueRatio = opaque / totalPixels
  if (opaqueRatio > MAX_REUSABLE_OPAQUE_RATIO || nonzero / totalPixels > MAX_REUSABLE_NONZERO_RATIO) {
    return { ok: false, reason: '透明部件包含大面积不透明像素，疑似整脸参考图' }
  }
  const bbox: [number, number, number, number] = [minX, minY, maxX + 1, maxY + 1]
  const overlaps =
    bbox[0] < input.targetBbox[2] &&
    bbox[2] > input.targetBbox[0] &&
    bbox[1] < input.targetBbox[3] &&
    bbox[3] > input.targetBbox[1]
  if (!overlaps) return { ok: false, reason: '透明部件不在动作区域内' }
  const bboxArea = (maxX - minX + 1) * (maxY - minY + 1)
  if (nonzero / bboxArea > MAX_BBOX_COVERAGE) {
    return { ok: false, reason: '透明部件呈矩形块，无法作为透明边缘使用' }
  }
  const corners: Array<[number, number]> = [
    [minX, minY],
    [maxX, minY],
    [minX, maxY],
    [maxX, maxY]
  ]
  const transparentCorners = corners.filter(
    ([x, y]) => (image.data[(y * image.width + x) * 4 + 3] ?? 0) < ALPHA_MIN
  ).length
  if (transparentCorners < 2) {
    return { ok: false, reason: '透明部件缺少透明边角，边缘不可用' }
  }
  const width = maxX - minX + 1
  const height = maxY - minY + 1
  const cropped = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const srcOffset = ((minY + y) * image.width + (minX + x)) * 4
      const dstOffset = (y * width + x) * 4
      cropped[dstOffset] = image.data[srcOffset] ?? 0
      cropped[dstOffset + 1] = image.data[srcOffset + 1] ?? 0
      cropped[dstOffset + 2] = image.data[srcOffset + 2] ?? 0
      cropped[dstOffset + 3] = image.data[srcOffset + 3] ?? 0
    }
  }
  return {
    ok: true,
    bytes: await encodePng({ width, height, data: cropped }),
    bbox,
    width,
    height,
    opaqueRatio
  }
}

/** 把对齐后的参考图映射回画布坐标，供单测与诊断使用。 */
export async function warpReferenceToCanvas(input: {
  referenceBytes: Buffer
  canvasWidth: number
  canvasHeight: number
}): Promise<RawImage> {
  return resizeRaw(input.referenceBytes, input.canvasWidth, input.canvasHeight)
}

export function facialPartNameForAction(
  actionKey: string,
  actionScope: string,
  bbox: readonly [number, number, number, number],
  canvasWidth: number,
  index: number,
  count: number
): string {
  if (actionScope === 'mouth') return count > 1 ? (index === 0 ? '口腔' : '唇线') : '唇线'
  if (actionScope === 'eyes' && count === 2) {
    return (bbox[0] + bbox[2]) / 2 < canvasWidth / 2 ? '左眼线' : '右眼线'
  }
  if (actionScope === 'eye_left') return '左眼线'
  if (actionScope === 'eye_right') return '右眼线'
  void actionKey
  return '眼线'
}
