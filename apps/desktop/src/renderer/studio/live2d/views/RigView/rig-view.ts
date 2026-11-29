import {
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  markRigBound,
  validateRigDocument,
  type Live2DLayerDocumentState,
  type Live2DLayerDocumentItem,
  type Live2DRigDocumentState,
  type RecordModelStageValidationInput
} from '@agent2live/contracts'
import type { Live2DProbe } from '@agent2live/live2d-runtime'
import type { Live2DDocumentDto, Live2DEditRunDto, ModelBuildDto } from '../../api/types'

export type RigProbeId = 'idle' | 'blink' | 'speaking' | 'expression' | 'motion'

export interface RigProbeRow {
  id: RigProbeId
  label: string
  supported: boolean
  required: boolean
  passed: boolean
  detail: string
}

export interface RigProbePlan {
  modelLoaded: boolean
  idlePassed: boolean
  /** 运行时读到的参数集合；服务端交付门禁按它与静态必需参数核对。 */
  parameterIds: string[]
  rows: RigProbeRow[]
}

/** 探针证据绑定到具体构建与输入快照；构建或文档变化后旧证据不能继续使用。 */
export interface RigProbeRecord {
  buildId: string
  inputHash: string
  modelUrl: string
  probe: Live2DProbe
}

export interface RigProbeIdentity {
  buildId: string
  inputHash: string
}

export interface RigHandoffGate {
  ready: boolean
  reason: string | null
}

export interface RigPartRow {
  id: string
  layerIds: string[]
  layerNames: string[]
  missingLayerIds: string[]
  parentId: string | null
}

export interface RigCandidateSummary {
  parameterCount: number
  partCount: number
  passed: boolean
  blockers: string[]
  warnings: string[]
  summary: string | null
}

export type RigBuildPhase =
  | 'none'
  | 'queued'
  | 'running'
  | 'validation_pending'
  | 'handoff_ready'
  | 'failed'
  | 'unknown_outcome'

export type RigBuildTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface RigBuildEvidence {
  schemaVersion: string | null
  entry: string | null
  mocVersion: number | null
  code: string | null
  warnings: string[]
  phases: string[]
  partialFiles: string[]
  processExited: boolean | null
  binderVersion: string | null
  durationMs: number | null
}

export interface RigBuildProgress {
  phase: RigBuildPhase
  label: string
  tone: RigBuildTone
  detail: string
  awaitingStageValidation: boolean
  isBinderSuccess: boolean
  evidence: RigBuildEvidence
}

export interface RigBuildStartInput {
  versionStage: string | null
  layerState: Live2DLayerDocumentState | null
  rigState: Live2DRigDocumentState | null
  layerContentHash: string | null
  starting: boolean
}

export const RIG_PROBE_LABELS: Record<RigProbeId, string> = {
  idle: '待机',
  blink: '眨眼',
  speaking: '口型',
  expression: '表情',
  motion: '动作组'
}

const BUILD_ALLOWED_STAGES: ReadonlySet<string> = new Set(['psd', 'rig'])

const PREVIEWABLE_STATUSES: ReadonlySet<ModelBuildDto['status']> = new Set([
  'validation_pending',
  'handoff_ready'
])

const STAGE_VALIDATION_SCHEMA = 'live2d-stage-validation/1'

const BUILD_VALIDATION_SCHEMA = 'live2d-build-validation/1'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function probePassed(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  return isRecord(value) && value['passed'] === true
}

function motionCount(probe: Live2DProbe): number {
  return Object.values(probe.motionGroups).reduce((total, count) => total + count, 0)
}

/**
 * 探针能力来自模型自身声明：参数决定眨眼与口型，动作组和表情决定相应探针是否必需。
 * 缺失能力只禁用对应探针，不把完整模型应有的能力强行判为失败。
 */
