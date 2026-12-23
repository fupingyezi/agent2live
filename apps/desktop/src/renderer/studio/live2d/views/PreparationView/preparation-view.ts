import {
  SUITABILITY_CHECK_IDS,
  boardExpressionFailuresSchema,
  boardReferenceAssetsSchema,
  targetRequirementsSchema,
  type BoardExpressionFailure,
  type BoardReferenceAsset,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus,
  type SuitabilityReport,
  type TargetRequirements
} from '@agent2live/contracts'
import type { Live2DAuditDto, Live2DEditRunDto } from '../../api/types'
import type { StageGateItem } from '../../components'

/** 计划输出的 schemaVersion 同时是规划运行提案的标识。 */
export const PREPARATION_PLAN_SCHEMA = 'live2d-preparation-plan/1'

/** 分层用立绘运行使用独立提案标识，候选卡片据此区分计划变更与图片。 */
export const PREPARATION_READY_ART_SCHEMA = 'live2d-preparation-ready-art/1'

/** 目标尚未确定时提供可编辑起点；审计与规划都要求完整目标。 */
export const DEFAULT_PREPARATION_TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: true,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

export interface PreparationPromptBlock {
  id: string
  category: string
  text: string
  locked: boolean
}

export interface PreparationPlan {
  schemaVersion: typeof PREPARATION_PLAN_SCHEMA
  target: TargetRequirements
  identityAnchors: string[]
  promptBlocks: PreparationPromptBlock[]
  negativeRules: string[]
  summary: string
}

/** 编辑器与已保存状态比较的最小结构；摘要由服务端规格维护，不参与手工编辑。 */
export interface PreparationDraft {
  target: TargetRequirements
  identityAnchors: string[]
  promptBlocks: PreparationPromptBlock[]
  negativeRules: string[]
}

export interface PreparationDocumentView {
  target: TargetRequirements | null
  plan: PreparationPlan | null
  planHash: string | null
  identityAnchors: string[]
  layerReadyArtAssetId: string | null
  characterReferenceBoardAssetId: string | null
  useSourceDirectly: boolean
  ready: boolean
}

export interface Live2DPreparationSourceView {
  kind: 'art_version' | 'uploaded_asset' | null
  assetId: string | null
  artVersionId: string | null
  promptVersionId: string | null
}

export interface Live2DPreparationViewV2 {
  source: Live2DPreparationSourceView
  boardPrompt: string | null
  boardPromptHash: string | null
  boardArtAssetId: string | null
  boardArtContentHash: string | null
  boardReferenceAssets: BoardReferenceAsset[]
  boardExpressionFailures: BoardExpressionFailure[]
  boardPromptHashAtGeneration: string | null
  boardGenerationCount: number
  target: TargetRequirements | null
  ready: boolean
}

export interface Live2DPreparationTransientState {
  promptRunning?: boolean
  promptProposalReady?: boolean
  boardCandidateReady?: boolean
  boardRunning?: boolean
}

export type Live2DPreparationCta =
  | 'write_prompt'
  | 'prompt_running'
  | 'apply_prompt'
  | 'generate_board'
  | 'accept_board'
  | 'board_running'
  | 'enter_layers'

const CHECK_STATUS_ORDER: Record<SuitabilityCheckStatus, number> = {
  blocker: 0,
  needs_user: 1,
  warning: 2,
  pass: 3,
  not_applicable: 4
}

const CHECK_ID_ORDER = new Map(SUITABILITY_CHECK_IDS.map((id, index) => [id, index]))

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function stringList(value: unknown, maxLength: number): string[] | null {
  if (!Array.isArray(value)) return null
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > maxLength) return null
    result.push(item)
  }
  return result
}

function promptBlocksOf(value: unknown): PreparationPromptBlock[] | null {
  if (!Array.isArray(value)) return null
  const blocks: PreparationPromptBlock[] = []
  for (const item of value) {
    if (!isRecord(item)) return null
    if (typeof item.id !== 'string' || item.id.length === 0) return null
    if (typeof item.category !== 'string' || item.category.length === 0) return null
    if (typeof item.text !== 'string' || item.text.length === 0 || item.text.length > 4000) return null
    if (typeof item.locked !== 'boolean') return null
    blocks.push({ id: item.id, category: item.category, text: item.text, locked: item.locked })
  }
  return blocks
}

