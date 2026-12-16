import type Database from 'better-sqlite3'
import {
  applyLayerOperations,
  layerOperationsSchema,
  live2dLayerDocumentStateSchema,
  validateLayerOperations,
  type LayerOperation,
  type LayerOperationActor,
  type LayerOperationBlocker,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AppError, zodErrorDetails } from '../../../platform/errors'

const REQUEST_REASON_LIMIT = 200

const PNG_MEDIA_TYPE = 'image/png'

const AI_LAYER_ASSET_PREFIX = 'live2d-layer-asset:'

const AI_PREVIEW_ASSET_PREFIX = 'live2d-layer-preview:'

const SANDBOX_ASSET_PREFIX = 'sandbox:'

/** 资产只读查询：返回 null 表示资产未注册；尺寸与来源用于拒绝不合规的图层像素引用。 */
export interface LayerOperationAssetFacts {
  mediaType: string
  width: number | null
  height: number | null
  sourceRef: string | null
}

export interface KnownLayerImageAsset {
  id: string
  mediaType?: string
  width?: number | null
  height?: number | null
  sourceRef?: string | null
}

export type LayerOperationAssetLookup = (assetId: string) => LayerOperationAssetFacts | null

/** 生成资产记录的是执行生成的运行；协调者运行需要把自身与子运行一并视为等价来源。 */
export interface LayerOperationRunScope {
  id: string
  /** 协调者自身或其后代的 run id；asset.generate 在子运行中执行时写入子运行 id。 */
  assetRunIds?: readonly string[]
  /** 本 run 子树实际产生过的沙箱运行 id；沙箱产物的 provenance 为 sandbox:<id>。 */
  sandboxRunIds?: readonly string[]
}

export interface ApplyLayerOperationBatchInput {
  storedState: unknown
  operations: unknown
  actor?: LayerOperationActor
  run?: LayerOperationRunScope
  lookupAsset: LayerOperationAssetLookup
}

function invalid(reason: string): AppError {
  return new AppError('REQUEST_INVALID', { reason: reason.slice(0, REQUEST_REASON_LIMIT) })
}

/** 最新一条 provenance 决定资产来源；同一内容多次入库时仍保留最新调用写入的来源。 */
export function createLayerOperationAssetLookup(db: Database.Database): LayerOperationAssetLookup {
  const statement = db.prepare(
    `select a.media_type, a.width, a.height,
       (select p.source_ref from asset_provenance p
        where p.asset_id = a.id
        order by p.created_at desc, p.id desc
        limit 1) as source_ref
     from assets a where a.id = ?`
  )
  return (assetId) => {
    const row = statement.get(assetId) as
      | {
          media_type?: unknown
          width?: unknown
          height?: unknown
          source_ref?: unknown
        }
      | undefined
    if (row === undefined || typeof row.media_type !== 'string') return null
    return {
      mediaType: row.media_type,
      width: typeof row.width === 'number' ? row.width : null,
      height: typeof row.height === 'number' ? row.height : null,
      sourceRef: typeof row.source_ref === 'string' ? row.source_ref : null
    }
  }
}

/** 纯测试用已知 id 声明资产；缺省尺寸为 null，仍可作为来源校验对象。 */
export function createKnownImageAssetLookup(
  assets: Iterable<string | KnownLayerImageAsset>
): LayerOperationAssetLookup {
  const known = new Map<string, LayerOperationAssetFacts>()
  for (const asset of assets) {
    if (typeof asset === 'string') {
      known.set(asset, { mediaType: PNG_MEDIA_TYPE, width: null, height: null, sourceRef: null })
      continue
    }
    known.set(asset.id, {
      mediaType: asset.mediaType ?? PNG_MEDIA_TYPE,
      width: asset.width ?? null,
      height: asset.height ?? null,
      sourceRef: asset.sourceRef ?? null
    })
  }
  return (assetId) => known.get(assetId) ?? null
}

function documentAssetIds(state: Live2DLayerDocumentState): Set<string> {
  const ids = new Set<string>()
  for (const item of state.items) {
    ids.add(item.previewAssetId)
    if (item.pixelAssetId !== undefined) ids.add(item.pixelAssetId)
    if (item.selectionMaskAssetId !== undefined && item.selectionMaskAssetId !== null) {
      ids.add(item.selectionMaskAssetId)
    }
  }
  return ids
}

function layerSize(item: Live2DLayerDocumentItem): { width: number; height: number } {
  return { width: item.bbox[2] - item.bbox[0], height: item.bbox[3] - item.bbox[1] }
}

