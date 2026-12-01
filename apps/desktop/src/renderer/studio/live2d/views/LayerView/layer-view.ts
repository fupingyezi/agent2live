import {
  isTerminalRunStatus,
  LAYER_ROLES,
  LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  REQUIRED_LAYER_ROLES,
  live2dLayerDocumentStateSchema,
  type AgentRunStatus,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerPreviewSpace,
  type Live2DLayerRole,
  type RequiredLive2DLayerRole
} from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto, Live2DLayerRunDto } from '../../api/types'
import { live2dHref } from '../../view-state'
import type { StageGateItem } from '../../components/layout/stage-gates'

/** 图层页只有这六种呈现状态；任一输入组合都必须落到其中一种。 */
export type LayerPagePhase = 'empty' | 'uploading' | 'decomposing' | 'preview_ready' | 'blocked' | 'failed'

/** 中心画布与页面共用同一组阶段，别名避免对外接口出现第二套状态命名。 */
export type LayerViewPhase = LayerPagePhase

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
  /** 图层文档本身有效即视为已有图层；导入路径直接写文档，不依赖候选行。 */
  layersDocument?: Live2DDocumentDto | null
}

export interface LayerCandidateSummary {
  layerCount: number
  rolesPresent: Live2DLayerRole[]
  rolesMissing: RequiredLive2DLayerRole[]
  blockers: string[]
  warnings: string[]
  passed: boolean
}

/** 预览图在画布中的相对位置（0..1），供叠层合成按百分比定位。 */
export interface LayerPreviewFrame {
  left: number
  top: number
  width: number
  height: number
}