/** 计划来自文档状态，无法通过契约 schema 校验时按未生成处理。 */
export function readPreparationPlan(state: Record<string, unknown>): PreparationPlan | null {
  const candidate = state.plan
  if (!isRecord(candidate)) return null
  if (candidate.schemaVersion !== PREPARATION_PLAN_SCHEMA) return null
  const target = targetRequirementsSchema.safeParse(candidate.target)
  if (!target.success) return null
  const identityAnchors = stringList(candidate.identityAnchors, 200)
  const promptBlocks = promptBlocksOf(candidate.promptBlocks)
  const negativeRules = stringList(candidate.negativeRules, 500)
  if (identityAnchors === null || promptBlocks === null || negativeRules === null) return null
  if (typeof candidate.summary !== 'string' || candidate.summary.length > 2000) return null
  return {
    schemaVersion: PREPARATION_PLAN_SCHEMA,
    target: target.data,
    identityAnchors,
    promptBlocks,
    negativeRules,
    summary: candidate.summary
  }
}

/** 目标可能先于计划保存；两者都缺失时返回默认目标供编辑器展示。 */
export function readPreparationTarget(state: Record<string, unknown>): TargetRequirements {
  const direct = targetRequirementsSchema.safeParse(state.target)
  if (direct.success) return direct.data
  return readPreparationPlan(state)?.target ?? DEFAULT_PREPARATION_TARGET
}

export function readPreparationDocumentView(state: Record<string, unknown>): PreparationDocumentView {
  const plan = readPreparationPlan(state)
  const directTarget = targetRequirementsSchema.safeParse(state.target)
  return {
    target: directTarget.success ? directTarget.data : (plan?.target ?? null),
    plan,
    planHash: stringOf(state.planHash),
    identityAnchors: plan?.identityAnchors ?? stringList(state.identityAnchors, 200) ?? [],
    layerReadyArtAssetId: stringOf(state.layerReadyArtAssetId),
    characterReferenceBoardAssetId: stringOf(state.characterReferenceBoardAssetId),
    useSourceDirectly: state.useSourceDirectly === true,
    ready: state.ready === true
  }
}

function preparationSourceOf(value: unknown): Live2DPreparationSourceView {
  if (!isRecord(value)) {
    return { kind: null, assetId: null, artVersionId: null, promptVersionId: null }
  }
  const kind = value.kind === 'art_version' || value.kind === 'uploaded_asset' ? value.kind : null
  return {
    kind,
    assetId: stringOf(value.assetId),
    artVersionId: stringOf(value.artVersionId),
    promptVersionId: stringOf(value.promptVersionId)
  }
}

/** 新准备文档只保留当前全文、当前角色板和生成溯源；旧立绘字段仅用于只读回退。 */
export function readLive2DPreparationV2(state: Record<string, unknown>): Live2DPreparationViewV2 {
  const boardArtAssetId = stringOf(state.boardArtAssetId) ?? stringOf(state.layerReadyArtAssetId)
  const references = boardReferenceAssetsSchema.safeParse(state.boardReferenceAssets)
  const failures = boardExpressionFailuresSchema.safeParse(state.boardExpressionFailures)
  const target = targetRequirementsSchema.safeParse(state.target)
  const generationCount = state.boardGenerationCount
  return {
    source: preparationSourceOf(state.source),
    boardPrompt: stringOf(state.boardPrompt),
    boardPromptHash: stringOf(state.boardPromptHash),
    boardArtAssetId,
    boardArtContentHash: stringOf(state.boardArtContentHash),
    boardReferenceAssets: references.success ? references.data : [],
    boardExpressionFailures: failures.success ? failures.data : [],
    boardPromptHashAtGeneration: stringOf(state.boardPromptHashAtGeneration),
    boardGenerationCount:
      typeof generationCount === 'number' && Number.isSafeInteger(generationCount) && generationCount > 0
        ? generationCount
        : 0,
    target: target.success ? target.data : null,
    ready: state.ready === true || boardArtAssetId !== null
  }
}

