/** 图层功能区的模型侧工具：读文档、看选区、出预览、生成资产，写回一律走候选。 */
import sharp from 'sharp'
import { z } from 'zod'
import {
  BOARD_REFERENCE_ASSET_ROLES,
  LAYER_FACIAL_PREPARE_TOOL_ID,
  LAYER_VALIDATE_TOOL_ID,
  boardReferenceAssetsSchema,
  facialExpressionPlanSchema,
  layerFacialPrepareInputSchema,
  layerFacialPrepareResultSchema,
  type BoardExpressionReferenceMeta,
  type BoardExpressionTransform,
  type BoardReferenceAsset,
  type FacialPartConfirmation,
  type LayerFacialPrepareInput,
  type LayerFacialPrepareResult,
  layerIntersectMaskInputSchema,
  layerMaskIntersectionSchema,
  layerOperationsSchema,
  layerReferenceInputSchema,
  layerReferenceResultSchema,
  layerSplitByColorInputSchema,
  layerSplitByColorResultSchema,
  layerSplitByOcclusionInputSchema,
  layerSplitByOcclusionResultSchema,
  layerSplitByPathInputSchema,
  layerSplitResultSchema,
  layerValidateInputSchema,
  layerValidateResultSchema,
  live2dLayerCutPathSchema,
  live2dLayerDocumentStateSchema,
  validateLayerOperations,
  type LayerOperation,
  type LayerReferenceInput,
  type LayerReferenceResult,
  type LayerSplitByPathInput,
  type LayerSplitResult,
  type Live2DLayerCutPath,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  defineTool,
  type ToolContext,
  type ToolHandle,
  type ToolScope
} from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { ProviderConnectionService } from '../../provider'
import type { ProviderRegistry } from '../../provider'
import type { Live2DDocumentService } from '../documents'
import { requireImageSelection } from '../image-selection'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { candidateLayerState } from './candidate-state'
import { locateLayerOnArtwork, layerLocateInputSchema, layerLocateResultSchema } from './locate'
import type { LayerProposalValidator } from './layer-proposal-validation'
import type { LayerPreviewService } from './preview-service'
import { generateValidatedImages } from '../../../application/agent/image-provider'
import { sourceArtAssetIdOf } from '../preparation/layer-art'
import { analyzeFacialParts, facialBaseLayersFingerprint, facialPartGroupOf } from './facial-parts'
import { facialActionScope, facialScopeGroups } from './facial-state-operations'
import {
  assessAndExtractFacialPart,
  compositeDocumentRaw,
  facialAssetCacheKey,
  facialPartNameForAction,
  prepareTransparentPart
} from './facial-assets'
import {
  intersectLayerMask,
  splitLayerByColor,
  splitLayerByOcclusion,
  splitLayerByPath
} from './split-operator'

export const LIVE2D_LAYER_AGENT_TOOL_VERSION = '1.0.0'

export const LAYER_DOCUMENT_READ_TOOL_ID = 'document.read'

export const LAYER_SELECTION_INSPECT_TOOL_ID = 'selection.inspect'

export const LAYER_LOCATE_TOOL_ID = 'layer.locate'

export const LAYER_PREVIEW_TOOL_ID = 'layer.preview'

export const LAYER_ASSET_GENERATE_TOOL_ID = 'asset.generate'

export const LAYER_CROP_TOOL_ID = 'layer.crop'

export const LAYER_REFERENCE_TOOL_ID = 'layer.reference'

export const LAYER_INTERSECT_MASK_TOOL_ID = 'layer.intersect_mask'

export const LAYER_SPLIT_BY_COLOR_TOOL_ID = 'layer.split_by_color'

export const LAYER_SPLIT_BY_OCCLUSION_TOOL_ID = 'layer.split_by_occlusion'

export const LAYER_SPLIT_BY_PATH_TOOL_ID = 'layer.split_by_path'

export const BOARD_LIST_TOOL_ID = 'board.list'

export const BOARD_VIEW_TOOL_ID = 'board.view'

const entityIdSchema = z.string().min(1).max(64)

const readTimeoutMs = 10_000

const inspectTimeoutMs = 20_000

const previewTimeoutMs = 60_000

const GENERATE_TIMEOUT_MS = 300_000

const READ_MAX_OUTPUT_BYTES = 64 * 1024

const INSPECT_MAX_OUTPUT_BYTES = 16 * 1024

const PREVIEW_MAX_OUTPUT_BYTES = 16 * 1024

const GENERATE_MAX_OUTPUT_BYTES = 8 * 1024

/** 单次生成只接受一张图片，尺寸与目标图层包围盒的常见上限一致。 */
const GENERATE_MAX_EDGE = 2048

/** 原画参考裁剪与图层裁剪/定位叠加图同档位：1024 足够分辨轮廓，单张仍在可控体积。 */
const REFERENCE_MAX_EDGE = 1024

const BOARD_VIEW_MAX_EDGE = 1024

/** 选区 mask 是选区图层的本地像素；4096² 已覆盖常见立绘尺寸，更大的资产不进入逐像素扫描。 */
const MAX_MASK_PIXELS = 16_777_216

export const layerDocumentReadInputSchema = z
  .object({ documentId: entityIdSchema, operations: layerOperationsSchema.optional() })
  .strict()

export type LayerDocumentReadInput = z.infer<typeof layerDocumentReadInputSchema>

export const layerSelectionInspectInputSchema = z
  .object({
    documentId: entityIdSchema,
    maskAssetId: entityIdSchema,
    /** 旧版局部 mask 的所属图层；null 表示 mask 已使用文档坐标。 */
    selectionLayerId: entityIdSchema.nullable()
  })
  .strict()

export type LayerSelectionInspectInput = z.infer<typeof layerSelectionInspectInputSchema>

export const layerPreviewInputSchema = z
  .object({
    documentId: entityIdSchema,
    operations: layerOperationsSchema.optional(),
    activeLayerStateId: entityIdSchema.nullable().optional()
  })
  .strict()

export type LayerPreviewInput = z.infer<typeof layerPreviewInputSchema>

export const layerAssetGenerateInputSchema = z
  .object({
    documentId: entityIdSchema,
    prompt: z.string().min(1).max(4000),
    width: z.number().int().min(1).max(GENERATE_MAX_EDGE),
    height: z.number().int().min(1).max(GENERATE_MAX_EDGE),
    layerId: entityIdSchema.optional(),
    referenceAssetIds: z.array(entityIdSchema).max(4).optional(),
    /** 脸部计划模式下必须指明动作键，宿主据此阻止对已准备动作重复生图。 */
    actionKey: z.string().min(1).max(64).optional()
  })
  .strict()

export type LayerAssetGenerateInput = z.infer<typeof layerAssetGenerateInputSchema>

export interface LayerDocumentSummaryItem {
  id: string
  name: string
  role: Live2DLayerDocumentItem['role']
  bbox: [number, number, number, number]
  visible: boolean
  opacity: number
  locked: boolean
  hasPixelAsset: boolean
  pixelAssetId?: string
  sourceKind?: Live2DLayerDocumentItem['source'] extends infer S
    ? S extends { kind: infer K }
      ? K
      : never
    : never
}

/** 摘要只暴露索引与目标层缩略图，不携带完整状态或原始 PSD 引用。 */
export const layerDocumentSummarySchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-summary/1'),
    documentId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    layerCount: z.number().int().positive(),
    items: z
      .array(
        z
          .object({
            id: entityIdSchema,
            name: z.string().min(1).max(255),
            role: z.string().min(1).max(40),
            bbox: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]),
            visible: z.boolean(),
            opacity: z.number().min(0).max(1),
            locked: z.boolean(),
            hasPixelAsset: z.boolean(),
            pixelAssetId: entityIdSchema.optional(),
            sourceKind: z.enum(['layer_state', 'missing_layer']).optional()
          })
          .strict()
      )
      .max(256),
    layerStates: z
      .array(
        z
          .object({
            id: entityIdSchema,
            label: z.string().min(1).max(80),
            showLayerIds: z.array(entityIdSchema).max(256),
            hideLayerIds: z.array(entityIdSchema).max(256),
            source: z.enum(['auto', 'agent', 'manual']),
            editRunId: entityIdSchema
          })
          .strict()
      )
      .max(64)
      .optional(),
    samples: z
      .array(
        z
          .object({
            layerId: entityIdSchema,
            previewAssetId: entityIdSchema
          })
          .strict()
      )
      .max(16),
    validation: z
      .object({
        passed: z.boolean(),
        blockers: z.array(z.string().max(200)).max(512),
        warnings: z.array(z.string().max(200)).max(512)
      })
      .strict()
  })
  .strict()

export type LayerDocumentSummary = z.infer<typeof layerDocumentSummarySchema>

