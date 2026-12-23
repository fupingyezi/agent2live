import {
  boardExpressionRetryActionsSchema,
  boardReferenceAssetsSchema,
  facialExpressionPlanSchema,
  hashCanonical,
  LIVE2D_DOCUMENT_KINDS,
  live2dDecomposeProviderConfigSchema,
  live2dDecomposeParametersSchema,
  live2dLayerCutPathSchema,
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  layerOperationsSchema,
  rigOperationsSchema,
  targetRequirementsSchema,
  type BoardExpressionRetryAction,
  type BoardReferenceAsset,
  type FacialExpressionPlan,
  type LayerOperation,
  type Live2DDecomposeParameters,
  type Live2DDecomposeProviderConfig,
  type Live2DDocumentDto,
  type Live2DDocumentKind,
  type Live2DLayerCutPath,
  type RigOperation,
  type TargetRequirements
} from '@agent2live/contracts'
import { AgentRuntimeError, type ToolHandle } from '@agent2live/agent-runtime'
import type { AgentDomainRegistration } from '../../platform/agent/contracts'
export type { AgentDomainRegistration } from '../../platform/agent/contracts'
import { live2dAgentDefinitions } from './agent-definitions'
import { AppError } from '../../platform/errors'
import type { Live2DDocumentService } from './documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from './scope'

export { LIVE2D_DOCUMENT_AGENT_SCOPE } from './scope'

const SNAPSHOT_SCHEMA_VERSION = 'live2d-document-snapshot/1'

const MAX_REASON_LENGTH = 200

/** 上下文不一致是调用方输入问题：返回稳定的 REQUEST_INVALID，而不是落到 500。 */
function invalidSnapshot(reason: string): AppError {
  return new AppError('REQUEST_INVALID', { reason: reason.slice(0, MAX_REASON_LENGTH) })
}

/** 模型可见的文档快照：三份文档都来自同一版本，且已与存储状态隔离。 */
interface Live2DDocumentSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION
  projectVersionId: string
  documentId: string
  documentKind: Live2DDocumentKind
  /** 本次运行审计或读取的主体；来自 run 上下文而不是可被后续编辑改写的文档状态。 */
  subjectAssetId: string | null
  sourcePromptText: string | null
  feedback: string | null
  boardPromptHash: string | null
  generationSeq: number | null
  /** 角色板生图选定的供应商模型与尺寸；由宿主写入，工具不得自行漂移。 */
  imageProviderConnectionId: string | null
  imageModelId: string | null
  imageSize: string | null
  /** 本次运行冻结的 PSD 资产；只有图层导入运行携带。 */
  psdAssetId: string | null
  /** 分解运行冻结的准备文档、已接受立绘、提供方选择与分解参数；其余运行为 null。 */
  preparationDocumentId: string | null
  layerReadyArtAssetId: string | null
  providerMode: string | null
  providerConfig: Live2DDecomposeProviderConfig | null
  parameters: Live2DDecomposeParameters | null
  consentHash: string | null
  /** 图层助手运行冻结的用户意图、选区与目标层；非图层助手运行为空。 */
  intent: string | null
  /** 用户手画的权威切分线；仅当次运行为该类运行且用户画了线时存在。 */
  cutPath: Live2DLayerCutPath | null
  selectionMaskAssetId: string | null
  selectionLayerId: string | null
  targetLayerIds: string[]
  /** 绑定助手运行冻结的目标部件；其他运行为空。 */
  targetPartIds: string[]
  baseRowVersion: number | null
  baseContentHash: string | null
  /** 协调者交给验证子的待审操作；只来自运行上下文，不读取存储文档。 */
  pendingOperations: LayerOperation[] | null
  pendingRigOperations: RigOperation[] | null
  pinnedConstraints: unknown
  /** 角色板只读参考资产；只进入参考工具与投影，不作为自动分解输入。 */
  boardReferenceAssets: BoardReferenceAsset[]
  /** 图层状态运行冻结的允许参考资产 id；其他运行为 null。 */
  layerStateReferenceAssetIds: string[] | null
  /** 角色板表情单项重试冻结的主图资产、内容哈希与动作列表。 */
  retryMainAssetId: string | null
  retryMainHash: string | null
  retryActions: BoardExpressionRetryAction[] | null
  /** 脸部表情模式冻结的动作计划；通用状态与补层运行或旧运行为 null。 */
  facialPlan: FacialExpressionPlan | null
  /** 准备文档冻结的目标要求；缺失时为 null。 */
  targetRequirements: TargetRequirements | null
  /** 父协调者派发时写入的子任务说明；根 run 为空。 */
  task: string | null
  label: string | null
  documents: Record<Live2DDocumentKind, Live2DDocumentDto>
}

