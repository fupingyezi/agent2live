import {
  RigDocumentError,
  assertRigReadyForBuild,
  createLive2DRigDocumentState,
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  markRigBound,
  validateRigDocument,
  type Live2DDocumentDto,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DRigDocumentState,
  type Live2DRigDocumentValidation
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { Live2DDocumentService } from '../documents'

const HASH_PATTERN = /^[0-9a-f]{64}$/

export interface VersionRigDocumentView {
  rigDocument: Live2DDocumentDto
  state: Live2DRigDocumentState
  layerDocument: Live2DDocumentDto
  layerState: Live2DLayerDocumentState | null
  layerItems: Live2DLayerDocumentItem[] | null
}

export interface RigBuildReadiness {
  projectVersionId: string
  rigDocumentId: string
  rigContentHash: string
  layerContentHash: string
  state: Live2DRigDocumentState
}

/**
 * schema 写入前的绑定文档只保存过依赖字段；归一化保留这些依赖，
 * 其余结构从空文档建立，避免把旧编辑历史误当成有效的绑定内容。
 */
function legacyRigDocumentState(raw: Record<string, unknown>): Live2DRigDocumentState {
  const base = createLive2DRigDocumentState()
  return {
    ...base,
    needsRebind: typeof raw.needsRebind === 'boolean' ? raw.needsRebind : base.needsRebind,
    sourceLayerContentHash:
      typeof raw.sourceLayerContentHash === 'string' && HASH_PATTERN.test(raw.sourceLayerContentHash)
        ? raw.sourceLayerContentHash
        : null,
    binderStateAssetId: typeof raw.binderStateAssetId === 'string' ? raw.binderStateAssetId : null
  }
}

function parseRigDocumentState(raw: Record<string, unknown>): Live2DRigDocumentState {
  if (!Object.hasOwn(raw, 'schema')) return legacyRigDocumentState(raw)
  const parsed = live2dRigDocumentStateSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError('SYS_INTERNAL', { reason: 'rig document state is malformed' })
  }
  return parsed.data
}

/** 读取绑定文档时同时解析当前图层条目，使图层引用检查始终基于同一快照。 */
export function readVersionRigDocument(
  documents: Live2DDocumentService,
  projectVersionId: string
): VersionRigDocumentView {
  const rows = documents.listVersionDocuments(projectVersionId)
  const rigDocument = rows.find((row) => row.kind === 'rig')
  const layerDocument = rows.find((row) => row.kind === 'layers')
  if (!rigDocument || !layerDocument) {
    throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dDocument' })
  }
  const parsedLayers = live2dLayerDocumentStateSchema.safeParse(layerDocument.state)
  const layerState = parsedLayers.success ? parsedLayers.data : null
  const layerItems = layerState === null ? null : layerState.items
  const state = parseRigDocumentState(rigDocument.state)
  return {
    rigDocument,
    state: { ...state, validation: validateRigDocument(state, layerItems) },
    layerDocument,
    layerState,
    layerItems
  }
}

/** 返回按当前图层内容重新计算的验证结论，不把旧结论写回文档。 */
export function validateVersionRigDocument(
  documents: Live2DDocumentService,
  projectVersionId: string
): Live2DRigDocumentValidation {
  return readVersionRigDocument(documents, projectVersionId).state.validation
}

/** 绑定写入记录当前图层内容 hash，并通过普通文档补丁保留 undo/redo 与失效通知。 */
export function markVersionRigBound(
  documents: Live2DDocumentService,
  projectVersionId: string,
  ids: RequestIds
): Live2DDocumentDto {
  const view = readVersionRigDocument(documents, projectVersionId)
  const bound = markRigBound(view.state, view.layerDocument.contentHash)
  const state: Live2DRigDocumentState = {
    ...bound,
    validation: validateRigDocument(bound, view.layerItems)
  }
  return documents.patch(view.rigDocument.id, { state }, view.rigDocument.rowVersion, ids)
}

/**
 * 构建入口沿用现有错误码：已有合法图层 hash 的重绑或错配转为
 * LIVE2D_RIG_REBIND_REQUIRED，缺少绑定记录与结构验证失败转为请求无效。
 */
function buildReadinessError(error: RigDocumentError, projectVersionId: string): AppError {
  const actual = error.details.actualLayerContentHash
  const expected = error.details.expectedLayerContentHash
  if (
    (error.code === 'RIG_REBIND_REQUIRED' || error.code === 'RIG_LAYER_MISMATCH') &&
    typeof actual === 'string' &&
    HASH_PATTERN.test(actual) &&
    expected !== undefined
  ) {
    return new AppError('LIVE2D_RIG_REBIND_REQUIRED', {
      projectVersionId,
      layerContentHash: expected,
      rigLayerContentHash: actual
    })
  }
  if (error.details.reason === 'validation_failed') {
    return new AppError('REQUEST_INVALID', { reason: 'rig document validation failed' })
  }
  return new AppError('REQUEST_INVALID', { reason: 'rig document has no layer binding' })
}

/** 构建读取的唯一入口：绑定 hash 与图层条目都必须与当前图层文档一致。 */
export function assertVersionRigReadyForBuild(
  documents: Live2DDocumentService,
  projectVersionId: string
): RigBuildReadiness {
  const view = readVersionRigDocument(documents, projectVersionId)
  try {
    assertRigReadyForBuild(view.state, view.layerDocument.contentHash)
  } catch (error) {
    if (error instanceof RigDocumentError) throw buildReadinessError(error, projectVersionId)
    throw error
  }
  if (!view.state.validation.passed) {
    throw new AppError('REQUEST_INVALID', { reason: 'rig document validation failed' })
  }
  return {
    projectVersionId,
    rigDocumentId: view.rigDocument.id,
    rigContentHash: view.rigDocument.contentHash,
    layerContentHash: view.layerDocument.contentHash,
    state: view.state
  }
}