export const layerSelectionInspectionSchema = z
  .object({
    schemaVersion: z.literal('live2d-selection-inspection/1'),
    assetId: entityIdSchema,
    space: z.enum(['layer', 'document']),
    layerId: entityIdSchema.nullable(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** 选区图层的画布原点；mask 坐标加上它就是画布坐标。 */
    origin: z.tuple([z.number().int(), z.number().int()]),
    /** 图层本地坐标的包围盒。 */
    bbox: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).nullable(),
    /** 映射到画布坐标后的包围盒。 */
    canvasBbox: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).nullable(),
    pixelCount: z.number().int().nonnegative(),
    coverage: z.number().min(0).max(1)
  })
  .strict()

export type LayerSelectionInspection = z.infer<typeof layerSelectionInspectionSchema>

export const layerPreviewResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-preview/1'),
    documentId: entityIdSchema,
    beforeAssetId: entityIdSchema,
    afterAssetId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    layerPreviews: z
      .array(z.object({ layerId: entityIdSchema, assetId: entityIdSchema }).strict())
      .max(2)
      .optional()
  })
  .strict()

export type LayerPreviewToolResult = z.infer<typeof layerPreviewResultSchema>

export const layerGeneratedAssetSchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-generated-asset/1'),
    assetId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    providerVersion: z.string().min(1).max(128)
  })
  .strict()

export type LayerGeneratedAsset = z.infer<typeof layerGeneratedAssetSchema>

export const boardListInputSchema = z
  .object({
    documentId: entityIdSchema,
    role: z.enum(BOARD_REFERENCE_ASSET_ROLES).optional()
  })
  .strict()

export type BoardListInput = z.infer<typeof boardListInputSchema>

export const boardListItemSchema = z
  .object({
    assetId: entityIdSchema,
    role: z.enum(BOARD_REFERENCE_ASSET_ROLES),
    label: z.string().min(1).max(100),
    expressionKey: z.string().min(1).max(64).optional(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable()
  })
  .strict()

export const boardListResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-board-list/1'),
    documentId: entityIdSchema,
    items: z.array(boardListItemSchema).max(64)
  })
  .strict()

export type BoardListResult = z.infer<typeof boardListResultSchema>

const boardRegionSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative()
])

export const boardViewInputSchema = z
  .object({
    documentId: entityIdSchema,
    assetId: entityIdSchema,
    region: boardRegionSchema.optional(),
    width: z.number().int().positive().max(2048).optional(),
    height: z.number().int().positive().max(2048).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.width === undefined) !== (value.height === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'width and height must be provided together',
        path: ['width']
      })
    }
  })

export type BoardViewInput = z.infer<typeof boardViewInputSchema>

export const boardViewResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-board-view/1'),
    documentId: entityIdSchema,
    sourceAssetId: entityIdSchema,
    viewAssetId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sourceWidth: z.number().int().positive(),
    sourceHeight: z.number().int().positive(),
    region: boardRegionSchema
  })
  .strict()

export type BoardViewResult = z.infer<typeof boardViewResultSchema>

export const layerCropInputSchema = z
  .object({
    documentId: entityIdSchema,
    layerId: entityIdSchema,
    operations: layerOperationsSchema.optional(),
    region: z
      .tuple([
        z.number().int().nonnegative(),
        z.number().int().nonnegative(),
        z.number().int().nonnegative(),
        z.number().int().nonnegative()
      ])
      .optional()
  })
  .strict()

export type LayerCropInput = z.infer<typeof layerCropInputSchema>

export const layerCropResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-crop/1'),
    documentId: entityIdSchema,
    layerId: entityIdSchema,
    assetId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sourceAssetId: entityIdSchema,
    sourceWidth: z.number().int().positive(),
    sourceHeight: z.number().int().positive(),
    region: z.tuple([
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
      z.number().int().nonnegative(),
      z.number().int().nonnegative()
    ])
  })
  .strict()

export type LayerCropResult = z.infer<typeof layerCropResultSchema>

/** 裁剪只生成查看证据，不改变图层像素；宿主在登记前限制最大边，避免把整层原图重复塞入模型。 */
export async function cropLayerImage(
  deps: Pick<LayerAgentToolDeps, 'documents' | 'assets'>,
  input: LayerCropInput
): Promise<LayerCropResult> {
  const document = deps.documents.get(input.documentId)
  if (document.kind !== 'layers') {
    throw new AppError('REQUEST_INVALID', { reason: 'layer.crop requires a layers document' })
  }
  const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
  }
  const state = candidateLayerState(parsed.data, input.operations, LAYER_CROP_TOOL_ID)
  const item = state.items.find((candidate) => candidate.id === input.layerId)
  if (item === undefined) {
    throw new AppError('REQUEST_INVALID', { reason: `layer id is not in the document: ${input.layerId}` })
  }
  const sourceAssetId = item.pixelAssetId ?? item.previewAssetId
  const source = deps.assets.openContent(sourceAssetId)
  const metadata = await sharp(source.bytes, { failOn: 'error' }).metadata()
  const sourceWidth = metadata.width ?? 0
  const sourceHeight = metadata.height ?? 0
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    throw new AppError('REQUEST_INVALID', { reason: 'layer image has no dimensions' })
  }
  const region = input.region ?? [0, 0, sourceWidth, sourceHeight]
  if (
    region[0] >= region[2] ||
    region[1] >= region[3] ||
    region[2] > sourceWidth ||
    region[3] > sourceHeight
  ) {
    throw new AppError('REQUEST_INVALID', { reason: 'layer crop region is outside the layer image' })
  }
  const cropWidth = region[2] - region[0]
  const cropHeight = region[3] - region[1]
  const maxEdge = 1024
  const fit = Math.min(1, maxEdge / Math.max(cropWidth, cropHeight))
  const width = Math.max(1, Math.round(cropWidth * fit))
  const height = Math.max(1, Math.round(cropHeight * fit))
  const bytes = await sharp(source.bytes, { failOn: 'error' })
    .extract({ left: region[0], top: region[1], width: cropWidth, height: cropHeight })
    .resize(width, height, { fit: 'fill' })
    .png()
    .toBuffer()
  const ingested = await deps.assets.ingestGenerated({
    bytes,
    mimeType: 'image/png',
    sourceRef: `live2d-layer-crop:${document.id}`,
    modelRef: `live2d-layer-crop@${width}x${height}`
  })
  return {
    schemaVersion: 'live2d-layer-crop/1',
    documentId: document.id,
    layerId: item.id,
    assetId: ingested.asset.id,
    width,
    height,
    sourceAssetId,
    sourceWidth,
    sourceHeight,
    region
  }
}

/**
 * 原画参考裁剪：只登记查看用证据资产，不改图层像素；原画缺失或区域越界返回请求错误，
 * 让模型退回去用定位叠加图或目标层缩略图。
 */
export async function referenceArtImage(
  deps: Pick<LayerAgentToolDeps, 'documents' | 'assets'>,
  input: LayerReferenceInput
): Promise<LayerReferenceResult> {
  const document = deps.documents.get(input.documentId)
  if (document.kind !== 'layers') {
    throw new AppError('REQUEST_INVALID', { reason: 'layer.reference requires a layers document' })
  }
  const sourceAssetId = sourceArtAssetIdOf(deps.documents, document.live2dProjectVersionId)
  if (sourceAssetId === null) {
    throw new AppError('REQUEST_INVALID', { reason: 'source art is not available' })
  }
  const source = deps.assets.openContent(sourceAssetId)
  const metadata = await sharp(source.bytes, { failOn: 'error' }).metadata()
  const sourceWidth = metadata.width ?? 0
  const sourceHeight = metadata.height ?? 0
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    throw new AppError('REQUEST_INVALID', { reason: 'source art has no dimensions' })
  }
  const region = input.region ?? [0, 0, sourceWidth, sourceHeight]
  if (
    region[0] >= region[2] ||
    region[1] >= region[3] ||
    region[2] > sourceWidth ||
    region[3] > sourceHeight
  ) {
    throw new AppError('REQUEST_INVALID', { reason: 'reference region is outside the source art' })
  }
  const cropWidth = region[2] - region[0]
  const cropHeight = region[3] - region[1]
  const fit = Math.min(1, REFERENCE_MAX_EDGE / Math.max(cropWidth, cropHeight))
  const width = Math.max(1, Math.round(cropWidth * fit))
  const height = Math.max(1, Math.round(cropHeight * fit))
  const bytes = await sharp(source.bytes, { failOn: 'error' })
    .extract({ left: region[0], top: region[1], width: cropWidth, height: cropHeight })
    .resize(width, height, { fit: 'fill' })
    .png()
    .toBuffer()
  const ingested = await deps.assets.ingestGenerated({
    bytes,
    mimeType: 'image/png',
    sourceRef: `live2d-layer-reference:${document.id}`,
    modelRef: `live2d-layer-reference@${width}x${height}`
  })
  return {
    schemaVersion: 'live2d-layer-reference/1',
    documentId: document.id,
    assetId: ingested.asset.id,
    width,
    height,
    sourceAssetId,
    sourceWidth,
    sourceHeight,
    region
  }
}