export function rigProbePlan(probe: Live2DProbe): RigProbePlan {
  const parameters = new Set(probe.parameterIds)
  const hasEyes = parameters.has('ParamEyeLOpen') && parameters.has('ParamEyeROpen')
  const hasMouth = parameters.has('ParamMouthOpenY')
  const motions = motionCount(probe)
  const hasExpressions = probe.expressions.length > 0
  const rows: RigProbeRow[] = [
    {
      id: 'idle',
      label: RIG_PROBE_LABELS.idle,
      supported: true,
      required: true,
      passed: probe.idleStarted,
      detail: probe.idleStarted ? 'Idle 动作已启动' : 'Idle 动作未启动'
    },
    {
      id: 'blink',
      label: RIG_PROBE_LABELS.blink,
      supported: hasEyes,
      required: hasEyes,
      passed: hasEyes,
      detail: hasEyes ? '检测到左右眼开合参数' : '缺少 ParamEyeLOpen/ParamEyeROpen'
    },
    {
      id: 'speaking',
      label: RIG_PROBE_LABELS.speaking,
      supported: hasMouth,
      required: hasMouth,
      passed: hasMouth,
      detail: hasMouth ? '检测到 ParamMouthOpenY' : '缺少 ParamMouthOpenY'
    },
    {
      id: 'expression',
      label: RIG_PROBE_LABELS.expression,
      supported: hasExpressions,
      required: hasExpressions,
      passed: hasExpressions,
      detail: hasExpressions ? `${probe.expressions.length} 个表情可用` : '模型没有表情定义'
    },
    {
      id: 'motion',
      label: RIG_PROBE_LABELS.motion,
      supported: motions > 0,
      required: motions > 0,
      passed: motions > 0,
      detail: motions > 0 ? `${Object.keys(probe.motionGroups).length} 个动作组` : '模型没有动作组'
    }
  ]
  return { modelLoaded: true, idlePassed: probe.idleStarted, parameterIds: [...probe.parameterIds], rows }
}

/** 提交给服务端的证据只保留每项探针的通过标记与是否必需，避免夹带无法复核的字段。 */
export function stageValidationInputFromPlan(plan: RigProbePlan): RecordModelStageValidationInput {
  const probes: Record<string, { passed: boolean; required: boolean }> = {}
  for (const row of plan.rows) {
    probes[row.id] = { passed: row.passed, required: row.required }
  }
  return {
    modelLoaded: plan.modelLoaded,
    idlePassed: plan.idlePassed,
    probes,
    parameterIds: [...plan.parameterIds]
  }
}

export function rigProbeRecordMatchesBuild(
  record: RigProbeRecord | null,
  build: ModelBuildDto | null
): boolean {
  if (record === null || build === null) return false
  return record.buildId === build.id && record.inputHash === build.inputHash
}

/** 体验证据必须先来自当前构建，且所有必需探针通过；空闲构建不能提交历史证据。 */
export function stageValidationBlockReason(
  plan: RigProbePlan | null,
  record: RigProbeRecord | null,
  build: ModelBuildDto | null
): string | null {
  if (build === null) return '还没有可验收的构建。'
  if (build.status !== 'validation_pending') {
    return '构建尚未进入等待验收状态，不能提交体验证据。'
  }
  if (record === null) return '模型尚未加载，先运行体验探针。'
  if (record.buildId !== build.id || record.inputHash !== build.inputHash) {
    return '探针证据来自其他构建，请重新运行体验探针。'
  }
  if (plan === null) return '体验探针尚未运行。'
  if (!plan.idlePassed) return '待机动作没有启动，请先修复 Idle 动作。'
  const failed = plan.rows.find((row) => row.required && !row.passed)
  if (failed !== undefined) return `体验探针未通过：${failed.label}`
  return null
}

/**
 * 交付门禁只认保存到构建行的体验证据：Binder 成功留下的静态校验摘要不是验收证据，
 * 构建、输入或状态任一变化都会让旧证据失效。
 */
