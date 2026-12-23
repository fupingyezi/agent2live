import type Database from 'better-sqlite3'
import {
  FACIAL_EXPRESSION_PLAN_MAX_ITEMS,
  boardReferenceAssetsSchema,
  buildFacialExpressionPlan,
  facialExpressionPlanSchema,
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  live2dLayerDocumentStateSchema,
  prepareCutPath,
  targetRequirementsSchema,
  type BoardReferenceAsset,
  type FacialExpressionPlan,
  type Live2DEditRunDto,
  type Live2DLayerCutPath,
  type Live2DLayerDocumentState,
  type StartLive2DLayerAgentRunInput,
  type StartLive2DLayerStateRunInput,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_AGENT_LEGACY_DEFINITION_VERSIONS,
  LIVE2D_LAYERS_OPTIMIZE_ID,
  LIVE2D_LAYERS_STATE_ID
} from './agent-definitions'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { ProviderConnectionService } from '../../provider'
import { resolveChatSelection } from '../preparation/planner'
import type { Live2DDocumentService } from '../documents'
import { sourceArtAssetIdOf } from '../preparation/layer-art'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import type { LayerAgentAdapter } from './layer-agent-adapter'
import type { LayerStateAdapter } from './layer-state-adapter'
import type { FacialExpressionResultService } from './facial-expression-results'
import { facialRunDependency } from './facial-dependencies'
import { watchAgentRunUntilTerminal } from '../../../application/agent/watch'

const RECONCILE_LIMIT = 100

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function failureCode(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 64)
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

function resolveStartCutPath(
  state: Live2DLayerDocumentState,
  targetLayerIds: readonly string[],
  input: StartLive2DLayerAgentRunInput
): Live2DLayerCutPath | null {
  const cutPathInput = input.cutPath ?? null
  if (cutPathInput === null) return null
  const targetLayer = state.items.find((item) => item.id === cutPathInput.targetLayerId)
  if (targetLayer === undefined) {
    throw new AppError('REQUEST_INVALID', {
      reason: `cutPath target layer is not in the document: ${cutPathInput.targetLayerId}`.slice(0, 200)
    })
  }
  if (targetLayer.locked) {
    throw new AppError('REQUEST_INVALID', { reason: 'cutPath target layer is locked' })
  }
  if (!targetLayerIds.includes(targetLayer.id)) {
    throw new AppError('REQUEST_INVALID', { reason: 'cutPath target layer must be in targetLayerIds' })
  }
  const prepared = prepareCutPath(cutPathInput, targetLayer.bbox)
  if (!prepared.ok) {
    throw new AppError('REQUEST_INVALID', { reason: `cutPath: ${prepared.detail}`.slice(0, 200) })
  }
  return {
    targetLayerId: cutPathInput.targetLayerId,
    points: prepared.value.points.map((point) => ({ x: point.x, y: point.y })),
    frontPoint: cutPathInput.frontPoint
  }
}

function validateStartSelectionMask(
  assets: LayerAgentServiceDeps['assets'],
  state: Live2DLayerDocumentState,
  input: StartLive2DLayerAgentRunInput
): void {
  if (input.selectionMaskAssetId === null && input.selectionLayerId !== null) {
    throw new AppError('REQUEST_INVALID', {
      reason: 'selectionLayerId cannot be present without a selection mask'
    })
  }
  if (input.selectionMaskAssetId === null) return
  const mask = assets.getAsset(input.selectionMaskAssetId)
  if (!mask.mediaType.startsWith('image/')) {
    throw new AppError('REQUEST_INVALID', { reason: 'selection mask must be an image asset' })
  }
  // 有 selectionLayerId 时兼容旧版图层局部 mask；为空时 mask 直接使用文档坐标。
  const selectionLayer =
    input.selectionLayerId === null
      ? null
      : (state.items.find((item) => item.id === input.selectionLayerId) ?? null)
  if (input.selectionLayerId !== null && selectionLayer === null) {
    throw new AppError('REQUEST_INVALID', {
      reason: `selection layer is not in the document: ${input.selectionLayerId}`.slice(0, 200)
    })
  }
  const selectionWidth =
    selectionLayer === null ? state.width : selectionLayer.bbox[2] - selectionLayer.bbox[0]
  const selectionHeight =
    selectionLayer === null ? state.height : selectionLayer.bbox[3] - selectionLayer.bbox[1]
  if (
    mask.width !== null &&
    mask.height !== null &&
    (mask.width !== selectionWidth || mask.height !== selectionHeight)
  ) {
    throw new AppError('REQUEST_INVALID', {
      reason: `selection mask ${mask.width}x${mask.height} does not match the selection layer size ${selectionWidth}x${selectionHeight}`
    })
  }
}