/** 回传只接受三种位图；其它媒体类型不声明，模型不会收到无法解码的字节。 */
function imageMimeTypeOf(mediaType: string): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  return mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/webp'
    ? mediaType
    : null
}

export type LayerAssetGenerateCallback = (
  input: LayerAssetGenerateInput,
  context: { runId: string; signal: AbortSignal }
) => Promise<LayerGeneratedAsset>

export interface LayerAgentToolDeps {
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestGenerated'>
  previews: Pick<LayerPreviewService, 'render'>
  generateAsset: LayerAssetGenerateCallback
  validateProposal: LayerProposalValidator
  facialConfirmation?:
    | ((documentId: string, state: Live2DLayerDocumentState) => FacialPartConfirmation | null)
    | undefined
  hasPreparedFacialPart?: ((input: { runId: string; actionKey: string }) => boolean) | undefined
}

export interface LayerAssetGenerateCallbackDeps {
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  registry: Pick<ProviderRegistry, 'image'>
}

function parseLayersState(value: Record<string, unknown>): Live2DLayerDocumentState {
  const parsed = live2dLayerDocumentStateSchema.safeParse(value)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
  }
  return parsed.data
}

/**
 * 工具只能绑定到运行自身的图层文档：文档种类由宿主解析，模型提供的文档 id
 * 必须与 run scope 一致，基底 hash 取当前文档以便策略层拒绝运行中途的改动。
 */
function layersDocumentScope(
  documents: Pick<Live2DDocumentService, 'get'>,
  toolId: string,
  options: {
    validate?: (state: Live2DLayerDocumentState, input: unknown, context?: { run: { id: string } }) => void
  } = {}
): ToolScope {
  return {
    kinds: [LIVE2D_DOCUMENT_AGENT_SCOPE],
    requiresBase: true,
    async resolveBinding(value, context) {
      if (context.run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE) {
        throw new Error(`${toolId} requires a live2dDocument run scope`)
      }
      const documentId =
        value !== null && typeof value === 'object' && 'documentId' in value
          ? (value as { documentId?: unknown }).documentId
          : undefined
      if (documentId !== context.run.scope.id) {
        throw new Error(`${toolId} documentId does not match the run scope`)
      }
      const document = documents.get(context.run.scope.id)
      if (document.kind !== 'layers') {
        throw new Error(`${toolId} requires a layers document`)
      }
      if (options.validate !== undefined) {
        options.validate(parseLayersState(document.state), value, {
          run: { id: context.run.id }
        })
      }
      return {
        rootScope: context.run.scope,
        resource: {
          kind: LIVE2D_DOCUMENT_AGENT_SCOPE,
          id: document.id,
          baseHash: document.contentHash
        }
      }
    }
  }
}

function layerIdsIn(state: Live2DLayerDocumentState): Set<string> {
  return new Set(state.items.map((item) => item.id))
}

function requireKnownLayerIds(
  state: Live2DLayerDocumentState,
  layerIds: readonly string[],
  toolId: string
): void {
  const known = layerIdsIn(state)
  for (const layerId of layerIds) {
    if (!known.has(layerId)) {
      throw new Error(`${toolId} layer id is not in the document: ${layerId}`)
    }
  }
}

function existingTargetLayerIds(operations: readonly LayerOperation[]): string[] {
  return operations.flatMap((operation) =>
    operation.type === 'add_layer' || operation.type === 'add_layer_state' ? [] : [operation.layerId]
  )
}

function invalidLayerOperation(detail: string): never {
  throw new AgentRuntimeError('LAYER_OPERATION_INVALID', { detail })
}

function invalidLayerAsset(detail: string): never {
  throw new AgentRuntimeError('ASSET_INVALID', { detail })
}

function requireKnownLayerId(state: Live2DLayerDocumentState, layerId: string, toolId: string): void {
  if (!layerIdsIn(state).has(layerId)) {
    invalidLayerOperation(`${toolId} layer id is not in the document: ${layerId}`)
  }
}

function itemSize(item: Live2DLayerDocumentItem): { width: number; height: number } {
  return { width: item.bbox[2] - item.bbox[0], height: item.bbox[3] - item.bbox[1] }
}

function requireRegisteredPng(
  assets: Pick<AssetService, 'getAsset'>,
  assetId: string,
  expected: { width: number; height: number } | null
): void {
  let asset
  try {
    asset = assets.getAsset(assetId)
  } catch {
    invalidLayerAsset(`layer asset is not registered: ${assetId}`)
  }
  if (asset.mediaType !== 'image/png') {
    invalidLayerAsset(`layer asset must be image/png: ${assetId}`)
  }
  if (expected === null) return
  if (asset.width !== expected.width || asset.height !== expected.height) {
    invalidLayerAsset(
      `layer asset ${assetId} is ${asset.width ?? '?'}x${asset.height ?? '?'}, expected ${expected.width}x${expected.height}`
    )
  }
}

interface PreviewAssetCheck {
  assetId: string
  expected: { width: number; height: number } | null
}

function replaceAssetChecks(
  operation: Extract<LayerOperation, { type: 'replace_layer_pixels' }>,
  byId: ReadonlyMap<string, Live2DLayerDocumentItem>
): PreviewAssetCheck[] {
  const item = byId.get(operation.layerId)
  const expected = item === undefined ? { width: operation.width, height: operation.height } : itemSize(item)
  const checks: PreviewAssetCheck[] = [{ assetId: operation.assetId, expected }]
  if (operation.previewAssetId !== undefined) checks.push({ assetId: operation.previewAssetId, expected })
  return checks
}

function addLayerAssetChecks(operation: Extract<LayerOperation, { type: 'add_layer' }>): PreviewAssetCheck[] {
  const expected = itemSize(operation.layer)
  const checks: PreviewAssetCheck[] = [{ assetId: operation.layer.previewAssetId, expected }]
  if (operation.layer.pixelAssetId !== undefined) {
    checks.push({ assetId: operation.layer.pixelAssetId, expected })
  }
  if (operation.layer.selectionMaskAssetId !== undefined && operation.layer.selectionMaskAssetId !== null) {
    checks.push({ assetId: operation.layer.selectionMaskAssetId, expected })
  }
  return checks
}

function assetChecksOf(
  operation: LayerOperation,
  byId: ReadonlyMap<string, Live2DLayerDocumentItem>
): PreviewAssetCheck[] {
  if (operation.type === 'replace_layer_pixels') return replaceAssetChecks(operation, byId)
  if (operation.type === 'add_layer') return addLayerAssetChecks(operation)
  if (operation.type === 'set_selection_result' && operation.maskAssetId !== null) {
    const item = byId.get(operation.layerId)
    return [{ assetId: operation.maskAssetId, expected: item === undefined ? null : itemSize(item) }]
  }
  return []
}

function validatePreviewOperationAssets(
  assets: Pick<AssetService, 'getAsset'>,
  state: Live2DLayerDocumentState,
  operations: readonly LayerOperation[]
): void {
  const byId = new Map(state.items.map((item) => [item.id, item]))
  for (const operation of operations) {
    for (const check of assetChecksOf(operation, byId)) {
      requireRegisteredPng(assets, check.assetId, check.expected)
    }
  }
}

/** 预览渲染前做结构、目标层、锁定与资产登记/尺寸预校验；运行归属由 validate/adapter 复核。 */
export function validatePreviewOperations(
  assets: Pick<AssetService, 'getAsset'>,
  state: Live2DLayerDocumentState,
  operations: readonly LayerOperation[]
): void {
  const known = new Set(state.items.map((item) => item.id))
  const byId = new Map(state.items.map((item) => [item.id, item]))
  for (const operation of operations) {
    if (operation.type === 'add_layer') {
      if (known.has(operation.layer.id)) {
        invalidLayerOperation(`${LAYER_PREVIEW_TOOL_ID} layer id already exists: ${operation.layer.id}`)
      }
      known.add(operation.layer.id)
      continue
    }
    if (operation.type === 'add_layer_state') continue
    if (!known.has(operation.layerId)) {
      invalidLayerOperation(`${LAYER_PREVIEW_TOOL_ID} layer id is not in the document: ${operation.layerId}`)
    }
    const item = byId.get(operation.layerId)
    if (item?.locked === true) {
      invalidLayerOperation(`${LAYER_PREVIEW_TOOL_ID} cannot modify locked layer: ${item.id}`)
    }
  }
  const validation = validateLayerOperations(state, operations, { actor: 'ai' })
  if (!validation.valid) {
    const blocker = validation.blockers[0]
    invalidLayerOperation(
      `${LAYER_PREVIEW_TOOL_ID} cannot render invalid operations: ${blocker?.code ?? 'OPERATION_UNKNOWN'}`
    )
  }
  validatePreviewOperationAssets(assets, state, operations)
}