export function live2dPreparationPromptIsStale(view: Live2DPreparationViewV2): boolean {
  return (
    view.boardPromptHash !== null &&
    view.boardPromptHashAtGeneration !== null &&
    view.boardPromptHash !== view.boardPromptHashAtGeneration
  )
}

export interface BoardPromptSection {
  title: string | null
  text: string
}

export interface BoardPromptStats {
  chars: number
  sections: number
}

export interface BoardPromptDiffBlock {
  kind: 'added' | 'removed'
  title: string | null
  text: string
}

export interface BoardPromptDiff {
  blocks: BoardPromptDiffBlock[]
  addedCount: number
  removedCount: number
  unchangedCount: number
}

function headingOf(paragraph: string): string | null {
  const match = /^【(.+)】$/.exec(paragraph)
  const title = match?.[1]?.trim() ?? ''
  return title.length > 0 ? title : null
}

/**
 * 提示词按空行或换行分段；【】段落只作标题，正文归入下一段。
 * 没有正文的空标题不进入视图，避免差异和全文出现无内容分节。
 */
export function boardPromptSections(prompt: string | null): BoardPromptSection[] {
  if (prompt === null) return []
  const paragraphs = prompt
    .split(/\n\s*\n|\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
  const sections: BoardPromptSection[] = []
  let open: BoardPromptSection | null = null
  for (const paragraph of paragraphs) {
    const title = headingOf(paragraph)
    if (title !== null) {
      open = { title, text: '' }
      sections.push(open)
      continue
    }
    if (open !== null && open.text.length === 0) {
      open.text = paragraph
      continue
    }
    open = { title: null, text: paragraph }
    sections.push(open)
  }
  return sections.filter((section) => section.text.length > 0)
}

/** 字数不把排版空白算进去，段数按可见分节统计。 */
export function boardPromptStats(prompt: string | null): BoardPromptStats {
  if (prompt === null) return { chars: 0, sections: 0 }
  return {
    chars: prompt.replace(/\s+/g, '').length,
    sections: boardPromptSections(prompt).length
  }
}

function keyedSections(prompt: string | null): Array<{ key: string; section: BoardPromptSection }> {
  let untitled = 0
  return boardPromptSections(prompt).map((section) => ({
    key: section.title === null ? `#${String(untitled++)}` : `title:${section.title}`,
    section
  }))
}

/**
 * 差异只列出改动的分节：同名分节先给旧文再给新文，未命名分节按出现顺序配对。
 * 未改动的分节只计数，由界面折叠成一行说明。
 */
export function boardPromptDiff(current: string | null, proposed: string | null): BoardPromptDiff {
  const currentSections = keyedSections(current)
  const proposedSections = keyedSections(proposed)
  const currentByKey = new Map(currentSections.map((item) => [item.key, item.section]))
  const matchedKeys = new Set<string>()
  const blocks: BoardPromptDiffBlock[] = []
  let addedCount = 0
  let removedCount = 0
  let unchangedCount = 0
  for (const { key, section } of proposedSections) {
    const previous = currentByKey.get(key)
    if (previous === undefined) {
      addedCount += 1
      blocks.push({ kind: 'added', title: section.title, text: section.text })
      continue
    }
    matchedKeys.add(key)
    if (previous.text === section.text) {
      unchangedCount += 1
      continue
    }
    removedCount += 1
    addedCount += 1
    blocks.push({ kind: 'removed', title: previous.title, text: previous.text })
    blocks.push({ kind: 'added', title: section.title, text: section.text })
  }
  for (const { key, section } of currentSections) {
    if (matchedKeys.has(key)) continue
    removedCount += 1
    blocks.push({ kind: 'removed', title: section.title, text: section.text })
  }
  return { blocks, addedCount, removedCount, unchangedCount }
}

/** 主操作先响应运行与候选，再按当前文档决定写提示词、生图或进入分层。 */
export function live2dPreparationCta(
  view: Live2DPreparationViewV2,
  transient: Live2DPreparationTransientState = {}
): Live2DPreparationCta {
  if (transient.promptRunning === true) return 'prompt_running'
  if (transient.promptProposalReady === true) return 'apply_prompt'
  if (transient.boardCandidateReady === true) return 'accept_board'
  if (transient.boardRunning === true) return 'board_running'
  if (view.boardPrompt === null) return 'write_prompt'
  if (view.boardArtAssetId === null) return 'generate_board'
  return 'enter_layers'
}

/** 编辑器起点：计划存在时完整取计划，否则只保留已经保存的目标与锚点。 */
export function preparationDraftFromState(state: Record<string, unknown>): PreparationDraft {
  const plan = readPreparationPlan(state)
  return {
    target: readPreparationTarget(state),
    identityAnchors: plan?.identityAnchors ?? stringList(state.identityAnchors, 200) ?? [],
    promptBlocks: plan?.promptBlocks ?? [],
    negativeRules: plan?.negativeRules ?? []
  }
}

function draftKey(draft: PreparationDraft): unknown {
  return {
    target: draft.target,
    identityAnchors: draft.identityAnchors,
    promptBlocks: draft.promptBlocks,
    negativeRules: draft.negativeRules
  }
}

function sortValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number is not JSON')
    return value
  }
  if (value === undefined) return undefined
  if (typeof value !== 'object') throw new TypeError('unsupported value')
  if (seen.has(value)) throw new TypeError('cyclic structure')
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map((item) => sortValue(item, seen))
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const item = sortValue(source[key], seen)
      if (item !== undefined) out[key] = item
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** 与服务端 canonical hash 相同的键排序，保证同一份计划得到同一份字节。 */
export function canonicalPreparationJson(value: unknown): string {
  return JSON.stringify(sortValue(value, new WeakSet()))
}

