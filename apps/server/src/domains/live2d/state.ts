import { LIVE2D_STAGES, hashCanonical, type Live2DStage } from '@agent2live/contracts'

const STAGE_POSITION: ReadonlyMap<Live2DStage, number> = new Map(
  LIVE2D_STAGES.map((stage, index) => [stage, index])
)

/** 文档内容 hash 只由状态本身决定，读写两侧必须使用同一实现。 */
export function hashLive2DDocumentState(state: Record<string, unknown>): string {
  return hashCanonical(state)
}

/** 前向只暴露紧邻的下一阶段，跳级必须逐阶段确认。 */
export function nextLive2DStages(from: Live2DStage): Live2DStage[] {
  const index = STAGE_POSITION.get(from)
  if (index === undefined) return []
  const next = LIVE2D_STAGES[index + 1]
  return next === undefined ? [] : [next]
}

export function canAdvanceLive2DStage(from: Live2DStage, to: Live2DStage): boolean {
  return nextLive2DStages(from).includes(to)
}

/** 回退修正可以跨阶段；handed_off 交付后不再接受任何移动。 */
export function canMoveLive2DStage(from: Live2DStage, to: Live2DStage): boolean {
  if (from === to || from === 'handed_off') return false
  const fromIndex = STAGE_POSITION.get(from)
  const toIndex = STAGE_POSITION.get(to)
  if (fromIndex === undefined || toIndex === undefined) return false
  return toIndex === fromIndex + 1 || toIndex < fromIndex
}