export function handoffGate(
  build: ModelBuildDto | null,
  identity: RigProbeIdentity | null,
  requiredProbeIds: readonly string[] = ['idle']
): RigHandoffGate {
  if (build === null) return { ready: false, reason: '没有可交付的构建。' }
  if (identity === null) return { ready: false, reason: '先提交体验验收证据。' }
  if (build.id !== identity.buildId) {
    return { ready: false, reason: '构建已变化，请重新验收当前构建。' }
  }
  if (build.inputHash !== identity.inputHash) {
    return { ready: false, reason: '构建输入已变化，请重新构建并验收。' }
  }
  if (build.status !== 'validation_pending') {
    return {
      ready: false,
      reason: build.status === 'handoff_ready' ? '构建已标记交付就绪。' : '构建不在待验收状态。'
    }
  }
  const evidence = build.stageValidation
  if (evidence['schemaVersion'] !== STAGE_VALIDATION_SCHEMA) {
    return { ready: false, reason: '构建还没有通过体验验收。' }
  }
  if (evidence['modelLoaded'] !== true) {
    return { ready: false, reason: '模型加载证据缺失。' }
  }
  if (evidence['idlePassed'] !== true) {
    return { ready: false, reason: '待机探针没有通过。' }
  }
  const probes = isRecord(evidence['probes']) ? evidence['probes'] : null
  if (probes === null) return { ready: false, reason: '体验探针证据缺失。' }
  const required = new Set<string>(['idle', ...requiredProbeIds])
  for (const name of required) {
    if (!probePassed(probes[name])) return { ready: false, reason: `必需探针未通过：${name}` }
  }
  return { ready: true, reason: null }
}

export function readRigDocumentState(document: Live2DDocumentDto | null): Live2DRigDocumentState | null {
  if (document === null) return null
  const parsed = live2dRigDocumentStateSchema.safeParse(document.state)
  return parsed.success ? parsed.data : null
}

export function readRigLayerState(document: Live2DDocumentDto | null): Live2DLayerDocumentState | null {
  if (document === null) return null
  const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
  return parsed.success ? parsed.data : null
}

/** 绑定只记录依赖的图层内容 hash；hash 不一致或重绑标记存在时都不能进入构建。 */
export function rigStaleWarning(
  state: Live2DRigDocumentState | null,
  layerContentHash: string | null
): string | null {
  if (state === null) return '绑定文档无法读取，无法确认图层依赖。'
  if (layerContentHash === null) return '图层文档尚未加载，无法确认绑定。'
  if (state.needsRebind) {
    return '图层内容已变化，绑定与当前图层内容不一致，需要重新标记绑定。'
  }
  if (state.sourceLayerContentHash === null) return '绑定文档还没有确认图层内容。'
  if (state.sourceLayerContentHash !== layerContentHash) {
    return '绑定与当前图层内容不一致，需要重新标记绑定。'
  }
  return null
}

/** 标记完成写入当前图层 hash，并以最新图层条目重算验证结论。 */
export function boundRigState(
  state: Live2DRigDocumentState,
  layerContentHash: string,
  layerItems: readonly Live2DLayerDocumentItem[] | null
): Live2DRigDocumentState {
  const bound = markRigBound(state, layerContentHash)
  return { ...bound, validation: validateRigDocument(bound, layerItems) }
}

export function rigPartRows(
  state: Live2DRigDocumentState,
  layerItems: readonly Live2DLayerDocumentItem[]
): RigPartRow[] {
  const names = new Map(layerItems.map((item) => [item.id, item.name]))
  const known = new Set(names.keys())
  return state.parts.map((part) => ({
    id: part.id,
    layerIds: [...part.layerIds],
    layerNames: part.layerIds.flatMap((layerId) => {
      const name = names.get(layerId)
      return name === undefined ? [] : [name]
    }),
    missingLayerIds: part.layerIds.filter((layerId) => !known.has(layerId)),
    parentId: part.parentId
  }))
}

/** 采用前必须同时满足运行状态、候选基底与绑定结构；旧基底候选只保留供回看。 */
export function rigCandidateAcceptBlockReason(
  candidate: Live2DEditRunDto,
  document: Live2DDocumentDto | null,
  layerState: Live2DLayerDocumentState | null
): string | null {
  if (document === null) return '绑定文档尚未加载。'
  if (candidate.status === 'stale') return '基准绑定文档已变化，请重新运行绑定助手。'
  if (candidate.status !== 'preview_ready') return '候选尚未就绪。'
  if (candidate.documentId !== document.id) return '候选不属于当前绑定文档。'
  if (candidate.baseContentHash !== document.contentHash) {
    return '候选基于旧的绑定内容，请重新运行绑定助手。'
  }
  if (candidate.baseRowVersion !== document.rowVersion) {
    return '候选基于旧的文档版本，请重新运行绑定助手。'
  }
  const parsed = live2dRigDocumentStateSchema.safeParse(candidate.candidateState)
  if (!parsed.success) return '候选内容无法读取。'
  const validation = validateRigDocument(parsed.data, layerState?.items ?? null)
  if (validation.passed) return null
  if (validation.blockers.some((blocker) => blocker.includes('unknown layer'))) {
    return '候选引用了图层文档之外的图层。'
  }
  return `候选未通过验证：${validation.blockers[0] ?? '结构无效'}。`
}

