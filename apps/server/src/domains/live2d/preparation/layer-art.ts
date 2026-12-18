import type { Live2DDocumentService } from '../documents'

/** 新角色板字段是分层输入；旧文档继续读取遗留分层用立绘字段。 */
export function preparationLayerArtAssetId(state: Record<string, unknown>): string | null {
  const board = state.boardArtAssetId
  if (typeof board === 'string' && board.length > 0) return board
  const legacy = state.layerReadyArtAssetId
  return typeof legacy === 'string' && legacy.length > 0 ? legacy : null
}

/** 同一项目版本的分层用原画：准备文档缺失或还没接受立绘时返回 null。 */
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