export interface LayerCandidatePreviewLayer {
  id: string
  name: string
  role: Live2DLayerRole
  previewAssetId: string
  visible: boolean
  opacity: number
  frame: LayerPreviewFrame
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
  const value = preparationDoc?.state.boardArtAssetId ?? preparationDoc?.state.layerReadyArtAssetId
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function preparationUsesSourceDirectly(preparationDoc: Live2DDocumentDto | null): boolean {
  return preparationDoc?.state.useSourceDirectly === true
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

/** 只接受通过文档 schema 的图层内容；新版本的初始文档是空对象，不算已有图层。 */
export function layerDocumentState(document: Live2DDocumentDto | null): Live2DLayerDocumentState | null {
  if (document === null || document.kind !== 'layers') return null
  return readLayerState(document.state)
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

/**
 * 图层空间预览只覆盖图层包围盒，叠层预览必须按文档比例把每一层放回原位置；
 * 旧文档的整篇文档尺寸预览仍铺满画布。
 */
export function layerPreviewFrame(
  state: Live2DLayerDocumentState,
  item: Live2DLayerDocumentItem,
  previewSpace: Live2DLayerPreviewSpace
): LayerPreviewFrame {
  if (previewSpace !== 'layer') return { left: 0, top: 0, width: 1, height: 1 }
  return {
    left: item.bbox[0] / state.width,
    top: item.bbox[1] / state.height,
    width: (item.bbox[2] - item.bbox[0]) / state.width,
    height: (item.bbox[3] - item.bbox[1]) / state.height
  }
}

/** 合成预览由候选后置资产中不属于任一层预览的 id 推断，缺省时只展示逐层预览。 */
export function layerCandidatePreviews(candidate: Live2DEditRunDto): LayerCandidatePreviews | null {
  const state = candidateLayerState(candidate)
  if (state === null) return null
  const previewSpace = state.previewSpace ?? 'document'
  const layerPreviewIds = new Set(state.items.map((item) => item.previewAssetId))
  return {
    compositeAssetId: candidate.afterAssetIds.find((assetId) => !layerPreviewIds.has(assetId)) ?? null,
    layers: state.items.map((item) => ({
      id: item.id,
      name: item.name,
      role: item.role,
      previewAssetId: item.previewAssetId,
      visible: item.visible,
      opacity: item.opacity,
      frame: layerPreviewFrame(state, item, previewSpace)
    }))
  }
}

function candidateStateReady(candidate: Live2DEditRunDto): boolean {
  if (candidate.status !== 'preview_ready' && candidate.status !== 'accepted') return false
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

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function firstString(records: ReadonlyArray<Record<string, unknown> | null>, key: string): string | null {
  for (const record of records) {
    const value = record?.[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

function firstNumber(records: ReadonlyArray<Record<string, unknown> | null>, key: string): number | null {
  for (const record of records) {
    const value = record?.[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return null
}

function firstLayerRoles(
  records: ReadonlyArray<Record<string, unknown> | null>,
  key: string
): Live2DLayerRole[] {
  for (const record of records) {
    const value = record?.[key]
    if (!Array.isArray(value)) continue
    const roles = value.filter(
      (entry): entry is Live2DLayerRole =>
        typeof entry === 'string' && (LAYER_ROLES as readonly string[]).includes(entry)
    )
    if (roles.length > 0) return roles
  }
  return []
}

/** 阶段事实条与合成检查需要的画布、分解参数；缺字段返回 null，由视图显示“未记录”而不是补默认值。 */
export interface LayerStageFacts {
  width: number | null
  height: number | null
  providerMode: string | null
  providerVersion: string | null
  elapsedMs: number | null
  feather: number | null
  minLayerAreaPx2: number | null
  compositeErrorPercent: number | null
  occludedRegions: number | null
  missingRiskRegions: number | null
  compositionNote: string | null
  issueLayerRoles: Live2DLayerRole[]
  featherPx: number | null
  radiusPx: number | null
}

export function layerStageFacts(
  document: Live2DDocumentDto | null,
  candidate: Live2DEditRunDto | null
): LayerStageFacts {
  const candidateState = candidate === null ? null : candidateLayerState(candidate)
  const documentState = document === null ? null : readLayerState(document.state)
  const state = candidateState ?? documentState
  const evidence = candidate === null ? null : recordOf(candidate.evidence)
  const context = candidate === null ? null : recordOf(candidate.context)
  const parameters = recordOf(evidence?.['parameters'])

  return {
    width: state?.width ?? null,
    height: state?.height ?? null,
    providerMode: firstString([evidence, context], 'providerMode'),
    providerVersion: firstString([evidence, context], 'providerVersion'),
    elapsedMs: firstNumber([evidence], 'elapsedMs'),
    feather:
      firstNumber([parameters, evidence, context], 'feather') ??
      firstNumber([parameters, evidence, context], 'featherPx'),
    minLayerAreaPx2:
      firstNumber([parameters, evidence, context], 'minLayerAreaPx2') ??
      firstNumber([parameters, evidence, context], 'minLayerArea'),
    compositeErrorPercent:
      firstNumber([parameters, evidence, context], 'compositeErrorPercent') ??
      firstNumber([parameters, evidence, context], 'compositeError'),
    occludedRegions:
      firstNumber([parameters, evidence, context], 'occludedRegions') ??
      firstNumber([parameters, evidence, context], 'occludedRegionCount') ??
      firstNumber([parameters, evidence, context], 'occlusionCount'),
    missingRiskRegions:
      firstNumber([parameters, evidence, context], 'missingRiskRegions') ??
      firstNumber([parameters, evidence, context], 'missingRiskCount'),
    compositionNote: firstString([parameters, evidence, context], 'compositionNote'),
    issueLayerRoles: firstLayerRoles([parameters, evidence, context], 'issueLayerRoles'),
    featherPx: firstNumber([parameters, evidence, context], 'featherPx'),
    radiusPx: firstNumber([parameters, evidence, context], 'radiusPx')
  }
}

function documentGate(document: Live2DDocumentDto | null): StageGateItem {
  if (document === null) {
    return {
      id: 'layer-document',
      label: '图层文档',
      status: 'pending',
      detail: '采用图层候选后写入图层文档。'
    }
  }
  const summary = layerSummary(document.state)
  if (summary === null) {
    return { id: 'layer-document', label: '图层文档', status: 'blocked', detail: '图层文档内容无法读取。' }
  }
  if (summary.rolesMissing.length > 0) {
    return {
      id: 'layer-document',
      label: '图层文档',
      status: 'blocked',
      detail: `缺少必需角色：${summary.rolesMissing.map(layerRoleLabel).join('、')}。`
    }
  }
  if (!summary.passed) {
    return { id: 'layer-document', label: '图层文档', status: 'blocked', detail: '图层文档未通过验证。' }
  }
  if (summary.warnings.length > 0) {
    return {
      id: 'layer-document',
      label: '图层文档',
      status: 'warning',
      detail: `${summary.warnings.length} 条警告。`
    }
  }
  return { id: 'layer-document', label: '图层文档', status: 'pass', detail: `${summary.layerCount} 层。` }
}

function candidateGate(
  document: Live2DDocumentDto | null,
  candidate: Live2DEditRunDto | null
): StageGateItem {
  if (candidate === null) {
    return { id: 'layer-candidate', label: '图层候选', status: 'pending', detail: '还没有可审查的候选。' }
  }
  const summary = layerSummary(candidate.candidateState)
  if (summary === null) {
    return { id: 'layer-candidate', label: '图层候选', status: 'blocked', detail: '候选内容无法读取。' }
  }
  if (candidate.status === 'accepted') {
    return { id: 'layer-candidate', label: '图层候选', status: 'pass', detail: '候选已采用。' }
  }
  if (candidate.status === 'stale') {
    return {
      id: 'layer-candidate',
      label: '图层候选',
      status: 'blocked',
      detail: '基准图层已变化，请重新导入或运行分解。'
    }
  }
  if (candidate.status === 'failed') {
    return {
      id: 'layer-candidate',
      label: '图层候选',
      status: 'blocked',
      detail: '候选生成失败，请重新导入或运行分解。'
    }
  }
  if (candidate.status === 'rejected') {
    return {
      id: 'layer-candidate',
      label: '图层候选',
      status: 'blocked',
      detail: '候选已被拒绝，请重新导入或运行分解。'
    }
  }
  const blockReason = candidateAcceptBlockReason(candidate, document)
  if (blockReason !== null) {
    return { id: 'layer-candidate', label: '图层候选', status: 'blocked', detail: blockReason }
  }
  if (summary.warnings.length > 0) {
    return {
      id: 'layer-candidate',
      label: '图层候选',
      status: 'warning',
      detail: `${summary.warnings.length} 条警告。`
    }
  }
  return {
    id: 'layer-candidate',
    label: '图层候选',
    status: 'pass',
    detail: `${summary.layerCount} 层候选可采用。`
  }
}

/** 验收条同时评估已接受的图层文档和当前选中的候选；前者缺失只算待处理，不阻塞候选审查。 */
export function layerGateItems(
  document: Live2DDocumentDto | null,
  candidate: Live2DEditRunDto | null
): StageGateItem[] {
  return [documentGate(document), candidateGate(document, candidate)]
}

export function layerPageState({
  preparationDoc,
  candidates,
  activeRun,
  layersDocument = null
}: LayerPageStateInput): LayerPagePhase {
  if (
    preparationLayerReadyAssetId(preparationDoc) === null &&
    !preparationUsesSourceDirectly(preparationDoc)
  ) {
    return 'empty'
  }
  if (activeRun !== null && !isTerminalRunStatus(activeRun.status)) {
    return activeRun.kind === 'psd_import' ? 'uploading' : 'decomposing'
  }
  if (activeRun !== null && FAILED_RUN_STATUSES.has(activeRun.status)) return 'failed'
  if (candidates.some(candidateStateReady)) return 'preview_ready'
  if (layerDocumentState(layersDocument) !== null) return 'preview_ready'
  return 'blocked'
}

/**
 * 把已写入的图层文档投影成候选视图，让画布与清单在不依赖候选行时也能展示当前图层。
 * 文档没有后置合成资产，合成视图按同一份图层状态叠层生成。
 */
export function layerDocumentView(
  document: Live2DDocumentDto,
  state: Live2DLayerDocumentState
): Live2DEditRunDto {
  return {
    id: `document-${document.id}`,
    agentRunId: '',
    documentId: document.id,
    intent: '当前图层文档',
    operationSource: 'manual',
    status: 'accepted',
    proposalSchema: LIVE2D_LAYER_DOCUMENT_SCHEMA,
    proposalHash: document.contentHash,
    baseRowVersion: document.rowVersion,
    baseContentHash: document.contentHash,
    context: {},
    candidateState: document.state,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    createdAt: document.updatedAt,
    finishedAt: document.updatedAt
  }
}

export interface LayerRestoredRun {
  id: string
  kind: LayerRunKind
  label: string
  status: AgentRunStatus
  createdAt: string
  errorCode: string | null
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
    if (resumable) {
      return {
        id: run.id,
        ...mapping,
        status: run.status,
        createdAt: run.createdAt,
        errorCode: run.errorCode
      }
    }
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