/** 计划 hash 由内容派生；手动编辑计划后必须同步刷新，生成运行才会接受。 */
export async function preparationPlanHash(plan: PreparationPlan): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto is unavailable for hashing the preparation plan')
  const bytes = new TextEncoder().encode(canonicalPreparationJson(plan))
  const digest = await subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function latestAudit(audits: readonly Live2DAuditDto[]): Live2DAuditDto | null {
  let latest: Live2DAuditDto | null = null
  let latestTime = Number.NEGATIVE_INFINITY
  for (const audit of audits) {
    const time = Date.parse(audit.createdAt)
    const comparable = Number.isNaN(time) ? 0 : time
    if (comparable > latestTime) {
      latest = audit
      latestTime = comparable
    }
  }
  return latest
}

/** 报告固定十二项；展示顺序让阻塞与待补充先于普通警告。 */
export function auditChecks(report: SuitabilityReport | null): SuitabilityCheck[] {
  if (!report) return []
  return [...report.checks].sort((left, right) => {
    const statusDelta = CHECK_STATUS_ORDER[left.status] - CHECK_STATUS_ORDER[right.status]
    if (statusDelta !== 0) return statusDelta
    return (CHECK_ID_ORDER.get(left.id) ?? 0) - (CHECK_ID_ORDER.get(right.id) ?? 0)
  })
}

export type PreparationPreviewMode = 'detection' | 'original'

export interface PreparationOverlayBounds {
  x: number
  y: number
  width: number
  height: number
}

/** 检测框只承载已经验证过的百分比几何；没有证据时 bounds 为 null，由渲染层跳过。 */
export interface PreparationOverlayBox {
  id: SuitabilityCheckId
  label: string
  status: SuitabilityCheckStatus
  bounds: PreparationOverlayBounds | null
}

export const PREPARATION_CHECK_LABELS: Record<SuitabilityCheckId, string> = {
  'canvas.bounds': '画布边界',
  'resolution.min': '分辨率',
  'background.separability': '背景可分性',
  'color.separation': '色彩区分',
  'subject.count': '主体数量',
  'layout.montage': '版面拼接',
  'pose.occlusion': '姿势遮挡',
  'body.range': '身体范围',
  'expression.info': '表情信息',
  'text.presence': '文字与水印',
  'props.risk': '道具风险',
  'identity.anchors': '身份锚点'
}

export function preparationCheckLabel(id: SuitabilityCheckId): string {
  return PREPARATION_CHECK_LABELS[id]
}

const SUGGESTION_STATUS_ORDER: Record<'blocker' | 'warning' | 'needs_user', number> = {
  blocker: 0,
  warning: 1,
  needs_user: 2
}

