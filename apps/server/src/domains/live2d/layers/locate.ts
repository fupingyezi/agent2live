/**
 * 选区定位：把用户框选的目标层放回原画上看。角色板只有资产与尺寸，没有分视图布局，
 * 像素对齐只能做在原画上；这里输出一张带高亮的合成图，外加两个比例读数，
 * 让模型知道「用户框的这一片里，有多少其实不属于这一层」。
 */
import sharp from 'sharp'
import { z } from 'zod'
import { live2dLayerDocumentStateSchema } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { Live2DDocumentService } from '../documents'
import { preparationLayerArtAssetId } from '../preparation/layer-art'

/** 叠加图为模型看到的定位证据；1024 已能分辨边缘，单张 PNG 仍在几百 KB 量级。 */
export const LOCATE_MAX_EDGE = 1024

/** 选区像素上限与 selection.inspect 一致：超出时不逐像素统计，避免一次调用占用数百 MB。 */
const MAX_MASK_PIXELS = 16_777_216

const entityIdSchema = z.string().min(1).max(64)

export const layerLocateInputSchema = z
  .object({
    documentId: entityIdSchema,
    layerIds: z.array(entityIdSchema).min(1).max(8).optional(),
    maskAssetId: entityIdSchema.optional(),
    /** 旧版图层局部 mask 的所属图层；null 表示 mask 已使用文档坐标。 */
    selectionLayerId: entityIdSchema.nullable().optional()
  })
  .strict()

export type LayerLocateInput = z.infer<typeof layerLocateInputSchema>

export const layerLocateResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-locate/1'),
    documentId: entityIdSchema,
    /** 原画资产；准备文档缺失或未接受分层用立绘时为 null，此时没有叠加图。 */
    sourceArtAssetId: entityIdSchema.nullable(),
    overlayAssetId: entityIdSchema.nullable(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** 选区像素落在目标层包围盒并集内的比例；没有选区时为 null。 */
    /** 比例仅按目标层包围盒并集计算，不代表像素 alpha 归属。 */
    basis: z.literal('bbox'),
    insideRatio: z.number().min(0).max(1).nullable(),
    /** 选区落在目标层之外的比例，等于 1 - insideRatio。 */
    outsideRatio: z.number().min(0).max(1).nullable(),
    layers: z
      .array(
        z
          .object({
            layerId: entityIdSchema,
            bbox: z.array(z.number()).length(4),
            /** 该层包围盒覆盖的画布面积占比，用来判断框选范围是否远超一层。 */
            canvasRatio: z.number().min(0).max(1)
          })
          .strict()
      )
      .max(8)
  })
  .strict()

export type LayerLocateResult = z.infer<typeof layerLocateResultSchema>

export interface LayerLocateDeps {
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestGenerated'>
}

interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

function unionBounds(boxes: readonly (readonly number[])[]): Bounds | null {
  if (boxes.length === 0) return null
  const first = boxes[0]
  if (first === undefined) return null
  const bounds: Bounds = {
    minX: first[0] ?? 0,
    minY: first[1] ?? 0,
    maxX: first[2] ?? 0,
    maxY: first[3] ?? 0
  }
  for (const box of boxes.slice(1)) {
    bounds.minX = Math.min(bounds.minX, box[0] ?? 0)
    bounds.minY = Math.min(bounds.minY, box[1] ?? 0)
    bounds.maxX = Math.max(bounds.maxX, box[2] ?? 0)
    bounds.maxY = Math.max(bounds.maxY, box[3] ?? 0)
  }
  return bounds
}

function containsPoint(bounds: Bounds, x: number, y: number): boolean {
  return x >= bounds.minX && x < bounds.maxX && y >= bounds.minY && y < bounds.maxY
}

/** 边框直接写进 RGBA 缓冲：不引入 SVG 渲染依赖，描边范围也便于单测断言。 */
function drawOutline(
  rgba: Buffer,
  width: number,
  height: number,
  box: { left: number; top: number; right: number; bottom: number },
  color: readonly [number, number, number]
): void {
  const thickness = 2
  for (let y = Math.max(0, box.top); y < Math.min(height, box.bottom); y += 1) {
    for (let x = Math.max(0, box.left); x < Math.min(width, box.right); x += 1) {
      const onEdge =
        y < box.top + thickness ||
        y >= box.bottom - thickness ||
        x < box.left + thickness ||
        x >= box.right - thickness
      if (!onEdge) continue
      const offset = (y * width + x) * 4
      rgba[offset] = color[0]
      rgba[offset + 1] = color[1]
      rgba[offset + 2] = color[2]
      rgba[offset + 3] = 255
    }
  }
}

/**
 * 选区按 alpha 叠成半透明红：mask 是选区图层的本地像素，只画在该图层的矩形内，
 * 不随叠加图尺寸伸缩到整张画布。
 */