function factsOf(
  assetId: string,
  lookupAsset: LayerOperationAssetLookup,
  expectPng: boolean
): LayerOperationAssetFacts {
  const facts = lookupAsset(assetId)
  if (facts === null) throw invalid(`layer operation asset is not registered: ${assetId}`)
  if (expectPng && facts.mediaType !== PNG_MEDIA_TYPE) {
    throw invalid(`layer operation asset must be image/png: ${assetId}`)
  }
  return facts
}

function requireExactDimensions(
  assetId: string,
  facts: LayerOperationAssetFacts,
  width: number,
  height: number,
  purpose: string
): void {
  if (facts.width !== width || facts.height !== height) {
    throw invalid(
      `layer operation ${purpose} asset ${assetId} is ${facts.width ?? '?'}x${facts.height ?? '?'}, expected ${width}x${height}`
    )
  }
}

function isRunGenerated(facts: LayerOperationAssetFacts, run: LayerOperationRunScope): boolean {
  if (facts.sourceRef === null) return false
  const runIds = new Set([run.id, ...(run.assetRunIds ?? [])])
  for (const runId of runIds) {
    if (facts.sourceRef === `${AI_LAYER_ASSET_PREFIX}${runId}`) return true
  }
  for (const sandboxRunId of run.sandboxRunIds ?? []) {
    if (facts.sourceRef === `${SANDBOX_ASSET_PREFIX}${sandboxRunId}`) return true
  }
  return false
}

/** AI 只能引用基底已登记资产或本次运行生成的新资产；其它文档的预览与普通上传都不可用。 */
function requireAiAssetReference(
  assetId: string,
  facts: LayerOperationAssetFacts,
  baseAssetIds: ReadonlySet<string>,
  run: LayerOperationRunScope | undefined
): void {
  if (baseAssetIds.has(assetId)) return
  if (run !== undefined && isRunGenerated(facts, run)) return
  throw invalid(`AI layer operation asset was not generated by this run or the frozen base: ${assetId}`)
}

/** 选区 mask 只能来自用户上传；AI 生成或沙箱产物都不能冒充用户选区。 */
function requireUserSelectionAsset(
  assetId: string,
  facts: LayerOperationAssetFacts,
  actor: LayerOperationActor
): void {
  if (actor !== 'ai') return
  if (facts.sourceRef !== null) {
    throw invalid(`AI selection mask must be user-provided: ${assetId}`)
  }
}

function validateReplacePixels(
  operation: Extract<LayerOperation, { type: 'replace_layer_pixels' }>,
  state: Live2DLayerDocumentState,
  baseAssetIds: ReadonlySet<string>,
  context: {
    actor: LayerOperationActor
    run?: LayerOperationRunScope
    lookupAsset: LayerOperationAssetLookup
  }
): void {
  const target = state.items.find((item) => item.id === operation.layerId)
  const facts = factsOf(operation.assetId, context.lookupAsset, true)
  requireExactDimensions(operation.assetId, facts, operation.width, operation.height, 'pixel')
  if (target !== undefined) {
    const size = layerSize(target)
    requireExactDimensions(operation.assetId, facts, size.width, size.height, 'pixel')
  }
  if (operation.previewAssetId !== undefined) {
    const previewFacts = factsOf(operation.previewAssetId, context.lookupAsset, true)
    if (target !== undefined) {
      const size = layerSize(target)
      requireExactDimensions(operation.previewAssetId, previewFacts, size.width, size.height, 'preview')
    }
    if (context.actor === 'ai') {
      requireAiAssetReference(operation.previewAssetId, previewFacts, baseAssetIds, context.run)
    }
  }
  if (context.actor === 'ai') {
    requireAiAssetReference(operation.assetId, facts, baseAssetIds, context.run)
  }
}

function validateSelectionResult(
  operation: Extract<LayerOperation, { type: 'set_selection_result' }>,
  state: Live2DLayerDocumentState,
  context: { actor: LayerOperationActor; lookupAsset: LayerOperationAssetLookup }
): void {
  if (operation.maskAssetId === null) return
  const facts = factsOf(operation.maskAssetId, context.lookupAsset, true)
  const target = state.items.find((item) => item.id === operation.layerId)
  if (target !== undefined) {
    const size = layerSize(target)
    requireExactDimensions(operation.maskAssetId, facts, size.width, size.height, 'selection')
  }
  requireUserSelectionAsset(operation.maskAssetId, facts, context.actor)
}