/** 建议只保留需要处理的检查；阻塞、警告、待补充依次排列，同一状态按固定检查顺序。 */
export function preparationSuggestions(audit: Live2DAuditDto | null): SuitabilityCheck[] {
  const actionable = auditChecks(audit?.report ?? null).filter(
    (check) => check.status === 'blocker' || check.status === 'warning' || check.status === 'needs_user'
  )
  return actionable.sort((left, right) => {
    const leftStatus = left.status as 'blocker' | 'warning' | 'needs_user'
    const rightStatus = right.status as 'blocker' | 'warning' | 'needs_user'
    const statusDelta = SUGGESTION_STATUS_ORDER[leftStatus] - SUGGESTION_STATUS_ORDER[rightStatus]
    if (statusDelta !== 0) return statusDelta
    return (CHECK_ID_ORDER.get(left.id) ?? 0) - (CHECK_ID_ORDER.get(right.id) ?? 0)
  })
}

function percentValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value >= 0 && value <= 100 ? value : null
}

/**
 * 证据里的检测框是相对画布的百分比。数组按 [x, y, width, height] 读取；
 * 坐标非有限、为负、零尺寸或越过画布边界时返回 null，绝不用默认几何补位。
 */
function overlayBoundsOf(evidence: Record<string, unknown> | undefined): PreparationOverlayBounds | null {
  const raw = evidence?.['bbox']
  let x: unknown
  let y: unknown
  let width: unknown
  let height: unknown
  if (Array.isArray(raw) && raw.length === 4) {
    x = raw[0]
    y = raw[1]
    width = raw[2]
    height = raw[3]
  } else if (isRecord(raw)) {
    x = raw['x']
    y = raw['y']
    width = raw['width']
    height = raw['height']
  } else {
    return null
  }
  const left = percentValue(x)
  const top = percentValue(y)
  const boxWidth = percentValue(width)
  const boxHeight = percentValue(height)
  if (left === null || top === null || boxWidth === null || boxHeight === null) return null
  if (boxWidth <= 0 || boxHeight <= 0) return null
  if (left + boxWidth > 100 || top + boxHeight > 100) return null
  return { x: left, y: top, width: boxWidth, height: boxHeight }
}

/** 十二项检查都保留展示标签；只有证据完整的检查携带可渲染的检测框。 */
export function preparationOverlayBoxes(audit: Live2DAuditDto | null): PreparationOverlayBox[] {
  return auditChecks(audit?.report ?? null).map((check) => ({
    id: check.id,
    label: preparationCheckLabel(check.id),
    status: check.status,
    bounds: overlayBoundsOf(check.evidence)
  }))
}

const GATE_CHECK_IDS = ['canvas.bounds', 'background.separability', 'body.range', 'identity.anchors'] as const

/** 验收条用制作语言描述四项结论；检查 id 仍决定读取哪条审计结果。 */
const GATE_LABELS: Record<(typeof GATE_CHECK_IDS)[number], string> = {
  'canvas.bounds': '主体唯一',
  'background.separability': '背景纯色',
  'body.range': '全身入画',
  'identity.anchors': '双手可见'
}

const GATE_STATUS: Record<SuitabilityCheckStatus, StageGateItem['status']> = {
  blocker: 'blocked',
  warning: 'warning',
  needs_user: 'pending',
  pass: 'pass',
  not_applicable: 'pass'
}

function auditGateDetail(audit: Live2DAuditDto | null): string {
  if (!audit) return '尚未检测'
  switch (audit.status) {
    case 'queued':
      return '审计排队中'
    case 'running':
      return '审计运行中'
    case 'preview_ready':
      return '报告缺少该项'
    case 'failed':
      return '审计失败，请重新检测'
    case 'stale':
      return '审计已过期，请重新检测'
  }
}

/**
 * 验收条只汇总决定后续分层能否开始的四项检查。已决策的阻塞与警告不再继续显示为
 * 阻塞，改用“已接受风险/已确认警告”说明风险已被用户显式承担。
 */
