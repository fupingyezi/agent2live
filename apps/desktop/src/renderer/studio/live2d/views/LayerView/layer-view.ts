import {
  isTerminalRunStatus,
  LAYER_ROLES,
  LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
  REQUIRED_LAYER_ROLES,
  live2dLayerDocumentStateSchema,
  type AgentRunStatus,
  type Live2DLayerDocumentState,
  type Live2DLayerRole,
  type RequiredLive2DLayerRole
} from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto, Live2DLayerRunDto } from '../../api/types'
import { live2dHref } from '../../view-state'

/** 图层页只有这六种呈现状态；任一输入组合都必须落到其中一种。 */
export type LayerPagePhase = 'empty' | 'uploading' | 'decomposing' | 'preview_ready' | 'blocked' | 'failed'

export type LayerCandidateSource = 'psd_import' | 'see_through'

export type LayerRunKind = LayerCandidateSource

/** 活动运行按来源分类；本地上传请求尚未生成运行时也用 PSD 导入表示。 */
export interface LayerActiveRun {
  kind: LayerRunKind
  status: AgentRunStatus
}

export interface LayerPageStateInput {
  preparationDoc: Live2DDocumentDto | null
  candidates: readonly Live2DEditRunDto[]
  activeRun: LayerActiveRun | null
}

export interface LayerCandidateSummary {
  layerCount: number
  rolesPresent: Live2DLayerRole[]
  rolesMissing: RequiredLive2DLayerRole[]
  blockers: string[]
  warnings: string[]
  passed: boolean
}

export interface LayerCandidatePreviewLayer {
  id: string
  name: string
  role: Live2DLayerRole
  previewAssetId: string
}

export interface LayerCandidatePreviews {
  compositeAssetId: string | null
  layers: LayerCandidatePreviewLayer[]
}

export const LAYER_PAGE_PHASE_LABELS: Record<LayerPagePhase, string> = {
  empty: '尚未完成立绘准备',
  uploading: 'PSD 导入进行中',
  decomposing: 'See-through 分解进行中',
  preview_ready: '有可采用的图层候选',
  blocked: '没有可采用的图层候选',
  failed: '最近一次运行失败'
}

export const LAYER_ROLE_LABELS: Record<Live2DLayerRole, string> = {
  body: '身体',
  face: '脸',
  hair_front: '前发',
  hair_back: '后发',
  eyes: '眼睛',
  mouth: '嘴',
  arms: '手臂',
  legs: '腿',
  clothes: '服装',
  other: '其他'
}

export const LAYER_CANDIDATE_STATUS_LABELS: Record<Live2DEditRunDto['status'], string> = {
  preview_ready: '待审查',
  accepted: '已采用',
  rejected: '已拒绝',
  stale: '基准已变化',
  failed: '失败'
}

const FAILED_RUN_STATUSES = new Set<AgentRunStatus>(['failed', 'cancelled', 'unknown_outcome'])

export function layerRoleLabel(role: Live2DLayerRole): string {
  return LAYER_ROLE_LABELS[role]
}

