import { buildFacialExpressionPlan, normalizeFacialActionName } from './facial-expression-plan'
import { parseBoardPromptSections } from './board-prompt-sections'
import type { BoardReferenceAsset, TargetRequirements } from './live2d-preparation'

export const BOARD_OTHER_REFERENCE_ROLES = ['palette', 'view', 'detail', 'occlusion'] as const

export type BoardOtherReferenceRole = (typeof BOARD_OTHER_REFERENCE_ROLES)[number]

export interface BoardExpressionActionPlanItem {
  actionKey: string
  label: string
  /** 提示词中该动作的专属分节文本，只作为本动作的局部补充要求。 */
  sectionPrompt: string | null
  custom: boolean
}

export interface BoardOtherReferenceSection {
  role: BoardOtherReferenceRole
  label: string
  prompt: string
}

export interface BoardReferenceSectionPlan {
  mainPrompt: string | null
  expressionActions: BoardExpressionActionPlanItem[]
  /** 未指定动作的通用表情分节只作为风格提示。 */
  genericStyleHint: string | null
  otherSections: BoardOtherReferenceSection[]
}

function isOtherRole(value: BoardReferenceAsset['role']): value is BoardOtherReferenceRole {
  return (BOARD_OTHER_REFERENCE_ROLES as readonly string[]).includes(value)
}

/**
 * 角色板参考规划按动作键合并默认动作、项目目标与提示词分节：
 * 表情一个动作一张参考图，其他参考按用途各自保留。
 */
export function buildBoardReferencePlan(
  prompt: string,
  target: Pick<TargetRequirements, 'expressions' | 'mouthShapes'> | null
): BoardReferenceSectionPlan {
  const parsed = parseBoardPromptSections(prompt)
  const expressionSections = parsed.references.filter((reference) => reference.role === 'expression')
  const namedSections = expressionSections.filter((reference) => reference.expressionKey !== undefined)
  const genericStyleHint =
    expressionSections
      .filter((reference) => reference.expressionKey === undefined)
      .map((reference) => reference.prompt)
      .filter((text) => text.trim().length > 0)
      .join('\n') || null
  const plan = buildFacialExpressionPlan({
    entry: 'board',
    target: target === null ? null : { expressions: target.expressions, mouthShapes: target.mouthShapes },
    basePose: { eyes: 'open', mouth: 'closed' },
    references: namedSections.map((section, index) => ({
      assetId: `prompt-section-${String(index)}`,
      role: 'expression' as const,
      label: section.label,
      ...(section.expressionKey === undefined ? {} : { expressionKey: section.expressionKey })
    }))
  })
  const sectionPromptByKey = new Map<string, string>()
  for (const section of namedSections) {
    const normalized = normalizeFacialActionName(section.expressionKey ?? section.label)
    if (normalized === null) continue
    const existing = sectionPromptByKey.get(normalized.actionKey)
    sectionPromptByKey.set(
      normalized.actionKey,
      existing === undefined ? section.prompt : `${existing}\n${section.prompt}`
    )
  }
  const expressionActions: BoardExpressionActionPlanItem[] = plan.items
    .filter(
      (item) => item.actionKey !== 'default' && item.progress !== 'skipped' && item.progress !== 'present'
    )
    .map((item) => ({
      actionKey: item.actionKey,
      label: item.label,
      sectionPrompt: sectionPromptByKey.get(item.actionKey) ?? null,
      custom: item.custom
    }))
  const otherSections: BoardOtherReferenceSection[] = []
  for (const reference of parsed.references) {
    if (!isOtherRole(reference.role)) continue
    otherSections.push({ role: reference.role, label: reference.label, prompt: reference.prompt })
  }
  return {
    mainPrompt: parsed.mainPrompt,
    expressionActions,
    genericStyleHint,
    otherSections
  }
}

/** 生图请求前的计划数量：一张主图、每个表情动作一张，以及缺失的其他用途参考。 */
export function plannedBoardImageCount(plan: BoardReferenceSectionPlan): number {
  const supplied = new Set(plan.otherSections.map((section) => section.role))
  return (
    1 +
    plan.expressionActions.length +
    BOARD_OTHER_REFERENCE_ROLES.filter((role) => !supplied.has(role)).length
  )
}
