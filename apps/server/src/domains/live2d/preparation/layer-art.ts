/** 新角色板字段是分层输入；旧文档继续读取遗留分层用立绘字段。 */
export function preparationLayerArtAssetId(state: Record<string, unknown>): string | null {
  const board = state.boardArtAssetId
  if (typeof board === 'string' && board.length > 0) return board
  const legacy = state.layerReadyArtAssetId
  return typeof legacy === 'string' && legacy.length > 0 ? legacy : null
}
