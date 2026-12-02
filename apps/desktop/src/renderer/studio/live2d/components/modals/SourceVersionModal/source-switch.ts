import type { Live2DUIStage } from '../../../view-state'
import { live2dHref } from '../../../view-state'
import { ApiError } from '@studio/api'

/** 判定只需要版本的 id 与来源；完整 DTO 可以直接作为入参。 */
export interface SourceSwitchHistoricalVersion {
  id: string
  sourceArtVersionId: string
}

export interface SourceSwitchInput {
  currentSourceArtVersionId: string
  activeArtVersionId: string | null
  historicalVersions: SourceSwitchHistoricalVersion[]
  allowDuplicateSource?: boolean
}

export type SourceSwitchDecision =
  | { kind: 'keep' }
  | { kind: 'cancel' }
  | { kind: 'open-existing'; versionId: string; artVersionId: string }
  | { kind: 'ask-create'; artVersionId: string; duplicateVersionId?: string }

export interface SourceSwitchCreatePayload {
  sourceArtVersionId: string
  allowDuplicateSource: boolean
}

export type SourceSwitchRequest =
  | { kind: 'open'; versionId: string }
  | { kind: 'create'; payload: SourceSwitchCreatePayload }

export interface SourceSwitchTarget {
  versionId: string
  stage: Live2DUIStage
  href: string
}

const ERROR_TEXT_LIMIT = 200

/** 活动立绘决定切换方向；同来源的既有版本默认复用，重复创建必须先被明确确认。 */
export function resolveSourceSwitch(input: SourceSwitchInput): SourceSwitchDecision {
  const { activeArtVersionId } = input

  if (activeArtVersionId === null || activeArtVersionId === input.currentSourceArtVersionId) {
    return { kind: 'keep' }
  }

  const existing = input.historicalVersions.find(
    (candidate) => candidate.sourceArtVersionId === activeArtVersionId
  )

  if (existing && input.allowDuplicateSource !== true) {
    return { kind: 'open-existing', versionId: existing.id, artVersionId: activeArtVersionId }
  }

  return existing
    ? { kind: 'ask-create', artVersionId: activeArtVersionId, duplicateVersionId: existing.id }
    : { kind: 'ask-create', artVersionId: activeArtVersionId }
}

/** 取消是一次显式决策，不产生请求，也不改变任何版本指针。 */
export function cancelSourceSwitch(): SourceSwitchDecision {
  return { kind: 'cancel' }
}

/** 重复标记只在用户确认且确认的是一个真实存在的同来源版本时才会随请求发送。 */
export function sourceVersionCreatePayload(
  artVersionId: string,
  duplicateVersionId: string | undefined,
  duplicateConfirmed: boolean
): SourceSwitchCreatePayload {
  return {
    sourceArtVersionId: artVersionId,
    allowDuplicateSource: duplicateConfirmed && duplicateVersionId !== undefined
  }
}

/** 决策到请求的唯一映射：keep 与 cancel 明确地不产生任何写入。 */
export function sourceSwitchRequest(
  decision: SourceSwitchDecision,
  duplicateConfirmed = false
): SourceSwitchRequest | null {
  switch (decision.kind) {
    case 'open-existing':
      return { kind: 'open', versionId: decision.versionId }
    case 'ask-create':
      return {
        kind: 'create',
        payload: sourceVersionCreatePayload(
          decision.artVersionId,
          decision.duplicateVersionId,
          duplicateConfirmed
        )
      }
    case 'keep':
    case 'cancel':
      return null
  }
}

/** 切换来源后固定落在目标版本的准备页，不继承旧页面的阶段。 */
export function sourceSwitchTarget(input: {
  characterId: string
  projectId: string
  versionId: string
}): SourceSwitchTarget {
  const stage: Live2DUIStage = 'prepare'
  return { versionId: input.versionId, stage, href: live2dHref({ ...input, stage }) }
}

/** 重复来源冲突是唯一携带既有版本 id 的错误；其他错误交给通用错误展示。 */
export function duplicateSourceVersionId(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== 'LIVE2D_VERSION_ALREADY_EXISTS') return null
  const existingVersionId = error.problem.error.details.existingVersionId
  return typeof existingVersionId === 'string' && existingVersionId.length > 0 ? existingVersionId : null
}

/** 对话框只展示有上限的错误摘要，完整问题详情留给页面级错误组件。 */
export function sourceSwitchErrorMessage(error: unknown): string | null {
  if (error === null || error === undefined) return null
  const text = (error instanceof Error ? error.message : String(error)).trim()
  if (text.length === 0) return '操作失败，请重试。'
  return text.length <= ERROR_TEXT_LIMIT ? text : `${text.slice(0, ERROR_TEXT_LIMIT - 1)}…`
}