export function preparationGateItems(audit: Live2DAuditDto | null): StageGateItem[] {
  const report = audit?.report ?? null
  return GATE_CHECK_IDS.map((id) => {
    const label = GATE_LABELS[id]
    const check = report?.checks.find((candidate) => candidate.id === id) ?? null
    if (!check) {
      return { id, label, status: 'pending', detail: auditGateDetail(audit) }
    }
    const decisions = decisionsForCheck(audit, id)
    if (
      (check.status === 'blocker' || check.status === 'needs_user') &&
      decisions.some((decision) => decision.decision === 'accept_risk')
    ) {
      return { id, label, status: 'pass', detail: '已接受风险' }
    }
    if (
      check.status === 'warning' &&
      decisions.some((decision) => decision.decision === 'acknowledge_warnings')
    ) {
      return { id, label, status: 'pass', detail: '已确认警告' }
    }
    const status = GATE_STATUS[check.status]
    if (status === 'pass' && check.status === 'not_applicable') {
      return { id, label, status, detail: '不适用' }
    }
    return { id, label, status, detail: check.message }
  })
}

export function decisionsForCheck(
  audit: Live2DAuditDto | null,
  checkId: SuitabilityCheckId
): Live2DAuditDto['decisions'] {
  return audit?.decisions.filter((decision) => decision.checkIds.includes(checkId)) ?? []
}

/**
 * 警告需要确认、阻塞与需补充需要接受风险；两种决策不能互相覆盖，
 * 与服务端完成校验使用同一判定。
 */
export function pendingCheckIds(audit: Live2DAuditDto | null): SuitabilityCheckId[] {
  if (!audit?.report) return []
  const covered = new Set<string>()
  for (const decision of audit.decisions) {
    for (const checkId of decision.checkIds) covered.add(`${decision.decision}:${checkId}`)
  }
  return audit.report.checks
    .filter((check) => {
      if (check.status === 'warning') return !covered.has(`acknowledge_warnings:${check.id}`)
      if (check.status === 'blocker' || check.status === 'needs_user') {
        return !covered.has(`accept_risk:${check.id}`)
      }
      return false
    })
    .map((check) => check.id)
}

export function preparationDecisionsComplete(audit: Live2DAuditDto | null): boolean {
  return audit?.status === 'preview_ready' && audit.report !== null && pendingCheckIds(audit).length === 0
}

export function canCompletePreparation(
  state: Record<string, unknown>,
  audit: Live2DAuditDto | null
): boolean {
  if (!preparationDecisionsComplete(audit)) return false
  return stringOf(state.layerReadyArtAssetId) !== null || state.useSourceDirectly === true
}

/** 完成准备要求审计主体就是要进入分层的那张图，除非用户显式声明直接使用来源立绘。 */
export function preparationSubjectMatchesAudit(
  state: Record<string, unknown>,
  audit: Live2DAuditDto | null
): boolean {
  if (state.useSourceDirectly === true) return true
  const layerReady = stringOf(state.layerReadyArtAssetId)
  return layerReady !== null && layerReady === audit?.subjectAssetId
}

export function preparationDirty(draft: PreparationDraft, savedState: Record<string, unknown>): boolean {
  const saved = preparationDraftFromState(savedState)
  return canonicalPreparationJson(draftKey(draft)) !== canonicalPreparationJson(draftKey(saved))
}

/**
 * 来源立绘与角色参考板都只提供身份信息；分层输入只能来自显式的分层用立绘，
 * 或用户单独确认直接使用来源立绘。
 */
export function sourceIsLayerReadyInput(_state: Record<string, unknown>): boolean {
  return false
}

/** 计划细化与分层用立绘共用编辑运行表，提案标识决定候选卡片语义。 */
export function planRefinementCandidates(editRuns: readonly Live2DEditRunDto[]): Live2DEditRunDto[] {
  return editRuns.filter(
    (run) => run.status === 'preview_ready' && run.proposalSchema === PREPARATION_PLAN_SCHEMA
  )
}

export function readyArtCandidates(editRuns: readonly Live2DEditRunDto[]): Live2DEditRunDto[] {
  return editRuns.filter(
    (run) => run.status === 'preview_ready' && run.proposalSchema === PREPARATION_READY_ART_SCHEMA
  )
}

/** 审计主体优先取用户接受的分层用立绘，否则回退到来源立绘。 */
export function preparationAuditSubject(
  state: Record<string, unknown>,
  sourceArtworkAssetId: string | null
): string | null {
  return stringOf(state.layerReadyArtAssetId) ?? stringOf(sourceArtworkAssetId)
}