function validateAddLayer(
  layer: Live2DLayerDocumentItem,
  baseAssetIds: ReadonlySet<string>,
  context: {
    actor: LayerOperationActor
    run?: LayerOperationRunScope
    lookupAsset: LayerOperationAssetLookup
  }
): void {
  const size = layerSize(layer)
  const previewFacts = factsOf(layer.previewAssetId, context.lookupAsset, true)
  requireExactDimensions(layer.previewAssetId, previewFacts, size.width, size.height, 'preview')
  if (layer.pixelAssetId !== undefined) {
    const pixelFacts = factsOf(layer.pixelAssetId, context.lookupAsset, true)
    requireExactDimensions(layer.pixelAssetId, pixelFacts, size.width, size.height, 'pixel')
    if (context.actor === 'ai') {
      requireAiAssetReference(layer.pixelAssetId, pixelFacts, baseAssetIds, context.run)
    }
  }
  if (layer.selectionMaskAssetId !== undefined && layer.selectionMaskAssetId !== null) {
    const maskFacts = factsOf(layer.selectionMaskAssetId, context.lookupAsset, true)
    requireExactDimensions(layer.selectionMaskAssetId, maskFacts, size.width, size.height, 'selection')
    requireUserSelectionAsset(layer.selectionMaskAssetId, maskFacts, context.actor)
  }
  if (context.actor === 'ai') {
    requireAiAssetReference(layer.previewAssetId, previewFacts, baseAssetIds, context.run)
  }
}

function validateReferencedAssets(
  operations: readonly LayerOperation[],
  state: Live2DLayerDocumentState,
  context: {
    actor: LayerOperationActor
    run?: LayerOperationRunScope
    lookupAsset: LayerOperationAssetLookup
  }
): void {
  const baseAssetIds = documentAssetIds(state)
  for (const operation of operations) {
    if (operation.type === 'replace_layer_pixels') {
      validateReplacePixels(operation, state, baseAssetIds, context)
    } else if (operation.type === 'set_selection_result') {
      validateSelectionResult(operation, state, context)
    } else if (operation.type === 'add_layer') {
      validateAddLayer(operation.layer, baseAssetIds, context)
    }
  }
}

/**
 * 提案证据只接受本次预览工具为同一文档登记的合成图，或沙箱在本轮生成的产物；
 * 用户上传或其它文档的预览不能冒充运行证据。
 */
export function validateLayerEvidenceAssets(
  assetIds: readonly string[],
  lookupAsset: LayerOperationAssetLookup,
  scope: { documentId: string; run?: LayerOperationRunScope }
): void {
  for (const assetId of assetIds) {
    const facts = factsOf(assetId, lookupAsset, true)
    const source = facts.sourceRef
    const previewVerified = source === `${AI_PREVIEW_ASSET_PREFIX}${scope.documentId}`
    const sandboxVerified =
      source !== null &&
      source.startsWith(SANDBOX_ASSET_PREFIX) &&
      scope.run !== undefined &&
      isRunGenerated(facts, scope.run)
    const runGenerated = scope.run !== undefined && isRunGenerated(facts, scope.run)
    if (!previewVerified && !sandboxVerified && !runGenerated) {
      throw invalid(`AI layer evidence asset is not verified for this run: ${assetId}`)
    }
  }
}

function describeBlocker(blocker: LayerOperationBlocker | undefined): string {
  if (blocker === undefined) return 'layer operations rejected'
  const target = blocker.layerId === undefined ? '' : ` ${blocker.layerId}`
  return `${blocker.code}${target}: ${blocker.message}`.slice(0, REQUEST_REASON_LIMIT)
}

/**
 * 批次入口先解析存储文档和操作，再核对引用资产的类型、尺寸与来源，最后按 actor 规则应用。
 * 文档状态与操作都来自不可信输入，任何不匹配都收敛为 REQUEST_INVALID。
 */
export function applyLayerOperationBatch(input: ApplyLayerOperationBatchInput): Live2DLayerDocumentState {
  const state = live2dLayerDocumentStateSchema.safeParse(input.storedState)
  if (!state.success) {
    throw invalid('stored layer document state is invalid')
  }
  const operations = layerOperationsSchema.safeParse(input.operations)
  if (!operations.success) {
    throw new AppError(
      'REQUEST_INVALID',
      zodErrorDetails(operations.error) ?? { reason: 'invalid layer operations' }
    )
  }
  const actor = input.actor ?? 'user'
  validateReferencedAssets(operations.data, state.data, {
    actor,
    ...(input.run === undefined ? {} : { run: input.run }),
    lookupAsset: input.lookupAsset
  })
  const validation = validateLayerOperations(state.data, operations.data, { actor })
  if (!validation.valid) {
    throw invalid(describeBlocker(validation.blockers[0]))
  }
  return applyLayerOperations(state.data, operations.data, { actor })
}