function validateGenerateInput(
  assets: Pick<AssetService, 'getAsset'>,
  state: Live2DLayerDocumentState,
  value: unknown
): void {
  const parsed = layerAssetGenerateInputSchema.safeParse(value)
  if (!parsed.success) return
  if (parsed.data.layerId !== undefined) {
    requireKnownLayerIds(state, [parsed.data.layerId], LAYER_ASSET_GENERATE_TOOL_ID)
  }
  for (const assetId of parsed.data.referenceAssetIds ?? []) {
    if (!assets.getAsset(assetId).mediaType.startsWith('image/')) {
      throw new Error(`${LAYER_ASSET_GENERATE_TOOL_ID} reference asset is not an image`)
    }
  }
}

/** 角色板参考资产只从运行冻结快照读取；缺失或损坏时按空列表处理，避免工具猜测当前文档。 */
function boardReferencesFromSnapshot(snapshot: unknown): BoardReferenceAsset[] {
  const record = recordValue(snapshot)
  if (record === null) return []
  const parsed = boardReferenceAssetsSchema.safeParse(record['boardReferenceAssets'])
  return parsed.success ? parsed.data : []
}

/** 脸部计划运行必须携带宿主冻结的参考名单；普通状态补层在名单有效时按名单授权，未声明时不受限。 */
function referenceAllowlistFromSnapshot(snapshot: unknown): {
  required: boolean
  allowlist: string[] | null
} {
  const record = recordValue(snapshot)
  if (record === null) return { required: false, allowlist: null }
  const required = record['facialPlan'] !== undefined && record['facialPlan'] !== null
  const value = record['layerStateReferenceAssetIds']
  if (!Array.isArray(value)) return { required, allowlist: null }
  if (value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    return { required, allowlist: null }
  }
  return { required, allowlist: value as string[] }
}

/** 生图请求在调用 Provider 前核对参考资产名单；声明需要名单的运行名单缺失或损坏时直接拒绝。 */
export function enforceGenerateReferenceAllowlist(
  snapshot: unknown,
  referenceAssetIds: readonly string[] | undefined
): void {
  const { required, allowlist } = referenceAllowlistFromSnapshot(snapshot)
  if (allowlist === null) {
    if (required) {
      invalidLayerAsset('asset.generate requires the frozen board reference allowlist')
    }
    return
  }
  if (referenceAssetIds === undefined) return
  const allowed = new Set(allowlist)
  const rejected = referenceAssetIds.filter((assetId) => !allowed.has(assetId))
  if (rejected.length > 0) {
    invalidLayerAsset(
      `asset.generate reference asset is not in the frozen board references: ${rejected.join(', ')}`
    )
  }
}

export function listBoardReferences(
  assets: Pick<AssetService, 'getAsset'>,
  input: BoardListInput,
  snapshot: unknown
): BoardListResult {
  const references = boardReferencesFromSnapshot(snapshot)
  const items = references
    .filter((reference) => input.role === undefined || reference.role === input.role)
    .map((reference) => {
      let width: number | null = null
      let height: number | null = null
      try {
        const asset = assets.getAsset(reference.assetId)
        width = asset.width ?? null
        height = asset.height ?? null
      } catch {
        width = null
        height = null
      }
      return {
        assetId: reference.assetId,
        role: reference.role,
        label: reference.label,
        ...(reference.expressionKey === undefined ? {} : { expressionKey: reference.expressionKey }),
        width,
        height
      }
    })
  return { schemaVersion: 'live2d-board-list/1', documentId: input.documentId, items }
}

/**
 * 参考图裁剪只登记本次运行可复用的位图资产：输出宽高可显式指定，
 * 使其能直接匹配目标新层的包围盒尺寸；来源仍绑定本次运行。
 */
export async function viewBoardReference(
  deps: Pick<LayerAgentToolDeps, 'assets'>,
  input: BoardViewInput,
  snapshot: unknown,
  context: { runId: string }
): Promise<BoardViewResult> {
  const reference = boardReferencesFromSnapshot(snapshot).find(
    (candidate) => candidate.assetId === input.assetId
  )
  if (reference === undefined) {
    throw new AppError('REQUEST_INVALID', {
      reason: `board reference is not in the frozen board references: ${input.assetId}`.slice(0, 200)
    })
  }
  const source = deps.assets.openContent(input.assetId)
  const metadata = await sharp(source.bytes, { failOn: 'error' }).metadata()
  const sourceWidth = metadata.width ?? 0
  const sourceHeight = metadata.height ?? 0
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    throw new AppError('REQUEST_INVALID', { reason: 'board reference has no dimensions' })
  }
  const region = input.region ?? [0, 0, sourceWidth, sourceHeight]
  if (
    region[0] >= region[2] ||
    region[1] >= region[3] ||
    region[2] > sourceWidth ||
    region[3] > sourceHeight
  ) {
    throw new AppError('REQUEST_INVALID', { reason: 'board view region is outside the reference image' })
  }
  const cropWidth = region[2] - region[0]
  const cropHeight = region[3] - region[1]
  const fit = Math.min(1, BOARD_VIEW_MAX_EDGE / Math.max(cropWidth, cropHeight))
  const naturalWidth = Math.max(1, Math.round(cropWidth * fit))
  const naturalHeight = Math.max(1, Math.round(cropHeight * fit))
  const width = input.width ?? naturalWidth
  const height = input.height ?? naturalHeight
  const bytes = await sharp(source.bytes, { failOn: 'error' })
    .extract({ left: region[0], top: region[1], width: cropWidth, height: cropHeight })
    .resize(width, height, { fit: 'fill' })
    .png()
    .toBuffer()
  const ingested = await deps.assets.ingestGenerated({
    bytes,
    mimeType: 'image/png',
    sourceRef: `live2d-layer-asset:${context.runId}`,
    modelRef: `live2d-board-view@${width}x${height}`
  })
  return {
    schemaVersion: 'live2d-board-view/1',
    documentId: input.documentId,
    sourceAssetId: input.assetId,
    viewAssetId: ingested.asset.id,
    width,
    height,
    sourceWidth,
    sourceHeight,
    region
  }
}

/** 摘要覆盖全部图层的索引事实，缩略图样本单独列出，调用方无需读取完整状态。 */
export function readLayerDocumentSummary(
  documents: Pick<Live2DDocumentService, 'get'>,
  input: LayerDocumentReadInput
): LayerDocumentSummary {
  const document = documents.get(input.documentId)
  if (document.kind !== 'layers') {
    throw new AppError('REQUEST_INVALID', { reason: 'document.read requires a layers document' })
  }
  const baseState = parseLayersState(document.state)
  const state = candidateLayerState(baseState, input.operations, LAYER_DOCUMENT_READ_TOOL_ID)
  const items: LayerDocumentSummaryItem[] = state.items.map((item) => ({
    id: item.id,
    name: item.name,
    role: item.role,
    bbox: [item.bbox[0], item.bbox[1], item.bbox[2], item.bbox[3]],
    visible: item.visible,
    opacity: item.opacity,
    locked: item.locked,
    hasPixelAsset: item.pixelAssetId !== undefined,
    ...(item.pixelAssetId === undefined ? {} : { pixelAssetId: item.pixelAssetId }),
    ...(item.source === undefined ? {} : { sourceKind: item.source.kind })
  }))
  return {
    schemaVersion: 'live2d-layer-summary/1',
    documentId: document.id,
    width: state.width,
    height: state.height,
    layerCount: state.items.length,
    items,
    layerStates: state.layerStates ?? [],
    samples: state.items.slice(0, 16).map((item) => ({
      layerId: item.id,
      previewAssetId: item.previewAssetId
    })),
    validation: state.validation
  }
}

/**
 * 选区只返回包围盒与覆盖率；完整 mask 字节留在资产存储中，按选区裁剪由调用方完成。
 * mask 是选区图层的本地像素，返回值同时给出图层原点与画布坐标包围盒。
 */