export function preparationLayerReadyAssetId(preparationDoc: Live2DDocumentDto | null): string | null {
  const value = preparationDoc?.state.layerReadyArtAssetId
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readLayerState(state: Record<string, unknown> | null): Live2DLayerDocumentState | null {
  if (state === null) return null
  const parsed = live2dLayerDocumentStateSchema.safeParse(state)
  return parsed.success ? parsed.data : null
}

/** 候选状态来自运行输出；无法通过文档 schema 校验时按不可读处理，不推断部分字段。 */
export function candidateLayerState(candidate: Live2DEditRunDto): Live2DLayerDocumentState | null {
  return readLayerState(candidate.candidateState)
}

export function layerSummary(candidateState: Record<string, unknown> | null): LayerCandidateSummary | null {
  const state = readLayerState(candidateState)
  if (state === null) return null
  const present = new Set<Live2DLayerRole>(state.items.map((item) => item.role))
  return {
    layerCount: state.items.length,
    rolesPresent: LAYER_ROLES.filter((role) => present.has(role)),
    rolesMissing: REQUIRED_LAYER_ROLES.filter((role) => !present.has(role)),
    blockers: state.validation.blockers,
    warnings: state.validation.warnings,
    passed: state.validation.passed
  }
}

export function candidateSource(candidate: Live2DEditRunDto): LayerCandidateSource {
  if (candidate.proposalSchema === LIVE2D_LAYER_DECOMPOSITION_SCHEMA) return 'see_through'
  if (candidate.context.sourceKind === 'psd_import') return 'psd_import'
  return candidate.operationSource === 'ai' ? 'see_through' : 'psd_import'
}

export function candidateSourceLabel(source: LayerCandidateSource): string {
  return source === 'psd_import' ? 'PSD 导入' : 'See-through 分解'
}

/** 合成预览由候选后置资产中不属于任一层预览的 id 推断，缺省时只展示逐层预览。 */
export function layerCandidatePreviews(candidate: Live2DEditRunDto): LayerCandidatePreviews | null {
  const state = candidateLayerState(candidate)
  if (state === null) return null
  const layerPreviewIds = new Set(state.items.map((item) => item.previewAssetId))
  return {
    compositeAssetId: candidate.afterAssetIds.find((assetId) => !layerPreviewIds.has(assetId)) ?? null,
    layers: state.items.map((item) => ({
      id: item.id,
      name: item.name,
      role: item.role,
      previewAssetId: item.previewAssetId
    }))
  }
}

function candidateStateReady(candidate: Live2DEditRunDto): boolean {
  if (candidate.status !== 'preview_ready') return false
  const summary = layerSummary(candidate.candidateState)
  return summary !== null && summary.passed && summary.rolesMissing.length === 0
}

/**
 * 采用前必须同时满足运行状态、当前基底与图层完整性；
 * 过期候选保留在列表里供用户回看，但不能写回文档。
 */
export function candidateAcceptBlockReason(
  candidate: Live2DEditRunDto,
  currentLayerDoc: Live2DDocumentDto | null
): string | null {
  if (currentLayerDoc === null) return '图层文档尚未加载。'
  if (candidate.status === 'stale') return '基准图层已变化，请重新导入或运行分解。'
  if (candidate.status !== 'preview_ready') return '候选尚未就绪。'
  if (candidate.documentId !== currentLayerDoc.id) return '候选不属于当前图层文档。'
  if (candidate.baseContentHash !== currentLayerDoc.contentHash) {
    return '候选基于旧的图层内容，请重新导入或运行分解。'
  }
  if (candidate.baseRowVersion !== currentLayerDoc.rowVersion) {
    return '候选基于旧的图层版本，请重新导入或运行分解。'
  }
  const summary = layerSummary(candidate.candidateState)
  if (summary === null) return '候选内容无法读取。'
  if (summary.rolesMissing.length > 0) {
    return `缺少必需角色：${summary.rolesMissing.map(layerRoleLabel).join('、')}。`
  }
  if (!summary.passed) return '候选未通过验证。'
  return null
}

export function candidateAcceptable(
  candidate: Live2DEditRunDto,
  currentLayerDoc: Live2DDocumentDto | null
): boolean {
  return candidateAcceptBlockReason(candidate, currentLayerDoc) === null
}

export function layerPageState({
  preparationDoc,
  candidates,
  activeRun
}: LayerPageStateInput): LayerPagePhase {
  if (preparationLayerReadyAssetId(preparationDoc) === null) return 'empty'
  if (activeRun !== null && !isTerminalRunStatus(activeRun.status)) {
    return activeRun.kind === 'psd_import' ? 'uploading' : 'decomposing'
  }
  if (activeRun !== null && FAILED_RUN_STATUSES.has(activeRun.status)) return 'failed'
  if (candidates.some(candidateStateReady)) return 'preview_ready'
  return 'blocked'
}

export interface LayerRestoredRun {
  id: string
  kind: LayerRunKind
  label: string
  status: AgentRunStatus
}

const LAYER_RUN_KINDS: Record<string, { kind: LayerRunKind; label: string }> = {
  'live2d.layers.import_psd': { kind: 'psd_import', label: 'PSD 导入' },
  'live2d.layers.decompose': { kind: 'see_through', label: 'See-through 分解' }
}

/**
 * 刷新后恢复的候选是最近的未终态运行，或最近一次失败/未知结果；
 * 已完成的运行不再占用页面，候选本身已经进入候选列表。
 */
export function restoredLayerRun(runs: readonly Live2DLayerRunDto[]): LayerRestoredRun | null {
  for (const run of runs) {
    const mapping = LAYER_RUN_KINDS[run.definitionId]
    if (mapping === undefined) continue
    const resumable =
      !isTerminalRunStatus(run.status) || run.status === 'failed' || run.status === 'unknown_outcome'
    if (resumable) return { id: run.id, ...mapping, status: run.status }
  }
  return null
}

export interface LayerAcceptHrefInput {
  characterId: string
  projectId: string
  versionId: string
}

/** 采用候选只把当前版本推进到 PSD 页；图层文档与绑定仍来自同一个版本。 */
export function layerAcceptHref(input: LayerAcceptHrefInput): string {
  return live2dHref({
    characterId: input.characterId,
    projectId: input.projectId,
    versionId: input.versionId,
    stage: 'psd'
  })
}
