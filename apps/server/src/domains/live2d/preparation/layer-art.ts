import type { Live2DDocumentService } from '../documents'

const LEGACY_LAYER_ART_KEY = 'layerReadyArtAssetId'

/** 分层输入只读取准备文档当前接受的主图；空串和非字符串都按缺素材处理。 */
export function preparationLayerArtAssetId(state: Record<string, unknown>): string | null {
  const board = state.boardArtAssetId
  return typeof board === 'string' && board.length > 0 ? board : null
}

/** 写入方沿用旧文档状态时丢弃已退役的旧主图键，保证持久化状态只保留一种字段。 */
export function withoutLegacyLayerArtKey(state: Record<string, unknown>): Record<string, unknown> {
  if (!(LEGACY_LAYER_ART_KEY in state)) return state
  const next: Record<string, unknown> = { ...state }
  delete next[LEGACY_LAYER_ART_KEY]
  return next
}

/** 同一项目版本的分层用原画：准备文档缺失或还没接受主图时返回 null。 */
export function sourceArtAssetIdOf(
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>,
  projectVersionId: string
): string | null {
  const preparation = documents
    .listVersionDocuments(projectVersionId)
    .find((document) => document.kind === 'preparation')
  if (!preparation) return null
  const state: unknown = preparation.state
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return null
  return preparationLayerArtAssetId(state as Record<string, unknown>)
}