export async function inspectSelectionMask(
  deps: Pick<LayerAgentToolDeps, 'documents' | 'assets'>,
  input: LayerSelectionInspectInput
): Promise<LayerSelectionInspection> {
  const document = deps.documents.get(input.documentId)
  if (document.kind !== 'layers') {
    throw new AppError('REQUEST_INVALID', { reason: 'selection.inspect requires a layers document' })
  }
  const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
  }
  const layer =
    input.selectionLayerId === null
      ? null
      : (parsed.data.items.find((item) => item.id === input.selectionLayerId) ?? null)
  if (input.selectionLayerId !== null && layer === null) {
    throw new AppError('REQUEST_INVALID', {
      reason: `selection layer is not in the document: ${input.selectionLayerId}`.slice(0, 200)
    })
  }
  const asset = deps.assets.getAsset(input.maskAssetId)
  if (!asset.mediaType.startsWith('image/')) {
    throw new AppError('REQUEST_INVALID', { reason: 'selection mask must be an image asset' })
  }
  // mask 会按 RGBA 全量解码；超过画布上限的资产在读取前拒绝，避免一次检查占用数百 MB。
  if (asset.width !== null && asset.height !== null && asset.width * asset.height > MAX_MASK_PIXELS) {
    throw new AppError('REQUEST_INVALID', { reason: 'selection mask is too large' })
  }
  const { data, info } = await sharp(deps.assets.openContent(input.maskAssetId).bytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const layerWidth = layer === null ? parsed.data.width : layer.bbox[2] - layer.bbox[0]
  const layerHeight = layer === null ? parsed.data.height : layer.bbox[3] - layer.bbox[1]
  if (info.width !== layerWidth || info.height !== layerHeight) {
    throw new AppError('REQUEST_INVALID', {
      reason: `selection mask ${info.width}x${info.height} does not match the selection layer size ${layerWidth}x${layerHeight}`
    })
  }
  const originX = layer === null ? 0 : layer.bbox[0]
  const originY = layer === null ? 0 : layer.bbox[1]
  let minX = info.width
  let minY = info.height
  let maxX = -1
  let maxY = -1
  let pixelCount = 0
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const alpha = data[(y * info.width + x) * 4 + 3] ?? 0
      if (alpha === 0) continue
      pixelCount += 1
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  const empty = pixelCount === 0
  return {
    schemaVersion: 'live2d-selection-inspection/1',
    assetId: input.maskAssetId,
    space: layer === null ? 'document' : 'layer',
    layerId: input.selectionLayerId,
    width: info.width,
    height: info.height,
    origin: [originX, originY],
    bbox: empty ? null : [minX, minY, maxX + 1, maxY + 1],
    canvasBbox: empty ? null : [originX + minX, originY + minY, originX + maxX + 1, originY + maxY + 1],
    pixelCount,
    coverage: Number((pixelCount / (info.width * info.height)).toFixed(6))
  }
}

function createCropLayerTool(input: LayerAgentToolDeps): ToolHandle {
  return defineTool(
    {
      id: LAYER_CROP_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '按可选区域裁剪目标图层的原生像素或预览图，返回可查看的裁剪资产与原始尺寸；region 使用图层本地坐标，传 operations 可裁剪候选新增或替换后的图层。',
      inputSchema: layerCropInputSchema,
      outputSchema: layerCropResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_CROP_TOOL_ID, {
        validate: (state, value) => {
          const parsed = layerCropInputSchema.safeParse(value)
          if (!parsed.success) return
          const candidate = candidateLayerState(state, parsed.data.operations, LAYER_CROP_TOOL_ID)
          requireKnownLayerIds(candidate, [parsed.data.layerId], LAYER_CROP_TOOL_ID)
        }
      }),
      timeoutMs: previewTimeoutMs,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerCropResultSchema.safeParse(output)
        if (!parsed.success) return []
        return [{ assetId: parsed.data.assetId, mimeType: 'image/png' as const, label: '图层裁剪' }]
      }
    },
    async (value) => cropLayerImage(input, value)
  )
}

function createReferenceLayerTool(input: LayerAgentToolDeps): ToolHandle {
  return defineTool(
    {
      id: LAYER_REFERENCE_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '按可选区域裁剪分层用原画，返回可查看的原画参考资产与原始尺寸；只登记查看证据，不修改图层。',
      inputSchema: layerReferenceInputSchema,
      outputSchema: layerReferenceResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_REFERENCE_TOOL_ID),
      timeoutMs: previewTimeoutMs,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerReferenceResultSchema.safeParse(output)
        if (!parsed.success) return []
        return [{ assetId: parsed.data.assetId, mimeType: 'image/png' as const, label: '原画参考' }]
      }
    },
    async (value) => referenceArtImage(input, value)
  )
}

function createSplitByOcclusionTool(input: LayerAgentToolDeps): ToolHandle {
  return defineTool(
    {
      id: LAYER_SPLIT_BY_OCCLUSION_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '沿参照物图层的不透明轮廓把目标图层拆成前片（a）与后片（b）两个同画布片段，可用生成补全资产填补被遮挡侧。',
      inputSchema: layerSplitByOcclusionInputSchema,
      outputSchema: layerSplitByOcclusionResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_SPLIT_BY_OCCLUSION_TOOL_ID),
      timeoutMs: 120_000,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerSplitByOcclusionResultSchema.safeParse(output)
        if (!parsed.success) return []
        return parsed.data.fragments.map((fragment) => ({
          assetId: fragment.previewAssetId,
          mimeType: 'image/png' as const,
          label: fragment.slot === 'a' ? '遮挡前片' : '遮挡后片'
        }))
      }
    },
    async (value, context: ToolContext) => splitLayerByOcclusion(input, value, { runId: context.runId })
  )
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 切分线只从 run 冻结快照读取；模型传参中没有坐标或路径资产入口。 */
export function cutPathFromSnapshot(snapshot: unknown): Live2DLayerCutPath | null {
  const record = recordValue(snapshot)
  if (record === null) return null
  const parsed = live2dLayerCutPathSchema.safeParse(record['cutPath'])
  return parsed.success ? parsed.data : null
}

/** 路径拆分工具入口：校验冻结切分线的存在性与目标层绑定后转交宿主算子。 */
export async function splitLayerByPathFromRun(
  input: LayerAgentToolDeps,
  value: LayerSplitByPathInput,
  snapshot: unknown,
  context: { runId: string }
): Promise<LayerSplitResult> {
  const cutPath = cutPathFromSnapshot(snapshot)
  if (cutPath === null) {
    throw new AgentRuntimeError('CUT_PATH_REQUIRED', { detail: 'run has no frozen cut path' })
  }
  if (cutPath.targetLayerId !== value.layerId) {
    throw new AgentRuntimeError('CUT_PATH_TARGET_MISMATCH', {
      detail: `cut path targets ${cutPath.targetLayerId}, not ${value.layerId}`
    })
  }
  return splitLayerByPath(input, { ...value, cutPath }, context)
}

function createSplitByPathTool(input: LayerAgentToolDeps): ToolHandle {
  return defineTool(
    {
      id: LAYER_SPLIT_BY_PATH_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '按本次运行冻结的用户切分线把目标图层拆成前片（a）与后片（b）两个同画布片段；只接受 documentId 与 layerId，不接收坐标。',
      inputSchema: layerSplitByPathInputSchema,
      outputSchema: layerSplitResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_SPLIT_BY_PATH_TOOL_ID),
      timeoutMs: 120_000,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerSplitResultSchema.safeParse(output)
        if (!parsed.success) return []
        return parsed.data.fragments.map((fragment) => ({
          assetId: fragment.previewAssetId,
          mimeType: 'image/png' as const,
          label: fragment.slot === 'a' ? '前片' : '后片'
        }))
      }
    },
    async (value, context: ToolContext) =>
      splitLayerByPathFromRun(input, value, context.snapshot, { runId: context.runId })
  )
}

function createLayerOperatorToolHandles(input: LayerAgentToolDeps): readonly ToolHandle[] {
  const intersectMask = defineTool(
    {
      id: LAYER_INTERSECT_MASK_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '把用户选区 mask 映射到目标图层本地坐标并与图层像素求交，返回目标图层尺寸的 mask 资产、包围盒与越界比例。',
      inputSchema: layerIntersectMaskInputSchema,
      outputSchema: layerMaskIntersectionSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_INTERSECT_MASK_TOOL_ID),
      timeoutMs: previewTimeoutMs,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerMaskIntersectionSchema.safeParse(output)
        if (!parsed.success) return []
        return [
          {
            assetId: parsed.data.maskAssetId,
            mimeType: 'image/png',
            label: '选区交集蒙版'
          }
        ]
      }
    },
    async (value, context: ToolContext) => intersectLayerMask(input, value, { runId: context.runId })
  )

  const splitByColor = defineTool(
    {
      id: LAYER_SPLIT_BY_COLOR_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '按选区内的感知色差或亮度把目标图层拆成两个同画布片段，返回可直接用于声明式操作的像素、预览与蒙版资产。',
      inputSchema: layerSplitByColorInputSchema,
      outputSchema: layerSplitByColorResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_SPLIT_BY_COLOR_TOOL_ID),
      timeoutMs: 120_000,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerSplitByColorResultSchema.safeParse(output)
        if (!parsed.success) return []
        return parsed.data.fragments.map((fragment) => ({
          assetId: fragment.previewAssetId,
          mimeType: 'image/png' as const,
          label: `颜色片段 ${fragment.slot}`
        }))
      }
    },
    async (value, context: ToolContext) => splitLayerByColor(input, value, { runId: context.runId })
  )

  const splitByPath = createSplitByPathTool(input)

  return [intersectMask, splitByColor, splitByPath, createSplitByOcclusionTool(input)]
}