export interface LayerAgentServiceDeps {
  db: Database.Database
  documents: Live2DDocumentService
  projects: Live2DProjectService
  editRuns: Live2DEditRunService
  assets: Pick<AssetService, 'getAsset'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun' | 'createSession'>
  adapter: LayerAgentAdapter
  stateAdapter: LayerStateAdapter
  facialResults: Pick<
    FacialExpressionResultService,
    'initializeRunResults' | 'markRunTerminal' | 'pendingRunsForTerminalReconcile'
  >
  /** 脸部表情工作台开关；关闭时一键入口按原通用状态补层逻辑运行。 */
  facialWorkbenchEnabled?: boolean | undefined
}

interface LayerStatePreparationContext {
  boardReferenceAssets: BoardReferenceAsset[]
  target: TargetRequirements | null
}

function layerStatePreparationContext(
  documents: Live2DDocumentService,
  versionId: string
): LayerStatePreparationContext {
  const preparation = documents
    .listVersionDocuments(versionId)
    .find((document) => document.kind === 'preparation')
  if (preparation === undefined) return { boardReferenceAssets: [], target: null }
  const state = isRecord(preparation.state) ? preparation.state : {}
  const references = boardReferenceAssetsSchema.safeParse(state.boardReferenceAssets)
  const target = targetRequirementsSchema.safeParse(state.target)
  return {
    boardReferenceAssets: references.success ? references.data : [],
    target: target.success ? target.data : null
  }
}

/** 脸部模式在服务端重算计划并冻结，运行期间项目目标变化不会改写已开始的清单。 */
function facialPlanForRun(
  state: Live2DLayerDocumentState,
  preparation: LayerStatePreparationContext,
  input: StartLive2DLayerStateRunInput
): FacialExpressionPlan {
  const plan = buildFacialExpressionPlan({
    entry: 'layers',
    target: preparation.target,
    explicitActions: input.actions ?? [],
    ...(input.onlyActions === true ? { onlyExplicitActions: true } : {}),
    ...(input.basePose === undefined ? {} : { basePose: input.basePose }),
    confirmedStates: state.layerStates ?? [],
    references: preparation.boardReferenceAssets
  })
  if (plan.items.length > FACIAL_EXPRESSION_PLAN_MAX_ITEMS) {
    throw new AppError('REQUEST_INVALID', {
      reason: `facial expression plan has ${String(plan.items.length)} actions; the limit is ${String(FACIAL_EXPRESSION_PLAN_MAX_ITEMS)}. Split the requested actions into batches.`
    })
  }
  return plan
}

/**
 * 图层助手运行只创建共享 Harness 的编排运行并立即返回；候选由适配器在请求之外
 * 校验提案与基底后写入编辑运行，接受前不改写图层文档。
 */
export class LayerAgentService {
  constructor(private readonly deps: LayerAgentServiceDeps) {}