export function rigCandidateSummary(
  candidate: Live2DEditRunDto,
  layerState: Live2DLayerDocumentState | null
): RigCandidateSummary | null {
  const parsed = live2dRigDocumentStateSchema.safeParse(candidate.candidateState)
  if (!parsed.success) return null
  const validation = validateRigDocument(parsed.data, layerState?.items ?? null)
  const summary = candidate.evidence.summary
  return {
    parameterCount: parsed.data.parameters.length,
    partCount: parsed.data.parts.length,
    passed: validation.passed,
    blockers: validation.blockers,
    warnings: validation.warnings,
    summary: typeof summary === 'string' && summary.length > 0 ? summary : null
  }
}

function failurePhases(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const phases: string[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry['step'] !== 'string') continue
    const status = entry['status'] === 'ok' ? '完成' : entry['status'] === 'failed' ? '失败' : '未知'
    const code = typeof entry['code'] === 'string' ? `（${entry['code']}）` : ''
    phases.push(`${entry['step']} ${status}${code}`)
  }
  return phases
}

function failureFiles(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) =>
    isRecord(entry) && typeof entry['relativePath'] === 'string' ? [entry['relativePath']] : []
  )
}

function buildEvidence(build: ModelBuildDto | null): RigBuildEvidence {
  const evidence = build?.stageValidation ?? {}
  const staticEvidence = isRecord(evidence['staticValidation']) ? evidence['staticValidation'] : {}
  const staticSchema = staticEvidence['schemaVersion'] === BUILD_VALIDATION_SCHEMA ? staticEvidence : {}
  const schemaVersion = typeof evidence['schemaVersion'] === 'string' ? evidence['schemaVersion'] : null
  const warnings = new Set([...stringList(evidence['warnings']), ...stringList(staticSchema['warnings'])])
  return {
    schemaVersion,
    entry:
      typeof evidence['entry'] === 'string'
        ? evidence['entry']
        : typeof staticSchema['entry'] === 'string'
          ? staticSchema['entry']
          : null,
    mocVersion:
      typeof evidence['mocVersion'] === 'number'
        ? evidence['mocVersion']
        : typeof staticSchema['mocVersion'] === 'number'
          ? staticSchema['mocVersion']
          : null,
    code: typeof evidence['code'] === 'string' ? evidence['code'] : null,
    warnings: [...warnings],
    phases: failurePhases(evidence['phases']),
    partialFiles: failureFiles(evidence['partialFiles']),
    processExited: typeof evidence['processExited'] === 'boolean' ? evidence['processExited'] : null,
    binderVersion: typeof evidence['binderVersion'] === 'string' ? evidence['binderVersion'] : null,
    durationMs: typeof evidence['durationMs'] === 'number' ? evidence['durationMs'] : null
  }
}

/**
 * 构建状态只描述构建与验收进度：Binder 产出的模型仍停留在等待体验验收，
 * 交付就绪与桌宠加载都不由构建成功本身推导。
 */