function createLayerValidateTool(input: LayerAgentToolDeps): ToolHandle {
  return defineTool(
    {
      id: LAYER_VALIDATE_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '校验声明式图层操作是否可安全应用：返回 block（锁定层、资产、切分线、未知图层等阻断项）与 warning（目标范围外、文档质量提示）；不写文档、不落候选。',
      inputSchema: layerValidateInputSchema,
      outputSchema: layerValidateResultSchema,
      sideEffect: 'read',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_VALIDATE_TOOL_ID),
      timeoutMs: readTimeoutMs,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context) => {
      const result = await input.validateProposal({
        runId: context.runId,
        snapshot: context.snapshot,
        operations: value.operations,
        ...(value.previewAssetIds === undefined ? {} : { previewAssetIds: value.previewAssetIds })
      })
      return {
        schemaVersion: 'live2d-layer-validation/1' as const,
        documentId: value.documentId,
        ok: result.ok,
        issues: result.issues
      }
    }
  )
}

function facialPlanFromSnapshot(snapshot: unknown) {
  const record = recordValue(snapshot)
  if (record === null) return null
  const parsed = facialExpressionPlanSchema.safeParse(record['facialPlan'])
  return parsed.success ? parsed.data : null
}

function facialRuntimeError(code: string, detail: string): never {
  throw new AgentRuntimeError(code, { detail })
}

/** 缺少动作元数据或配准信息的参考只作视觉参考，不产出可对齐部件。 */
function hasVerifiedExpressionMeta(
  meta: BoardExpressionReferenceMeta | null
): meta is BoardExpressionReferenceMeta & { transform: BoardExpressionTransform } {
  return meta !== null && meta.transform !== null
}

function unverifiedReferenceResult(input: {
  base: Pick<LayerFacialPrepareResult, 'schemaVersion' | 'documentId' | 'actionKey' | 'referenceAssetId'>
  state: Live2DLayerDocumentState
  meta: BoardExpressionReferenceMeta | null
}): LayerFacialPrepareResult {
  const meta = input.meta
  return {
    ...input.base,
    quality: 'reference_only',
    parts: [],
    transform: null,
    reason: meta === null ? '参考缺少动作元数据，只能作为视觉参考' : '参考缺少有效配准信息，只能作为视觉参考',
    cacheKey: facialAssetCacheKey({
      mainContentHash: meta?.mainContentHash ?? null,
      actionKey: input.base.actionKey,
      transform: null,
      maskAssetId: meta?.maskAssetId ?? null,
      baseFingerprint: facialBaseLayersFingerprint(input.state)
    })
  }
}

/** 受限的部件准备入口：宿主核验冻结归属、主图哈希、坐标与尺寸后登记本次运行合法资产。 */
export async function prepareFacialPart(
  input: Pick<LayerAgentToolDeps, 'documents' | 'assets' | 'facialConfirmation'>,
  value: LayerFacialPrepareInput,
  snapshot: unknown,
  context: { runId: string }
): Promise<LayerFacialPrepareResult> {
  const document = input.documents.get(value.documentId)
  if (document.kind !== 'layers') {
    throw new AppError('REQUEST_INVALID', { reason: 'facial.prepare requires a layers document' })
  }
  const parsedState = live2dLayerDocumentStateSchema.safeParse(document.state)
  if (!parsedState.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
  }
  const state = parsedState.data
  if (facialPlanFromSnapshot(snapshot) === null) {
    facialRuntimeError('FACIAL_PLAN_REQUIRED', 'facial.prepare requires a frozen facial expression plan')
  }
  const base = {
    schemaVersion: 'live2d-facial-prepare/1' as const,
    documentId: document.id,
    actionKey: value.actionKey,
    referenceAssetId: value.referenceAssetId
  }
  const references = boardReferencesFromSnapshot(snapshot)
  const reference = references.find(
    (candidate) => candidate.assetId === value.referenceAssetId && candidate.role === 'expression'
  )
  if (reference === undefined) {
    facialRuntimeError('FACIAL_REFERENCE_NOT_FROZEN', 'reference is not in the frozen board references')
  }
  const meta = reference.expressionMeta ?? null
  if (!hasVerifiedExpressionMeta(meta)) {
    return unverifiedReferenceResult({ base, state, meta })
  }

  if (meta.actionKey !== value.actionKey) {
    facialRuntimeError('FACIAL_REFERENCE_MISMATCH', 'reference action does not match the requested action')
  }
  if (meta.canvas.width !== state.width || meta.canvas.height !== state.height) {
    facialRuntimeError('FACIAL_REFERENCE_INVALID', 'reference canvas does not match the layer document')
  }
  const preparation = input.documents
    .listVersionDocuments(document.live2dProjectVersionId)
    .find((candidate) => candidate.kind === 'preparation')
  const boardArtAssetId = stringOfValue(preparation?.state.boardArtAssetId)
  const boardArtContentHash = stringOfValue(preparation?.state.boardArtContentHash)
  if (boardArtAssetId !== null && boardArtAssetId !== meta.mainAssetId) {
    facialRuntimeError(
      'FACIAL_REFERENCE_STALE',
      'reference main image does not match the current board main view'
    )
  }
  if (boardArtContentHash !== null && boardArtContentHash !== meta.mainContentHash) {
    facialRuntimeError(
      'FACIAL_REFERENCE_STALE',
      'reference main hash does not match the current board main view'
    )
  }
  let mainAsset
  try {
    mainAsset = input.assets.getAsset(meta.mainAssetId)
  } catch {
    facialRuntimeError('FACIAL_REFERENCE_STALE', 'reference main asset is missing')
  }
  if (mainAsset.sha256 !== meta.mainContentHash) {
    facialRuntimeError('FACIAL_REFERENCE_STALE', 'reference main hash does not match the main asset')
  }
  const confirmation = input.facialConfirmation?.(document.id, state) ?? null
  const inventory = await analyzeFacialParts({
    state,
    openContent: (assetId) => ({ bytes: input.assets.openContent(assetId).bytes }),
    confirmation
  })
  const scope = facialActionScope(value.actionKey)
  const groups = facialScopeGroups(scope)
  const stateById = new Map(state.items.map((item) => [item.id, item]))
  const hideIds: string[] = []
  for (const groupId of groups) {
    for (const layerId of facialPartGroupOf(inventory, groupId).replaceIds) {
      const item = stateById.get(layerId)
      if (item !== undefined && item.source?.kind !== 'layer_state' && !hideIds.includes(layerId)) {
        hideIds.push(layerId)
      }
    }
  }
  const cacheKey = facialAssetCacheKey({
    mainContentHash: meta.mainContentHash,
    actionKey: value.actionKey,
    transform: meta.transform,
    maskAssetId: meta.maskAssetId,
    baseFingerprint: inventory.baseFingerprint
  })
  const referenceOnly = (
    reason: string,
    transform: LayerFacialPrepareResult['transform'] = meta.transform
  ): LayerFacialPrepareResult => ({
    ...base,
    quality: 'reference_only',
    parts: [],
    transform,
    reason,
    cacheKey
  })
  if (groups.length === 0) return referenceOnly('该动作范围未明确，无法准备透明部件')
  const scopeBlocker = inventory.blockers.find(
    (blocker) =>
      blocker.groupIds.some((groupId) => groups.includes(groupId)) &&
      !(scope === 'eyes' && blocker.code === 'SHARED_EYE_LAYER')
  )
  if (scopeBlocker !== undefined) return referenceOnly(scopeBlocker.message)
  if (hideIds.length === 0) return referenceOnly('当前图层分组缺少该动作的替换层')
  const hideItems = hideIds
    .map((layerId) => stateById.get(layerId))
    .filter((item): item is Live2DLayerDocumentState['items'][number] => item !== undefined)
  const targetBbox: [number, number, number, number] = [
    Math.min(...hideItems.map((item) => item.bbox[0])),
    Math.min(...hideItems.map((item) => item.bbox[1])),
    Math.max(...hideItems.map((item) => item.bbox[2])),
    Math.max(...hideItems.map((item) => item.bbox[3]))
  ]
  const ingestPart = async (
    part: {
      bytes: Buffer
      bbox: [number, number, number, number]
      name: string
      width: number
      height: number
    },
    qualityTag: string,
    index: number
  ) => {
    const ingested = await input.assets.ingestGenerated({
      bytes: part.bytes,
      mimeType: 'image/png',
      sourceRef: `live2d-layer-asset:${context.runId}`,
      modelRef: `live2d-facial-part@${value.actionKey}@${qualityTag}@${String(index)}@${String(part.width)}x${String(part.height)}`,
      minimumDimension: 1
    })
    return {
      assetId: ingested.asset.id,
      previewAssetId: ingested.asset.id,
      bbox: part.bbox,
      width: part.width,
      height: part.height,
      name: part.name
    }
  }
  if (meta.quality.status === 'reusable' && meta.partAssetIds.length > 0) {
    const parts: LayerFacialPrepareResult['parts'] = []
    let firstFailure: string | null = null
    for (const [index, partAssetId] of meta.partAssetIds.entries()) {
      let bytes: Buffer
      try {
        bytes = input.assets.openContent(partAssetId).bytes
      } catch {
        firstFailure ??= '透明部件资产不可读取'
        continue
      }
      const checked = await prepareTransparentPart({
        bytes,
        canvas: { width: state.width, height: state.height },
        targetBbox
      })
      if (!checked.ok) {
        firstFailure ??= checked.reason
        continue
      }
      const name = facialPartNameForAction(
        value.actionKey,
        scope,
        checked.bbox,
        state.width,
        index,
        meta.partAssetIds.length
      )
      parts.push(
        await ingestPart(
          { bytes: checked.bytes, bbox: checked.bbox, name, width: checked.width, height: checked.height },
          'reusable',
          index
        )
      )
    }
    if (parts.length > 0) {
      return { ...base, quality: 'reusable', parts, transform: meta.transform, reason: null, cacheKey }
    }
    return referenceOnly(firstFailure ?? '透明部件不可用')
  }
  if (meta.quality.status === 'extractable') {
    let referenceBytes: Buffer
    try {
      referenceBytes = input.assets.openContent(value.referenceAssetId).bytes
    } catch {
      return referenceOnly('表情参考资产不可读取')
    }
    let maskBytes: Buffer | null = null
    if (meta.maskAssetId !== null) {
      try {
        maskBytes = input.assets.openContent(meta.maskAssetId).bytes
      } catch {
        return referenceOnly('表情参考蒙版不可读取')
      }
    }
    try {
      const openContent = (assetId: string) => ({ bytes: input.assets.openContent(assetId).bytes })
      const [currentComposite, hiddenBase] = await Promise.all([
        compositeDocumentRaw({ state, openContent }),
        compositeDocumentRaw({ state, openContent, excludeLayerIds: new Set(hideIds) })
      ])
      const extraction = await assessAndExtractFacialPart({
        referenceBytes,
        referenceMeta: meta,
        currentComposite,
        hiddenBase,
        actionKey: value.actionKey,
        actionScope: scope,
        targetBbox,
        maskBytes,
        baseFingerprint: inventory.baseFingerprint
      })
      if (extraction.quality !== 'extractable' || extraction.parts.length === 0) {
        return referenceOnly(extraction.reason ?? '无法从参考中提取透明部件', extraction.transform)
      }
      const parts: LayerFacialPrepareResult['parts'] = []
      for (const [index, part] of extraction.parts.entries()) {
        const name = facialPartNameForAction(
          value.actionKey,
          scope,
          part.bbox,
          state.width,
          index,
          extraction.parts.length
        )
        parts.push(
          await ingestPart(
            { bytes: part.bytes, bbox: part.bbox, name, width: part.width, height: part.height },
            'extracted',
            index
          )
        )
      }
      return {
        ...base,
        quality: 'extractable',
        parts,
        transform: extraction.transform,
        reason: null,
        cacheKey: extraction.cacheKey
      }
    } catch {
      return referenceOnly('无法从参考中提取透明部件')
    }
  }
  return referenceOnly(meta.quality.reason ?? '参考仅作视觉参考')
}

function stringOfValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function enforcePreparedFacialPartGuard(input: LayerAgentToolDeps, value: unknown, runId: string): void {
  if (value === null || typeof value !== 'object') return
  const actionKey = (value as { actionKey?: unknown }).actionKey
  if (typeof actionKey !== 'string' || actionKey.length === 0) return
  if (input.hasPreparedFacialPart?.({ runId, actionKey }) === true) {
    throw new AgentRuntimeError('FACIAL_PART_ALREADY_PREPARED', {
      detail: `prepared facial parts already exist for ${actionKey}; reuse them instead of generating`
    })
  }
}

function enforceFacialGenerateGuard(
  input: LayerAgentToolDeps,
  value: LayerAssetGenerateInput,
  context: ToolContext
): void {
  const plan = facialPlanFromSnapshot(context.snapshot)
  if (plan === null) return
  if (value.actionKey === undefined) {
    throw new AgentRuntimeError('FACIAL_ACTION_KEY_REQUIRED', {
      detail: 'asset.generate requires actionKey in facial plan mode'
    })
  }
  const item = plan.items.find((candidate) => candidate.actionKey === value.actionKey)
  if (item === undefined || item.progress !== 'pending') {
    throw new AgentRuntimeError('FACIAL_ACTION_NOT_PENDING', {
      detail: `action is not pending in the frozen facial plan: ${value.actionKey}`
    })
  }
  if (input.hasPreparedFacialPart?.({ runId: context.runId, actionKey: value.actionKey }) === true) {
    throw new AgentRuntimeError('FACIAL_PART_ALREADY_PREPARED', {
      detail: `prepared facial parts already exist for ${value.actionKey}; reuse them instead of generating`
    })
  }
}

/**
 * 图层助手的宿主工具：读取与选区检查只读，预览只登记内容寻址的对比图，
 * 新像素生成属于外部副作用因此每次都需要审批。任何工具都不写图层文档；
 * 候选写入只发生在运行收尾阶段，由编辑运行服务统一记录。
 */