  async start(
    documentId: string,
    input: StartLive2DLayerAgentRunInput,
    idempotencyKey: string
  ): Promise<{
    agentRunId: string
    sessionId: string
    model: { connectionId: string; modelId: string }
  }> {
    const intent = input.intent.trim()
    if (intent.length === 0) {
      throw new AppError('REQUEST_INVALID', { reason: 'intent must not be blank' })
    }
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'layers') {
      throw new AppError('REQUEST_INVALID', { reason: 'layer agent runs require a layers document' })
    }
    const version = this.deps.projects.getVersion(document.live2dProjectVersionId)
    if (document.rowVersion !== input.expectedDocumentRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: input.expectedDocumentRowVersion,
        actual: document.rowVersion
      })
    }
    const state = live2dLayerDocumentStateSchema.safeParse(document.state)
    if (!state.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
    }
    const targetLayerIds = [...new Set(input.targetLayerIds)]
    if (targetLayerIds.length !== input.targetLayerIds.length) {
      throw new AppError('REQUEST_INVALID', { reason: 'target layer ids must be unique' })
    }
    const knownLayerIds = new Set(state.data.items.map((item) => item.id))
    const foreign = targetLayerIds.filter((layerId) => !knownLayerIds.has(layerId))
    if (foreign.length > 0) {
      throw new AppError('REQUEST_INVALID', {
        reason: `target layers are not in the document: ${foreign.join(', ')}`.slice(0, 200)
      })
    }
    const cutPath = resolveStartCutPath(state.data, targetLayerIds, input)
    validateStartSelectionMask(this.deps.assets, state.data, input)
    const selection =
      input.model === undefined
        ? resolveChatSelection(this.deps.connections)
        : this.deps.connections.resolveModel(input.model.connectionId, 'chat', input.model.modelId)
    if (selection === null) {
      throw new AppError('PROVIDER_NOT_CONFIGURED', {})
    }
    const sourceArtAssetId = sourceArtAssetIdOf(this.deps.documents, version.id)
    const pinnedConstraints = this.pinnedConstraintsOf(document.id)
    const context: Record<string, unknown> = {
      projectVersionId: version.id,
      documentId: document.id,
      documentKind: 'layers',
      intent,
      cutPath,
      selectionMaskAssetId: input.selectionMaskAssetId,
      selectionLayerId: input.selectionLayerId,
      // 原画锚点只在运行创建时解析一次：中途被替换也不会改变对齐基准。
      ...(sourceArtAssetId === null ? {} : { sourceArtAssetId }),
      targetLayerIds,
      ...(pinnedConstraints.length === 0 ? {} : { pinnedConstraints }),
      baseRowVersion: document.rowVersion,
      baseContentHash: document.contentHash
    }
    const session =
      input.sessionId === undefined
        ? await this.deps.agent.createSession(
            {
              entrypoint: 'live2d.psd',
              scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
              title: intent.slice(0, 80)
            },
            `live2d.psd.session:${idempotencyKey}`
          )
        : null
    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_LAYERS_OPTIMIZE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
        context,
        provider: { connectionId: selection.providerConnectionId, modelId: selection.modelId },
        ...(session === null
          ? input.sessionId === undefined
            ? {}
            : { sessionId: input.sessionId }
          : { sessionId: session.session.id }),
        ...(input.causedByRunId === undefined ? {} : { causedByRunId: input.causedByRunId }),
        // 调用方幂等键就是运行键：同键不同请求由 Harness 的输入 hash 比对收敛为 IDEMPOTENCY_KEY_REUSED。
        idempotencyKey: `live2d.layers.optimize:${idempotencyKey}`
      })
    } catch (error) {
      if (isRecord(error) && error.code === 'IDEMPOTENCY_KEY_REUSED') {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dLayerAgent' })
      }
      throw error
    }
    if (this.deps.editRuns.findByAgentRunId(run.id) === null) {
      void this.finalizeRun(run.id).catch((error: unknown) => {
        console.error('live2d layer agent finalize failed', {
          runId: run.id,
          code: failureCode(error)
        })
      })
    }
    return {
      agentRunId: run.id,
      sessionId: run.sessionId,
      model: { connectionId: selection.providerConnectionId, modelId: selection.modelId }
    }
  }

  async startState(
    documentId: string,
    input: StartLive2DLayerStateRunInput,
    idempotencyKey: string
  ): Promise<{
    agentRunId: string
    sessionId: string
    model: { connectionId: string; modelId: string }
  }> {
    const intent = input.intent.trim()
    if (intent.length === 0) {
      throw new AppError('REQUEST_INVALID', { reason: 'intent must not be blank' })
    }
    const document = this.requireLayersDocument(documentId, 'layer state runs require a layers document')
    const version = this.deps.projects.getVersion(document.live2dProjectVersionId)
    if (document.rowVersion !== input.expectedDocumentRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: input.expectedDocumentRowVersion,
        actual: document.rowVersion
      })
    }
    const parsedState = live2dLayerDocumentStateSchema.safeParse(document.state)
    if (!parsedState.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'layers document has no valid layer state' })
    }
    const selection =
      input.model === undefined
        ? resolveChatSelection(this.deps.connections)
        : this.deps.connections.resolveModel(input.model.connectionId, 'chat', input.model.modelId)
    if (selection === null) {
      throw new AppError('PROVIDER_NOT_CONFIGURED', {})
    }
    const facialPlan =
      input.mode === 'facial_expressions' && this.deps.facialWorkbenchEnabled === true
        ? facialPlanForRun(
            parsedState.data,
            layerStatePreparationContext(this.deps.documents, version.id),
            input
          )
        : null
    const run = await this.launchStateRun({
      document,
      versionId: version.id,
      intent,
      source: 'agent',
      selection,
      idempotencyKey: `live2d.layers.state:${idempotencyKey}`,
      ...(facialPlan === null ? {} : { facialPlan }),
      sessionId: input.sessionId,
      ...(input.causedByRunId === undefined ? {} : { causedByRunId: input.causedByRunId })
    })
    return {
      agentRunId: run.id,
      sessionId: run.sessionId,
      model: { connectionId: selection.providerConnectionId, modelId: selection.modelId }
    }
  }

  listCandidates(documentId: string): Live2DEditRunDto[] {
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'layers') {
      throw new AppError('REQUEST_INVALID', { reason: 'layer candidates require a layers document' })
    }
    return this.deps.editRuns.listForDocument(document.id, {
      proposalSchemas: [LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA, LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA],
      definitionIds: [LIVE2D_LAYERS_OPTIMIZE_ID, LIVE2D_LAYERS_STATE_ID]
    })
  }

  /** 启动扫描补齐崩溃窗口：已完成但没有候选的运行按同一收尾逻辑补记一次。 */
  async reconcile(): Promise<void> {
    const supportedVersions = [
      LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      ...LIVE2D_LAYERS_AGENT_LEGACY_DEFINITION_VERSIONS
    ]
    const versionPlaceholders = supportedVersions.map(() => '?').join(', ')
    const optimizeRows = this.deps.db
      .prepare(
        `select id from agent_runs
         where definition_id = ? and definition_version in (${versionPlaceholders})
           and status = 'completed' and scope_kind = 'live2dDocument'
           and not exists (select 1 from live2d_edit_runs where agent_run_id = agent_runs.id)
         order by created_at asc
         limit ?`
      )
      .all(LIVE2D_LAYERS_OPTIMIZE_ID, ...supportedVersions, RECONCILE_LIMIT) as Array<{
      id: string
    }>
    for (const row of optimizeRows) {
      try {
        const run = await this.deps.agent.getRun(row.id)
        if (run === null) continue
        await this.deps.adapter.finalizeCompletedRun(run)
      } catch (error) {
        console.error('live2d layer agent reconcile failed', {
          runId: row.id,
          code: failureCode(error)
        })
      }
    }
    // 图层状态运行有多个结果行，逐结果去重后补齐缺失部分；已收尾的运行会快速跳过。
    const stateRows = this.deps.db
      .prepare(
        `select id from agent_runs
         where definition_id = ? and definition_version in (${versionPlaceholders})
           and status = 'completed' and scope_kind = 'live2dDocument'
         order by created_at desc
         limit ?`
      )
      .all(LIVE2D_LAYERS_STATE_ID, ...supportedVersions, RECONCILE_LIMIT) as Array<{
      id: string
    }>
    for (const row of stateRows) {
      try {
        const run = await this.deps.agent.getRun(row.id)
        if (run === null) continue
        this.ensureFacialRunResults(run)
        await this.deps.stateAdapter.finalizeCompletedRun(run)
      } catch (error) {
        console.error('live2d layer state agent reconcile failed', {
          runId: row.id,
          code: failureCode(error)
        })
      }
    }
    for (const runId of this.deps.facialResults.pendingRunsForTerminalReconcile(RECONCILE_LIMIT)) {
      try {
        const run = await this.deps.agent.getRun(runId)
        if (run === null) continue
        if (run.status === 'completed') {
          this.ensureFacialRunResults(run)
          await this.deps.stateAdapter.finalizeCompletedRun(run)
        } else {
          this.deps.facialResults.markRunTerminal(run.id, {
            stage: 'generation',
            reason: run.status === 'cancelled' ? '运行已取消，该动作未完成' : '运行未完成该动作',
            status: 'failed'
          })
        }
      } catch (error) {
        console.error('live2d facial results reconcile failed', {
          runId,
          code: failureCode(error)
        })
      }
    }
  }

  /** 最近已接受的图层改动作为不可回退边界随运行冻结；没有历史时返回空。 */
  private pinnedConstraintsOf(documentId: string): Array<Record<string, unknown>> {
    const accepted = this.deps.editRuns
      .listForDocument(documentId)
      .filter((run) => run.status === 'accepted')
      .slice(0, 5)
    return accepted.map((run) => {
      const targetLayerIds = Array.isArray(run.context['targetLayerIds'])
        ? run.context['targetLayerIds'].filter((id): id is string => typeof id === 'string')
        : []
      const selectionMaskAssetId =
        typeof run.context['selectionMaskAssetId'] === 'string' ? run.context['selectionMaskAssetId'] : null
      return {
        editRunId: run.id,
        intent: run.intent,
        targetLayerIds,
        selectionMaskAssetId,
        summary: typeof run.evidence['summary'] === 'string' ? run.evidence['summary'].slice(0, 500) : null
      }
    })
  }

  private requireLayersDocument(documentId: string, reason: string) {
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'layers') throw new AppError('REQUEST_INVALID', { reason })
    return document
  }

  private async launchStateRun(input: {
    document: ReturnType<LayerAgentService['requireLayersDocument']>
    versionId: string
    intent: string
    source: 'auto' | 'agent'
    selection: NonNullable<ReturnType<typeof resolveChatSelection>>
    idempotencyKey: string
    facialPlan?: FacialExpressionPlan | null
    sessionId?: string | undefined
    causedByRunId?: string | undefined
  }) {
    const preparation = layerStatePreparationContext(this.deps.documents, input.versionId)
    const context: Record<string, unknown> = {
      projectVersionId: input.versionId,
      documentId: input.document.id,
      documentKind: 'layers',
      intent: input.intent,
      source: input.source,
      boardReferenceAssets: preparation.boardReferenceAssets,
      layerStateReferenceAssetIds: preparation.boardReferenceAssets.map((reference) => reference.assetId),
      ...(preparation.target === null ? {} : { target: preparation.target }),
      ...(input.facialPlan === undefined || input.facialPlan === null
        ? {}
        : { facialPlan: input.facialPlan, facialPlanVersion: input.facialPlan.planVersion }),
      baseRowVersion: input.document.rowVersion,
      baseContentHash: input.document.contentHash
    }
    const session =
      input.sessionId === undefined
        ? await this.deps.agent.createSession(
            {
              entrypoint: 'live2d.psd',
              scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: input.document.id },
              title: input.intent.slice(0, 80)
            },
            `live2d.psd.session:${input.idempotencyKey}`
          )
        : null
    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_LAYERS_STATE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: input.document.id },
        context,
        provider: { connectionId: input.selection.providerConnectionId, modelId: input.selection.modelId },
        ...(session === null
          ? input.sessionId === undefined
            ? {}
            : { sessionId: input.sessionId }
          : { sessionId: session.session.id }),
        ...(input.causedByRunId === undefined ? {} : { causedByRunId: input.causedByRunId }),
        idempotencyKey: input.idempotencyKey
      })
    } catch (error) {
      if (isRecord(error) && error.code === 'IDEMPOTENCY_KEY_REUSED') {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dLayerStateAgent' })
      }
      throw error
    }
    if (input.facialPlan !== undefined && input.facialPlan !== null) {
      this.initializeFacialRunResults(run.id, input.document.id, input.document.state, input.facialPlan)
    }
    void this.finalizeStateRun(run.id).catch((error: unknown) => {
      console.error('live2d layer state agent finalize failed', {
        runId: run.id,
        code: failureCode(error)
      })
    })
    return run
  }

  private initializeFacialRunResults(
    agentRunId: string,
    documentId: string,
    documentState: Record<string, unknown>,
    plan: FacialExpressionPlan
  ): void {
    const parsedState = live2dLayerDocumentStateSchema.safeParse(documentState)
    if (!parsedState.success) return
    const dependency = facialRunDependency(this.deps.db, documentId, parsedState.data)
    this.deps.facialResults.initializeRunResults({
      agentRunId,
      documentId,
      plan,
      dependencyFingerprint: dependency.dependencyFingerprint
    })
  }

  /** 已完成运行在收尾前补齐缺失的结果行，崩溃窗口内尚未初始化的计划按冻结上下文重放。 */
  private ensureFacialRunResults(run: AgentRunRecord): void {
    const context = isRecord(run.context) ? run.context : null
    if (context === null || context.facialPlan === undefined || context.facialPlan === null) return
    const plan = facialExpressionPlanSchema.safeParse(context.facialPlan)
    const documentId = typeof context.documentId === 'string' ? context.documentId : null
    if (!plan.success || documentId === null || documentId !== run.scope.id) return
    try {
      const document = this.deps.documents.get(documentId)
      if (document.kind !== 'layers') return
      this.initializeFacialRunResults(run.id, documentId, document.state, plan.data)
    } catch {
      // 文档缺失时交给适配器按原流程跳过。
    }
  }

  private async finalizeStateRun(runId: string): Promise<void> {
    const waited = await watchAgentRunUntilTerminal({
      runId,
      getRun: (id) => this.deps.agent.getRun(id)
    })
    if (waited.kind !== 'terminal') return
    if (waited.run.status === 'completed') {
      this.ensureFacialRunResults(waited.run)
      await this.deps.stateAdapter.finalizeCompletedRun(waited.run)
      return
    }
    this.deps.facialResults.markRunTerminal(waited.run.id, {
      stage: 'generation',
      reason: waited.run.status === 'cancelled' ? '运行已取消，该动作未完成' : '运行未完成该动作',
      status: 'failed'
    })
  }

  private async finalizeRun(runId: string): Promise<void> {
    const waited = await watchAgentRunUntilTerminal({
      runId,
      getRun: (id) => this.deps.agent.getRun(id)
    })
    if (waited.kind !== 'terminal' || waited.run.status !== 'completed') return
    await this.deps.adapter.finalizeCompletedRun(waited.run)
  }
}