export function buildProgressState(build: ModelBuildDto | null): RigBuildProgress {
  const evidence = buildEvidence(build)
  const imported = build?.sourceKind === 'external_import'
  const base = {
    awaitingStageValidation: false,
    isBinderSuccess: false,
    evidence
  }
  if (build === null) {
    return {
      ...base,
      phase: 'none',
      label: '还没有构建',
      tone: 'neutral',
      detail: '标记绑定完成后可以开始构建。'
    }
  }
  switch (build.status) {
    case 'queued':
      return { ...base, phase: 'queued', label: '构建排队中', tone: 'accent', detail: '任务已入队。' }
    case 'running':
      return {
        ...base,
        phase: 'running',
        label: 'Binder 构建中',
        tone: 'accent',
        detail: 'PSD 正在转换为模型文件。'
      }
    case 'validation_pending':
      if (evidence.schemaVersion === STAGE_VALIDATION_SCHEMA) {
        return {
          ...base,
          phase: 'validation_pending',
          label: '体验验收已记录，等待交付确认',
          tone: 'accent',
          detail: '当前构建已有体验证据，可以确认交付就绪。'
        }
      }
      return {
        ...base,
        phase: 'validation_pending',
        label: '模型已生成，等待体验验收',
        tone: 'warning',
        detail: imported
          ? '导入模型已通过静态校验，完成体验验收后才能确认交付。'
          : 'Binder 成功只代表产物通过静态校验，不等于可以交付。',
        awaitingStageValidation: true,
        isBinderSuccess: !imported && evidence.schemaVersion === BUILD_VALIDATION_SCHEMA
      }
    case 'handoff_ready':
      return {
        ...base,
        phase: 'handoff_ready',
        label: '已标记交付就绪',
        tone: 'success',
        detail: '桌宠是否加载由桌宠端确认。'
      }
    case 'failed':
      return {
        ...base,
        phase: 'failed',
        label: '构建失败',
        tone: 'danger',
        detail: evidence.code ?? 'Binder 未完成构建。'
      }
    case 'unknown_outcome':
      return {
        ...base,
        phase: 'unknown_outcome',
        label: '构建结果未知',
        tone: 'danger',
        detail: 'Binder 超时或状态无法确认；运行目录保持原样供排查。'
      }
    default:
      return {
        ...base,
        phase: 'none',
        label: '未知构建状态',
        tone: 'neutral',
        detail: `构建状态：${build.status}`
      }
  }
}

export function buildCanvasTransform(layerState: Live2DLayerDocumentState): Record<string, unknown> {
  return {
    width: layerState.width,
    height: layerState.height,
    offsetX: 0,
    offsetY: 0
  }
}

/** 开始构建要求版本阶段、绑定 hash 与 PSD 三者一致；任一不满足都给出可操作提示。 */
export function buildStartBlockReason(input: RigBuildStartInput): string | null {
  if (input.starting) return '构建任务正在进行。'
  if (input.versionStage === null || !BUILD_ALLOWED_STAGES.has(input.versionStage)) {
    return '当前版本阶段不允许开始构建。'
  }
  if (input.layerState === null) return '图层文档尚未加载。'
  const psdAssetId = input.layerState.bindingReadyPsdAssetId
  if (typeof psdAssetId !== 'string' || psdAssetId.length === 0) {
    return '图层文档还没有确认可绑定的 PSD。'
  }
  if (input.rigState === null) return '绑定文档无法读取，先修复绑定文档。'
  if (input.layerContentHash === null) return '图层文档尚未加载，无法确认绑定。'
  if (
    input.rigState.needsRebind ||
    input.rigState.sourceLayerContentHash === null ||
    input.rigState.sourceLayerContentHash !== input.layerContentHash
  ) {
    return '绑定与当前图层内容不一致，先标记绑定完成。'
  }
  return null
}

export function isPreviewableBuild(build: ModelBuildDto | null): build is ModelBuildDto {
  return build !== null && PREVIEWABLE_STATUSES.has(build.status)
}

/** 外部导入与 Binder 构建共用状态机，界面只按来源区分产物说明。 */
export function buildSourceLabel(build: ModelBuildDto): string {
  return build.sourceKind === 'external_import' ? '外部模型包' : 'PSD2Live Binder'
}

/** 默认展示仍待验收的构建；没有待验收记录时退回最新构建或已标记交付的构建。 */
export function defaultBuildId(builds: readonly ModelBuildDto[]): string | null {
  const pending = builds.find((build) => build.status === 'validation_pending')
  if (pending !== undefined) return pending.id
  const active = builds.find((build) => build.status === 'queued' || build.status === 'running')
  if (active !== undefined) return active.id
  const ready = builds.find((build) => build.status === 'handoff_ready')
  if (ready !== undefined) return ready.id
  return builds[0]?.id ?? null
}
