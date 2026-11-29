import type Database from 'better-sqlite3'
import {
  applyLayerOperations,
  layerOperationsSchema,
  live2dLayerDocumentStateSchema,
  validateLayerOperations,
  type LayerOperation,
  type LayerOperationActor,
  type LayerOperationBlocker,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AppError, zodErrorDetails } from '../../errors'

const REQUEST_REASON_LIMIT = 200

/** 资产只读查询：返回 null 表示资产未注册，media type 决定它能否作为图层像素。 */
export interface LayerOperationAssetFacts {
  mediaType: string
}

export type LayerOperationAssetLookup = (assetId: string) => LayerOperationAssetFacts | null

export interface ApplyLayerOperationBatchInput {
  storedState: unknown
  operations: unknown
  actor?: LayerOperationActor
  lookupAsset: LayerOperationAssetLookup
}

/** 已注册资产的事实来自 assets 表，不缓存，避免批次内资产删除后仍被接受。 */
export function createLayerOperationAssetLookup(db: Database.Database): LayerOperationAssetLookup {
  const statement = db.prepare('select media_type from assets where id = ?')
  return (assetId) => {
    const row = statement.get(assetId) as { media_type?: unknown } | undefined
    if (row === undefined || typeof row.media_type !== 'string') return null
    return { mediaType: row.media_type }
  }
}

/** 纯测试与不读取数据库的调用方用已知 id 集合声明资产，全部视为 PNG 图像。 */
export function createKnownImageAssetLookup(assetIds: Iterable<string>): LayerOperationAssetLookup {
  const known = new Set(assetIds)
  return (assetId) => (known.has(assetId) ? { mediaType: 'image/png' } : null)
}

function referencedAssetIds(operations: readonly LayerOperation[]): string[] {
  const assetIds: string[] = []
  for (const operation of operations) {
    if (operation.type === 'replace_layer_pixels') {
      assetIds.push(operation.assetId)
    } else if (operation.type === 'set_selection_result') {
      if (operation.maskAssetId !== null) assetIds.push(operation.maskAssetId)
    } else if (operation.type === 'add_layer') {
      assetIds.push(operation.layer.previewAssetId)
      if (operation.layer.pixelAssetId !== undefined) assetIds.push(operation.layer.pixelAssetId)
      if (operation.layer.selectionMaskAssetId !== undefined) {
        if (operation.layer.selectionMaskAssetId !== null) {
          assetIds.push(operation.layer.selectionMaskAssetId)
        }
      }
    }
  }
  return [...new Set(assetIds)]
}

function requireRegisteredImageAssets(
  operations: readonly LayerOperation[],
  lookupAsset: LayerOperationAssetLookup
): void {
  for (const assetId of referencedAssetIds(operations)) {
    const facts = lookupAsset(assetId)
    if (facts === null || !facts.mediaType.startsWith('image/')) {
      throw new AppError('REQUEST_INVALID', {
        reason: `layer operation asset is not a registered image: ${assetId}`.slice(0, REQUEST_REASON_LIMIT)
      })
    }
  }
}

function describeBlocker(blocker: LayerOperationBlocker | undefined): string {
  if (blocker === undefined) return 'layer operations rejected'
  const target = blocker.layerId === undefined ? '' : ` ${blocker.layerId}`
  return `${blocker.code}${target}: ${blocker.message}`.slice(0, REQUEST_REASON_LIMIT)
}

/**
 * 批次入口先解析存储文档和操作，再核对引用资产，最后按 actor 规则应用。
 * 文档状态与操作都来自不可信输入，任何不匹配都收敛为 REQUEST_INVALID。
 */
export function applyLayerOperationBatch(input: ApplyLayerOperationBatchInput): Live2DLayerDocumentState {
  const state = live2dLayerDocumentStateSchema.safeParse(input.storedState)
  if (!state.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'stored layer document state is invalid' })
  }
  const operations = layerOperationsSchema.safeParse(input.operations)
  if (!operations.success) {
    throw new AppError(
      'REQUEST_INVALID',
      zodErrorDetails(operations.error) ?? { reason: 'invalid layer operations' }
    )
  }
  requireRegisteredImageAssets(operations.data, input.lookupAsset)
  const actor = input.actor ?? 'user'
  const validation = validateLayerOperations(state.data, operations.data, { actor })
  if (!validation.valid) {
    throw new AppError('REQUEST_INVALID', { reason: describeBlocker(validation.blockers[0]) })
  }
  return applyLayerOperations(state.data, operations.data, { actor })
}