function paintMask(
  rgba: Buffer,
  mask: { data: Buffer; width: number; height: number },
  geometry: { width: number; height: number; scale: number },
  layerBox: readonly number[]
): void {
  const left = Math.max(0, Math.round((layerBox[0] ?? 0) * geometry.scale))
  const top = Math.max(0, Math.round((layerBox[1] ?? 0) * geometry.scale))
  const right = Math.min(geometry.width, Math.round((layerBox[2] ?? 0) * geometry.scale))
  const bottom = Math.min(geometry.height, Math.round((layerBox[3] ?? 0) * geometry.scale))
  const spanX = Math.max(1, right - left)
  const spanY = Math.max(1, bottom - top)
  for (let y = top; y < bottom; y += 1) {
    const sourceY = Math.min(mask.height - 1, Math.floor(((y - top) * mask.height) / spanY))
    for (let x = left; x < right; x += 1) {
      const sourceX = Math.min(mask.width - 1, Math.floor(((x - left) * mask.width) / spanX))
      const alpha = mask.data[(sourceY * mask.width + sourceX) * 4 + 3] ?? 0
      if (alpha === 0) continue
      const offset = (y * geometry.width + x) * 4
      const mix = (alpha / 255) * 0.45
      rgba[offset] = Math.round((rgba[offset] ?? 0) * (1 - mix) + 255 * mix)
      rgba[offset + 1] = Math.round((rgba[offset + 1] ?? 0) * (1 - mix) + 64 * mix)
      rgba[offset + 2] = Math.round((rgba[offset + 2] ?? 0) * (1 - mix) + 64 * mix)
    }
  }
}

async function readMask(
  assets: LayerLocateDeps['assets'],
  assetId: string
): Promise<{ data: Buffer; width: number; height: number }> {
  const asset = assets.getAsset(assetId)
  if (!asset.mediaType.startsWith('image/')) {
    throw new AppError('REQUEST_INVALID', { reason: 'selection mask must be an image asset' })
  }
  if (asset.width !== null && asset.height !== null && asset.width * asset.height > MAX_MASK_PIXELS) {
    throw new AppError('REQUEST_INVALID', { reason: 'selection mask is too large' })
  }
  const { data, info } = await sharp(assets.openContent(assetId).bytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

/** 选区像素是选区图层的本地坐标；加上图层包围盒原点后才落到画布坐标判断归属。 */
function ratioInside(
  mask: { data: Buffer; width: number; height: number },
  origin: { x: number; y: number },
  bounds: Bounds | null
): { inside: number | null; outside: number | null } {
  if (bounds === null) return { inside: null, outside: null }
  let total = 0
  let inside = 0
  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) {
      const alpha = mask.data[(y * mask.width + x) * 4 + 3] ?? 0
      if (alpha === 0) continue
      total += 1
      if (containsPoint(bounds, origin.x + x, origin.y + y)) inside += 1
    }
  }
  if (total === 0) return { inside: null, outside: null }
  const ratio = Number((inside / total).toFixed(4))
  return { inside: ratio, outside: Number((1 - ratio).toFixed(4)) }
}

/** 有图层 id 时兼容局部 mask；显式 null 时按文档尺寸校验整张画布 mask。 */
function selectionGeometryOf(
  state: {
    width: number
    height: number
    items: ReadonlyArray<{ id: string; bbox: readonly number[] }>
  },
  input: LayerLocateInput,
  mask: { width: number; height: number } | null
): { id: string | null; bbox: readonly number[] } | null {
  if (mask === null) return null
  const selectionLayerId = input.selectionLayerId
  if (selectionLayerId === undefined) {
    throw new AppError('REQUEST_INVALID', {
      reason: 'maskAssetId requires selectionLayerId so the mask can be mapped onto the canvas'
    })
  }
  if (selectionLayerId === null) {
    if (mask.width !== state.width || mask.height !== state.height) {
      throw new AppError('REQUEST_INVALID', {
        reason: `document selection mask ${mask.width}x${mask.height} does not match the canvas size ${state.width}x${state.height}`
      })
    }
    return { id: null, bbox: [0, 0, state.width, state.height] }
  }
  const layer = state.items.find((item) => item.id === selectionLayerId)
  if (layer === undefined) {
    throw new AppError('REQUEST_INVALID', {
      reason: `selection layer is not in the document: ${selectionLayerId}`.slice(0, 200)
    })
  }
  const width = (layer.bbox[2] ?? 0) - (layer.bbox[0] ?? 0)
  const height = (layer.bbox[3] ?? 0) - (layer.bbox[1] ?? 0)
  if (mask.width !== width || mask.height !== height) {
    throw new AppError('REQUEST_INVALID', {
      reason: `selection mask ${mask.width}x${mask.height} does not match the selection layer size ${width}x${height}`
    })
  }
  return layer
}

/**
 * 目标层取自显式的 layerIds；没给就按选区与图层包围盒的重叠面积自动挑，
 * 让「用户只框了一片，但目标层是整张头发」这类情况暴露成全画布包围盒而不是精确匹配。
 */