export function createLayerAgentToolHandles(input: LayerAgentToolDeps): readonly ToolHandle[] {
  const readDocument = defineTool(
    {
      id: LAYER_DOCUMENT_READ_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '读取当前图层文档的图层索引、包围盒、锁定与可见性摘要，以及少量缩略图引用；传 operations 可查看套用候选操作后的候选状态。',
      inputSchema: layerDocumentReadInputSchema,
      outputSchema: layerDocumentSummarySchema,
      sideEffect: 'read',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_DOCUMENT_READ_TOOL_ID),
      timeoutMs: readTimeoutMs,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value) => readLayerDocumentSummary(input.documents, value)
  )

  const inspectSelection = defineTool(
    {
      id: LAYER_SELECTION_INSPECT_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description: '检查选区 mask 的尺寸、包围盒与覆盖率；selectionLayerId 为空时 mask 使用文档坐标。',
      inputSchema: layerSelectionInspectInputSchema,
      outputSchema: layerSelectionInspectionSchema,
      sideEffect: 'read',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_SELECTION_INSPECT_TOOL_ID),
      timeoutMs: inspectTimeoutMs,
      maxOutputBytes: INSPECT_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value) => inspectSelectionMask(input, value)
  )

  const locateLayer = defineTool(
    {
      id: LAYER_LOCATE_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '在原画上叠加目标图层包围盒与选区遮罩，返回合成图以及选区落在目标层内外的比例；mask 是 selectionLayerId 图层的本地坐标，传 operations 可定位候选新增或移动后的图层。',
      inputSchema: layerLocateInputSchema,
      outputSchema: layerLocateResultSchema,
      // 只登记一张证据图，不改文档；与预览同属候选类副作用。
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_LOCATE_TOOL_ID, {
        validate: (state, value) => {
          const parsed = layerLocateInputSchema.safeParse(value)
          if (!parsed.success || parsed.data.layerIds === undefined) return
          const candidate = candidateLayerState(state, parsed.data.operations, LAYER_LOCATE_TOOL_ID)
          requireKnownLayerIds(candidate, parsed.data.layerIds, LAYER_LOCATE_TOOL_ID)
        }
      }),
      timeoutMs: previewTimeoutMs,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerLocateResultSchema.safeParse(output)
        if (!parsed.success || parsed.data.overlayAssetId === null) return []
        return [
          {
            assetId: parsed.data.overlayAssetId,
            mimeType: 'image/png',
            label: '选区在原画上的位置'
          }
        ]
      }
    },
    async (value) => locateLayerOnArtwork(input, value)
  )

  const previewLayer = defineTool(
    {
      id: LAYER_PREVIEW_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '按声明式操作渲染修改前后的合成预览并登记为内容寻址资产，同时输出替换像素或新增图层的独立图层预览，便于核对合成后不可见的拆分结果。',
      inputSchema: layerPreviewInputSchema,
      outputSchema: layerPreviewResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_PREVIEW_TOOL_ID),
      timeoutMs: previewTimeoutMs,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      // 预览的价值就在像素本身：不声明这两张图，自检只能对着操作 JSON 猜。
      mediaOutputs: (output) => {
        const parsed = layerPreviewResultSchema.safeParse(output)
        if (!parsed.success) return []
        return [
          { assetId: parsed.data.beforeAssetId, mimeType: 'image/png', label: '修改前' },
          { assetId: parsed.data.afterAssetId, mimeType: 'image/png', label: '修改后' },
          ...(parsed.data.layerPreviews ?? []).map((preview) => ({
            assetId: preview.assetId,
            mimeType: 'image/png' as const,
            label: `图层 ${preview.layerId}`
          }))
        ]
      }
    },
    async (value) => {
      const document = input.documents.get(value.documentId)
      if (document.kind !== 'layers') {
        throw new AppError('REQUEST_INVALID', { reason: 'layer.preview requires a layers document' })
      }
      const state = parseLayersState(document.state)
      if (value.operations !== undefined && value.operations.length > 0) {
        validatePreviewOperations(input.assets, state, value.operations)
      }
      const rendered = await input.previews.render({
        documentId: document.id,
        state,
        operations: value.operations ?? null,
        activeLayerStateId: value.activeLayerStateId ?? null
      })
      return {
        schemaVersion: 'live2d-layer-preview/1' as const,
        documentId: document.id,
        beforeAssetId: rendered.beforeAssetId,
        afterAssetId: rendered.afterAssetId,
        width: rendered.width,
        height: rendered.height,
        ...(rendered.layerPreviews.length === 0 ? {} : { layerPreviews: rendered.layerPreviews })
      }
    }
  )

  const generateAsset = defineTool(
    {
      id: LAYER_ASSET_GENERATE_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description: '为局部修补生成新的像素资产；外部生成需要用户逐次批准。',
      inputSchema: layerAssetGenerateInputSchema,
      outputSchema: layerGeneratedAssetSchema,
      sideEffect: 'external',
      approval: 'always',
      capabilities: ['network'],
      scope: layersDocumentScope(input.documents, LAYER_ASSET_GENERATE_TOOL_ID, {
        validate: (state, value, context) => {
          validateGenerateInput(input.assets, state, value)
          if (context !== undefined) enforcePreparedFacialPartGuard(input, value, context.run.id)
        }
      }),
      timeoutMs: GENERATE_TIMEOUT_MS,
      maxOutputBytes: GENERATE_MAX_OUTPUT_BYTES,
      concurrency: 'exclusive',
      // 生成结果落在资产库后才回传；资产元数据缺失或类型不是位图时静默跳过。
      mediaOutputs: (output) => {
        const parsed = layerGeneratedAssetSchema.safeParse(output)
        if (!parsed.success) return []
        try {
          const asset = input.assets.getAsset(parsed.data.assetId)
          const mimeType = imageMimeTypeOf(asset.mediaType)
          return mimeType ? [{ assetId: asset.id, mimeType, label: '生成的像素' }] : []
        } catch {
          return []
        }
      }
    },
    async (value, context) => {
      enforceGenerateReferenceAllowlist(context.snapshot, value.referenceAssetIds)
      enforceFacialGenerateGuard(input, value, context)
      return input.generateAsset(value, { runId: context.runId, signal: context.signal })
    }
  )

  const boardList = defineTool(
    {
      id: BOARD_LIST_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description: '列出本次运行冻结的角色板只读参考资产，可按 role 过滤；返回资产 id、文案与尺寸。',
      inputSchema: boardListInputSchema,
      outputSchema: boardListResultSchema,
      sideEffect: 'read',
      approval: 'never',
      scope: layersDocumentScope(input.documents, BOARD_LIST_TOOL_ID),
      timeoutMs: readTimeoutMs,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context: ToolContext) => listBoardReferences(input.assets, value, context.snapshot)
  )

  const boardView = defineTool(
    {
      id: BOARD_VIEW_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '裁剪查看本次运行冻结的角色板参考资产并登记为本次运行可用的位图资产；可指定输出宽高以匹配新层包围盒。',
      inputSchema: boardViewInputSchema,
      outputSchema: boardViewResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, BOARD_VIEW_TOOL_ID),
      timeoutMs: previewTimeoutMs,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = boardViewResultSchema.safeParse(output)
        if (!parsed.success) return []
        return [{ assetId: parsed.data.viewAssetId, mimeType: 'image/png' as const, label: '角色板参考' }]
      }
    },
    async (value, context: ToolContext) =>
      viewBoardReference(input, value, context.snapshot, { runId: context.runId })
  )

  const facialPrepare = defineTool(
    {
      id: LAYER_FACIAL_PREPARE_TOOL_ID,
      version: LIVE2D_LAYER_AGENT_TOOL_VERSION,
      description:
        '校验本次运行冻结的表情参考并准备可直接用于新图层的透明部件资产：合格的透明部件直接复用，同画布整脸参考可尝试提取线稿；不合格时返回仅作参考的原因。',
      inputSchema: layerFacialPrepareInputSchema,
      outputSchema: layerFacialPrepareResultSchema,
      sideEffect: 'proposal',
      approval: 'never',
      scope: layersDocumentScope(input.documents, LAYER_FACIAL_PREPARE_TOOL_ID),
      timeoutMs: 120_000,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe',
      mediaOutputs: (output) => {
        const parsed = layerFacialPrepareResultSchema.safeParse(output)
        if (!parsed.success) return []
        return parsed.data.parts.map((part) => ({
          assetId: part.previewAssetId,
          mimeType: 'image/png' as const,
          label: part.name
        }))
      }
    },
    async (value, context: ToolContext) =>
      prepareFacialPart(input, value, context.snapshot, { runId: context.runId })
  )

  return [
    readDocument,
    inspectSelection,
    locateLayer,
    previewLayer,
    generateAsset,
    createCropLayerTool(input),
    createReferenceLayerTool(input),
    ...createLayerOperatorToolHandles(input),
    createLayerValidateTool(input),
    boardList,
    boardView,
    facialPrepare
  ]
}

/**
 * asset.generate 的宿主实现：在共享运行的工具执行内解析图像 Provider，
 * 把参考资产作为只读输入送出，生成结果只有入库成资产后才会交给模型。
 */
/** 小尺寸图层贴片不能直接作为生图尺寸：选最接近形态的 Provider 支持尺寸，生成后再缩放到目标尺寸。 */
function supportedImageSizeFor(width: number, height: number, sizes: readonly string[]): string {
  const exact = `${width}x${height}`
  if (sizes.includes(exact)) return exact
  const candidates = sizes.flatMap((size) => {
    const match = /^(\d{2,5})x(\d{2,5})$/.exec(size)
    if (match === null) return []
    return [{ size, width: Number(match[1]), height: Number(match[2]) }]
  })
  if (candidates.length === 0) {
    return sizes.find((size) => /^\d+(?:\.\d+)?K$/i.test(size)) ?? sizes[0] ?? exact
  }
  const aspect = width / height
  return [...candidates].sort((left, right) => {
    const leftDiff = Math.abs(left.width / left.height - aspect)
    const rightDiff = Math.abs(right.width / right.height - aspect)
    if (leftDiff !== rightDiff) return leftDiff - rightDiff
    return left.width * left.height - right.width * right.height
  })[0]!.size
}

export function createLayerAssetGenerateCallback(
  input: LayerAssetGenerateCallbackDeps
): LayerAssetGenerateCallback {
  return async (value, context) => {
    if (context.signal.aborted) throw new Error('aborted')
    const selection = requireImageSelection(input.connections)
    const image = selection.capabilities.image
    if (!image) throw new AppError('PROVIDER_CAPABILITY_UNSUPPORTED', { capability: 'image' })
    const provider = await input.registry.image(selection.providerConnectionId, selection)
    const referenceImages = (value.referenceAssetIds ?? []).map((assetId) => {
      const reference = input.assets.openContent(assetId)
      return { mimeType: reference.asset.mediaType, data: reference.bytes, role: 'reference' as const }
    })
    const result = await generateValidatedImages({
      provider,
      request: {
        prompt: value.prompt,
        referenceImages,
        count: 1,
        size: supportedImageSizeFor(value.width, value.height, image.sizes)
      },
      context: { requestId: context.runId, signal: context.signal }
    })
    const generated = result.images[0]
    if (!generated) {
      throw new AppError('PROVIDER_INVALID_RESPONSE', { reason: 'image provider returned no image' })
    }
    const bytes = await sharp(generated.data, { failOn: 'error' })
      .resize(value.width, value.height, { fit: 'fill' })
      .png()
      .toBuffer()
    const ingested = await input.assets.ingestGenerated({
      bytes,
      mimeType: 'image/png',
      sourceRef: `live2d-layer-asset:${context.runId}`,
      modelRef: result.model
    })
    return {
      schemaVersion: 'live2d-layer-generated-asset/1',
      assetId: ingested.asset.id,
      width: ingested.asset.width ?? value.width,
      height: ingested.asset.height ?? value.height,
      providerVersion: result.model
    }
  }
}