function requireContextString(context: Record<string, unknown>, key: string): string {
  const value = context[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a non-empty string`)
  }
  return value
}

/** 主体只由审计运行显式携带；其余运行为 null，出现即校验，避免空串被当作主体。 */
function optionalContextString(context: Record<string, unknown>, key: string): string | null {
  const value = context[key]
  if (value === undefined) return null
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a non-empty string`)
  }
  return value
}

/** 分解上下文由调用方决定是否携带；显式 null 表示本条运行不适用，空串仍视为输入错误。 */
function nullableContextString(context: Record<string, unknown>, key: string): string | null {
  const value = context[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a non-empty string`)
  }
  return value
}

/** 分解参数只来自运行上下文；出现但不符合 schema 说明快照被改写，不能退回缺省值。 */
function optionalDecomposeParameters(context: Record<string, unknown>): Live2DDecomposeParameters | null {
  const value = context.parameters
  if (value === undefined || value === null) return null
  const parsed = live2dDecomposeParametersSchema.safeParse(value)
  if (!parsed.success) throw invalidSnapshot('live2d see-through parameters are invalid')
  return parsed.data
}

/** 单次提供方覆盖来自冻结上下文；Token 引用与地址在运行后续阶段只读。 */
function optionalProviderConfig(context: Record<string, unknown>): Live2DDecomposeProviderConfig | null {
  const value = context.providerConfig
  if (value === undefined || value === null) return null
  const parsed = live2dDecomposeProviderConfigSchema.safeParse(value)
  if (!parsed.success) throw invalidSnapshot('live2d see-through providerConfig is invalid')
  return parsed.data
}

function requireDocumentKind(value: unknown): Live2DDocumentKind {
  if (typeof value !== 'string' || !LIVE2D_DOCUMENT_KINDS.includes(value as Live2DDocumentKind)) {
    throw invalidSnapshot(
      `live2d snapshot context documentKind must be one of ${LIVE2D_DOCUMENT_KINDS.join(', ')}`
    )
  }
  return value as Live2DDocumentKind
}

function optionalTargetLayerIds(context: Record<string, unknown>): string[] {
  const value = context.targetLayerIds
  if (value === undefined) return []
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    value.some((entry) => typeof entry !== 'string' || entry.length === 0)
  ) {
    throw invalidSnapshot('live2d snapshot context targetLayerIds must be a string array')
  }
  return value as string[]
}

function optionalTargetPartIds(context: Record<string, unknown>): string[] {
  const value = context.targetPartIds
  if (value === undefined) return []
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    value.some((entry) => typeof entry !== 'string' || entry.length === 0)
  ) {
    throw invalidSnapshot('live2d snapshot context targetPartIds must be a string array')
  }
  return value as string[]
}

function optionalRowVersion(context: Record<string, unknown>): number | null {
  const value = context.baseRowVersion
  if (value === undefined) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidSnapshot('live2d snapshot context baseRowVersion must be a positive integer')
  }
  return value
}

function optionalContentHash(context: Record<string, unknown>): string | null {
  const value = context.baseContentHash
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw invalidSnapshot('live2d snapshot context baseContentHash must be a sha256 hash')
  }
  return value
}

function optionalPositiveInteger(context: Record<string, unknown>, key: string): number | null {
  const value = context[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a positive integer`)
  }
  return value
}

function optionalPendingOperations(context: Record<string, unknown>): LayerOperation[] | null {
  const value = context.operations
  if (value === undefined) return null
  const parsed = layerOperationsSchema.safeParse(value)
  if (!parsed.success) {
    throw invalidSnapshot('live2d snapshot context operations must be valid layer operations')
  }
  return parsed.data
}