export async function locateLayerOnArtwork(
  deps: LayerLocateDeps,
  input: LayerLocateInput
): Promise<LayerLocateResult> {
  const document = deps.documents.get(input.documentId)
  if (document.kind !== 'layers') {
    throw new AppError('REQUEST_INVALID', { reason: 'layer.locate requires a layers document' })
  }
  const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
  }
  const state = parsed.data
  const byId = new Map(state.items.map((item) => [item.id, item]))
  const requested = input.layerIds ?? []
  const unknown = requested.filter((layerId) => !byId.has(layerId))
  if (unknown.length > 0) {
    throw new AppError('REQUEST_INVALID', {
      reason: `layer ids are not in the document: ${unknown.join(', ')}`.slice(0, 200)
    })
  }
  const targets = requested.map((layerId) => byId.get(layerId)).filter((item) => item !== undefined)
  const mask = input.maskAssetId === undefined ? null : await readMask(deps.assets, input.maskAssetId)
  if (targets.length === 0 && mask === null) {
    throw new AppError('REQUEST_INVALID', { reason: 'layer.locate needs layerIds or a maskAssetId' })
  }
  // 没有目标层就没有「选区是否越界」可言；此时只出遮罩图，比例保持 null。
  const selectionLayer = selectionGeometryOf(state, input, mask)
  const bounds = unionBounds(targets.map((item) => item.bbox))
  const ratios =
    mask === null || selectionLayer === null
      ? { inside: null, outside: null }
      : ratioInside(mask, { x: selectionLayer.bbox[0] ?? 0, y: selectionLayer.bbox[1] ?? 0 }, bounds)
  const geometry = overlayGeometry(state.width, state.height)
  const sourceArtAssetId = sourceArtOf(deps.documents, document.live2dProjectVersionId)
  const overlayAssetId =
    sourceArtAssetId === null
      ? null
      : await renderOverlay(deps, {
          sourceArtAssetId,
          documentId: document.id,
          boxes: targets.map((item) => item.bbox),
          mask,
          maskBox: selectionLayer?.bbox ?? null,
          geometry
        })
  return {
    schemaVersion: 'live2d-layer-locate/1',
    documentId: document.id,
    sourceArtAssetId,
    overlayAssetId,
    width: geometry.width,
    height: geometry.height,
    basis: 'bbox',
    insideRatio: ratios.inside,
    outsideRatio: ratios.outside,
    layers: targets.map((item) => ({
      layerId: item.id,
      bbox: [item.bbox[0], item.bbox[1], item.bbox[2], item.bbox[3]],
      canvasRatio: Number(
        (
          ((item.bbox[2] - item.bbox[0]) * (item.bbox[3] - item.bbox[1])) /
          (state.width * state.height)
        ).toFixed(4)
      )
    }))
  }
}

function overlayGeometry(
  width: number,
  height: number
): {
  width: number
  height: number
  scale: number
} {
  const scale = Math.min(1, LOCATE_MAX_EDGE / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale
  }
}

/** 准备文档缺失时返回 null：定位仍给出数值，只是没有像素证据。 */
function sourceArtOf(documents: LayerLocateDeps['documents'], projectVersionId: string): string | null {
  const preparation = documents
    .listVersionDocuments(projectVersionId)
    .find((document) => document.kind === 'preparation')
  if (!preparation) return null
  const state: unknown = preparation.state
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return null
  return preparationLayerArtAssetId(state as Record<string, unknown>)
}

async function renderOverlay(
  deps: LayerLocateDeps,
  input: {
    sourceArtAssetId: string
    documentId: string
    boxes: readonly (readonly number[])[]
    mask: { data: Buffer; width: number; height: number } | null
    maskBox: readonly number[] | null
    geometry: { width: number; height: number; scale: number }
  }
): Promise<string> {
  const resized = await sharp(deps.assets.openContent(input.sourceArtAssetId).bytes)
    .resize(input.geometry.width, input.geometry.height, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const rgba = Buffer.from(resized.data)
  if (input.mask !== null && input.maskBox !== null) {
    paintMask(rgba, input.mask, input.geometry, input.maskBox)
  }
  for (const box of input.boxes) {
    drawOutline(
      rgba,
      input.geometry.width,
      input.geometry.height,
      {
        left: Math.round((box[0] ?? 0) * input.geometry.scale),
        top: Math.round((box[1] ?? 0) * input.geometry.scale),
        right: Math.round((box[2] ?? 0) * input.geometry.scale),
        bottom: Math.round((box[3] ?? 0) * input.geometry.scale)
      },
      [255, 214, 0]
    )
  }
  const bytes = await sharp(rgba, {
    raw: { width: input.geometry.width, height: input.geometry.height, channels: 4 }
  })
    .png()
    .toBuffer()
  const ingested = await deps.assets.ingestGenerated({
    bytes,
    mimeType: 'image/png',
    sourceRef: `live2d-layer-locate:${input.documentId}`,
    modelRef: `live2d-layer-locate@${input.geometry.width}x${input.geometry.height}`
  })
  return ingested.asset.id
}