function optionalBoardReferenceAssets(context: Record<string, unknown>): BoardReferenceAsset[] {
  const value = context.boardReferenceAssets
  if (value === undefined || value === null) return []
  const parsed = boardReferenceAssetsSchema.safeParse(value)
  if (!parsed.success) throw invalidSnapshot('live2d snapshot context boardReferenceAssets is invalid')
  return parsed.data
}

function optionalNullableStringArray(context: Record<string, unknown>, key: string): string[] | null {
  const value = context[key]
  if (value === undefined || value === null) return null
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    value.some((entry) => typeof entry !== 'string' || entry.length === 0)
  ) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a string array`)
  }
  return value as string[]
}

function optionalTargetRequirements(context: Record<string, unknown>): TargetRequirements | null {
  const value = context.target
  if (value === undefined || value === null) return null
  const parsed = targetRequirementsSchema.safeParse(value)
  if (!parsed.success) throw invalidSnapshot('live2d snapshot context target is invalid')
  return parsed.data
}

function optionalRetryActions(context: Record<string, unknown>): BoardExpressionRetryAction[] | null {
  const value = context.retryActions
  if (value === undefined || value === null) return null
  const parsed = boardExpressionRetryActionsSchema.safeParse(value)
  if (!parsed.success) throw invalidSnapshot('live2d snapshot context retryActions is invalid')
  return parsed.data
}

function optionalFacialPlan(context: Record<string, unknown>): FacialExpressionPlan | null {
  const value = context.facialPlan
  if (value === undefined || value === null) return null
  const parsed = facialExpressionPlanSchema.safeParse(value)
  if (!parsed.success) throw invalidSnapshot('live2d snapshot context facialPlan is invalid')
  return parsed.data
}

function optionalPendingRigOperations(context: Record<string, unknown>): RigOperation[] | null {
  const value = context.operations
  if (value === undefined) return null
  const parsed = rigOperationsSchema.safeParse(value)
  if (!parsed.success) {
    throw invalidSnapshot('live2d snapshot context operations must be valid rig operations')
  }
  return parsed.data
}

/** 图层/绑定意图与准备反馈是用户在会话里输入的正文；其他运行没有用户输入。 */
function extractLive2dUserMessage(context: Record<string, unknown>): string | null {
  for (const key of ['intent', 'feedback']) {
    const value = context[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

const FROZEN_CHILD_KEYS = [
  'projectVersionId',
  'documentId',
  'documentKind',
  'intent',
  'cutPath',
  'selectionMaskAssetId',
  'selectionLayerId',
  'sourceArtAssetId',
  'targetLayerIds',
  'targetPartIds',
  'facialPlan',
  'baseRowVersion',
  'baseContentHash'
] as const

function contentHashOf(documents: Live2DDocumentService, documentId: string): string | null {
  try {
    return documents.get(documentId).contentHash
  } catch {
    return null
  }
}

function freezeChildContext(
  parentContext: Record<string, unknown>,
  childContext: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...childContext }
  for (const key of FROZEN_CHILD_KEYS) {
    if (!(key in parentContext)) continue
    const frozen = parentContext[key]
    if (key in next && hashCanonical(next[key]) !== hashCanonical(frozen)) {
      throw new AgentRuntimeError('AGENT_PIPELINE_CONTEXT_MISMATCH', { key })
    }
    next[key] = frozen
  }
  return next
}

function optionalCutPath(context: Record<string, unknown>): Live2DLayerCutPath | null {
  const raw = context.cutPath
  if (raw === undefined || raw === null) return null
  const parsed = live2dLayerCutPathSchema.safeParse(raw)
  if (!parsed.success) throw invalidSnapshot('live2d snapshot context cutPath is invalid')
  return parsed.data
}

/** 图层助手的目标层只能来自冻结文档；跨文档或陈旧的图层 id 在创建运行前即拒绝。 */
function requireSnapshotTargetLayers(
  documentKind: Live2DDocumentKind,
  layers: Live2DDocumentDto,
  targetLayerIds: readonly string[]
): void {
  if (targetLayerIds.length === 0) return
  if (documentKind !== 'layers') {
    throw invalidSnapshot('live2d layer agent context requires a layers document')
  }
  const layerState = live2dLayerDocumentStateSchema.safeParse(layers.state)
  if (!layerState.success) {
    throw invalidSnapshot('live2d layer agent context requires a valid layer state')
  }
  const known = new Set(layerState.data.items.map((item) => item.id))
  const foreign = targetLayerIds.filter((layerId) => !known.has(layerId))
  if (foreign.length > 0) {
    throw invalidSnapshot(`live2d layer agent target is not in the document: ${foreign.join(', ')}`)
  }
}

/** 绑定助手的目标部件同样只来自冻结绑定文档，跨版本或陈旧部件 id 在发起运行前拒绝。 */
function requireSnapshotTargetParts(
  documentKind: Live2DDocumentKind,
  rig: Live2DDocumentDto,
  targetPartIds: readonly string[]
): void {
  if (targetPartIds.length === 0) return
  if (documentKind !== 'rig') {
    throw invalidSnapshot('live2d rig agent context requires a rig document')
  }
  const rigState = live2dRigDocumentStateSchema.safeParse(rig.state)
  if (!rigState.success) {
    throw invalidSnapshot('live2d rig agent context requires a valid rig state')
  }
  const known = new Set(rigState.data.parts.map((part) => part.id))
  const foreign = targetPartIds.filter((partId) => !known.has(partId))
  if (foreign.length > 0) {
    throw invalidSnapshot(`live2d rig agent target is not in the document: ${foreign.join(', ')}`)
  }
}

/**
 * Live2D 文档领域：scope 是单个文档，快照固定同一版本的准备、图层与绑定三份文档。
 * 上下文声明的文档、种类与版本必须与数据库当前行一致，基底 hash 只由服务端读取。
 */
export function createLive2DHostDomain(input: {
  documents: Live2DDocumentService
  tools?: readonly ToolHandle[]
}): AgentDomainRegistration {
  const { documents } = input

  return {
    scopeKind: LIVE2D_DOCUMENT_AGENT_SCOPE,
    definitions: live2dAgentDefinitions,
    tools: input.tools ?? [],
    extractUserMessage: extractLive2dUserMessage,
    freezeChildContext,
    async resolveSnapshot(scopeId, context) {
      const documentId = requireContextString(context, 'documentId')
      if (documentId !== scopeId) {
        throw invalidSnapshot(
          `live2d snapshot context documentId ${documentId} does not match scope ${scopeId}`
        )
      }
      const documentKind = requireDocumentKind(context.documentKind)
      const projectVersionId = requireContextString(context, 'projectVersionId')
      const subjectAssetId = optionalContextString(context, 'subjectAssetId')
      const sourcePromptText = nullableContextString(context, 'sourcePromptText')
      const feedback = nullableContextString(context, 'feedback')
      const boardPromptHash = nullableContextString(context, 'boardPromptHash')
      const generationSeq = optionalPositiveInteger(context, 'generationSeq')
      const imageProviderConnectionId = nullableContextString(context, 'imageProviderConnectionId')
      const imageModelId = nullableContextString(context, 'imageModelId')
      const imageSize = nullableContextString(context, 'imageSize')
      const psdAssetId = optionalContextString(context, 'psdAssetId')
      const preparationDocumentId = nullableContextString(context, 'preparationDocumentId')
      const layerReadyArtAssetId = nullableContextString(context, 'layerReadyArtAssetId')
      const providerMode = nullableContextString(context, 'providerMode')
      const providerConfig = optionalProviderConfig(context)
      const parameters = optionalDecomposeParameters(context)
      const consentHash = nullableContextString(context, 'consentHash')
      const intent = nullableContextString(context, 'intent')
      const cutPath = optionalCutPath(context)
      const selectionMaskAssetId = nullableContextString(context, 'selectionMaskAssetId')
      const selectionLayerId = nullableContextString(context, 'selectionLayerId')
      const targetLayerIds = optionalTargetLayerIds(context)
      const targetPartIds = optionalTargetPartIds(context)
      const baseRowVersion = optionalRowVersion(context)
      const baseContentHash = optionalContentHash(context)
      const pendingOperations = documentKind === 'rig' ? null : optionalPendingOperations(context)
      const pendingRigOperations = documentKind === 'rig' ? optionalPendingRigOperations(context) : null
      const pinnedConstraints = context.pinnedConstraints === undefined ? null : context.pinnedConstraints
      const boardReferenceAssets = optionalBoardReferenceAssets(context)
      const layerStateReferenceAssetIds = optionalNullableStringArray(context, 'layerStateReferenceAssetIds')
      const retryMainAssetId = nullableContextString(context, 'retryMainAssetId')
      const retryMainHash = nullableContextString(context, 'retryMainHash')
      const retryActions = optionalRetryActions(context)
      const facialPlan = optionalFacialPlan(context)
      const targetRequirements = optionalTargetRequirements(context)
      const task = nullableContextString(context, 'task')
      const label = nullableContextString(context, 'label')
      const current = documents.get(scopeId)
      if (current.kind !== documentKind) {
        throw invalidSnapshot(
          `live2d snapshot context documentKind ${documentKind} does not match document kind ${current.kind}`
        )
      }
      if (current.live2dProjectVersionId !== projectVersionId) {
        throw invalidSnapshot(
          `live2d snapshot context projectVersionId ${projectVersionId} does not match document version ${current.live2dProjectVersionId}`
        )
      }
      const byKind = new Map(
        documents.listVersionDocuments(projectVersionId).map((document) => [document.kind, document])
      )
      const preparation = byKind.get('preparation')
      const layers = byKind.get('layers')
      const rig = byKind.get('rig')
      if (!preparation || !layers || !rig) {
        const missing = LIVE2D_DOCUMENT_KINDS.filter((kind) => !byKind.has(kind))
        throw invalidSnapshot(
          `live2d snapshot version ${projectVersionId} is missing documents: ${missing.join(', ')}`
        )
      }
      requireSnapshotTargetLayers(documentKind, layers, targetLayerIds)
      requireSnapshotTargetParts(documentKind, rig, targetPartIds)
      const snapshot: Live2DDocumentSnapshot = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        projectVersionId,
        documentId: current.id,
        documentKind: current.kind,
        subjectAssetId,
        sourcePromptText,
        feedback,
        boardPromptHash,
        generationSeq,
        imageProviderConnectionId,
        imageModelId,
        imageSize,
        psdAssetId,
        preparationDocumentId,
        layerReadyArtAssetId,
        providerMode,
        providerConfig,
        parameters,
        consentHash,
        intent,
        cutPath,
        selectionMaskAssetId,
        selectionLayerId,
        targetLayerIds,
        targetPartIds,
        baseRowVersion,
        baseContentHash,
        pendingOperations,
        pendingRigOperations,
        pinnedConstraints,
        boardReferenceAssets,
        layerStateReferenceAssetIds,
        retryMainAssetId,
        retryMainHash,
        retryActions,
        facialPlan,
        targetRequirements,
        task,
        label,
        documents: { preparation, layers, rig }
      }
      return {
        // 投影与工具都不能改写存储中的文档：快照与 DTO 状态再做一次深拷贝。
        snapshot: structuredClone(snapshot),
        baseHashes: { [LIVE2D_DOCUMENT_AGENT_SCOPE]: current.contentHash }
      }
    },
    async verifyBase(scopeId, recorded) {
      const changed = new Set<string>()
      const currentHash = contentHashOf(documents, scopeId)
      if (currentHash === null || recorded[LIVE2D_DOCUMENT_AGENT_SCOPE] !== currentHash) {
        changed.add(scopeId)
      }
      // 记录键只认 LIVE2D_DOCUMENT_AGENT_SCOPE 和文档 id：任何新增的基底键都必须在这里显式解析，
      // 未识别的键按文档 id 比对并因文档缺失计为变更，保证 fail closed 而不是被静默忽略。
      for (const [documentId, hash] of Object.entries(recorded)) {
        if (documentId === LIVE2D_DOCUMENT_AGENT_SCOPE) continue
        if (contentHashOf(documents, documentId) !== hash) changed.add(documentId)
      }
      return [...changed]
    }
  }
}
