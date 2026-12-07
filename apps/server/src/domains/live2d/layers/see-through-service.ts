import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isTerminalRunStatus,
  live2dDecomposeProviderConfigSchema,
  live2dDecomposeParametersSchema,
  live2dDecomposeRunProviderModeSchema,
  live2dLayerDecompositionSchema,
  newId,
  type Live2DDecomposeParameters,
  type Live2DDecomposeProviderConfig,
  type Live2DDocumentDto,
  type Live2DEditRunDto,
  type Live2DLayerDecomposition,
  type Live2DLayerRunSummary,
  type StartLive2DSeeThroughRunInput
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  live2dLayerDecomposeDefinition
} from './agent-definitions'
import { AppError } from '../../../platform/errors'
import { preparationLayerArtAssetId } from '../preparation/layer-art'
import type { AssetService } from '../../../platform/services/assets'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { Live2DDocumentService } from '../documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import { layerDocumentPreviewAssetIds } from './layer-document'
import type { PsdAssetService } from './psd-assets'
import type { SeeThroughProviderFactory, SeeThroughRemoteProviderMode } from './see-through-provider'

export interface SeeThroughFinalizeTiming {
  now(): number
  delay(ms: number): Promise<void>
}

export interface SeeThroughServiceDeps {
  db: Database.Database
  documents: Live2DDocumentService
  projects: Live2DProjectService
  editRuns: Live2DEditRunService
  psdAssets: Pick<PsdAssetService, 'get'>
  assets: Pick<AssetService, 'getAsset'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
  providers: SeeThroughProviderFactory
  /** 实际配置的远程模式；未列出的模式在创建运行前就被拒绝。 */
  modes: readonly SeeThroughRemoteProviderMode[]
  /** 收尾轮询的时钟与等待；测试可注入假时钟验证截止时间。 */
  timing?: SeeThroughFinalizeTiming
}

interface DecomposeRunContext {
  documentId: string
  projectVersionId: string
  preparationDocumentId: string
  layerReadyArtAssetId: string
  providerMode: 'private_worker' | 'hf_space'
  providerConfig: Live2DDecomposeProviderConfig | null
  parameters: Live2DDecomposeParameters | null
  consentHash: string | null
}

const FINALIZE_POLL_INTERVAL_MS = 100

/** 远程提供方的墙钟结束后仍需给解析与收尾留余量，避免恰好卡在边界时永远停在运行中。 */
const FINALIZE_GRACE_MS = 30_000

const RECENT_RUN_LIMIT = 20

/** 导入直接写文档，只有分解运行会留下待审查候选。 */
const LAYER_CANDIDATE_PROPOSAL_SCHEMAS = [LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA]

const LAYER_CANDIDATE_DEFINITION_IDS = [LIVE2D_LAYERS_DECOMPOSE_ID]

/** 运行发现同时覆盖导入与分解：两者都可能在进行中或被刷新后的页面恢复。 */
const LAYER_RUN_DEFINITION_IDS = [LIVE2D_LAYERS_IMPORT_PSD_ID, LIVE2D_LAYERS_DECOMPOSE_ID]

const CONSENT_HASH_PATTERN = /^[a-f0-9]{64}$/

function defaultTiming(): SeeThroughFinalizeTiming {
  return {
    now: () => Date.now(),
    delay: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms)
      })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function failureCode(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 64)
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

function internalIds(): RequestIds {
  return { requestId: newId('request'), traceId: newId('trace') }
}

/**
 * See-through 运行只创建共享 Harness 运行并立即返回；候选由宿主在请求之外收尾。
 * 输入固定为准备文档当前接受的分层用立绘，原始 ArtVersion 从不作为分解来源。
 */
export class SeeThroughService {
  constructor(private readonly deps: SeeThroughServiceDeps) {}

  async start(
    projectVersionId: string,
    input: StartLive2DSeeThroughRunInput,
    idempotencyKey: string,
    ids: RequestIds = internalIds()
  ): Promise<{ agentRunId: string }> {
    const version = this.deps.projects.getVersion(projectVersionId)
    if (input.providerMode === 'manual_psd') {
      throw new AppError('REQUEST_INVALID', {
        reason: 'manual_psd is served by the PSD import route'
      })
    }
    if (!this.deps.modes.includes(input.providerMode) && input.providerConfig?.baseUrl === undefined) {
      throw new AppError('LIVE2D_DECOMPOSE_UNAVAILABLE', {
        provider: input.providerMode,
        reason: 'not_configured'
      })
    }
    const consentHash = this.optionalConsent(input)
    const providerConfig = input.providerConfig ?? null
    const parameters = this.validParameters(input)
    const preparation = this.versionDocument(version.id, 'preparation')
    const layers = this.versionDocument(version.id, 'layers')
    const layerReadyArtAssetId = preparationLayerArtAssetId(preparation.state)
    if (layerReadyArtAssetId === null) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'preparation layer-ready art is required before See-through'
      })
    }
    const asset = this.deps.assets.getAsset(layerReadyArtAssetId)
    if (!asset.mediaType.startsWith('image/')) {
      throw new AppError('REQUEST_INVALID', { reason: 'layer-ready art must be an image asset' })
    }
    const context: Record<string, unknown> = {
      projectVersionId: version.id,
      documentId: layers.id,
      documentKind: 'layers',
      preparationDocumentId: preparation.id,
      layerReadyArtAssetId,
      providerMode: input.providerMode
    }
    if (providerConfig !== null) context.providerConfig = providerConfig
    if (parameters !== null) context.parameters = parameters
    if (consentHash !== null) context.consentHash = consentHash

    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: layers.id },
        context,
        provider: null,
        idempotencyKey: `live2d.layers.decompose:${hashCanonical({
          projectVersionId: version.id,
          documentId: layers.id,
          preparationDocumentId: preparation.id,
          layerReadyArtAssetId,
          providerMode: input.providerMode,
          providerConfig,
          parameters,
          consentHash,
          idempotencyKey
        }).slice(0, 64)}`
      })
    } catch (error) {
      if (isRecord(error) && error.code === 'IDEMPOTENCY_KEY_REUSED') {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dLayerDecompose' })
      }
      throw error
    }
    if (this.deps.editRuns.findByAgentRunId(run.id) === null) {
      void this.finalizeRun(run.id, ids).catch((error: unknown) => {
        console.error('live2d layer decompose finalize failed', {
          runId: run.id,
          code: failureCode(error)
        })
      })
    }
    return { agentRunId: run.id }
  }

  /** 环境变量中可执行的远程模式；完整地址也可由单次运行提供。 */
  availableModes(projectVersionId: string): SeeThroughRemoteProviderMode[] {
    this.deps.projects.getVersion(projectVersionId)
    return [...this.deps.modes]
  }

  listCandidates(projectVersionId: string): Live2DEditRunDto[] {
    this.deps.projects.getVersion(projectVersionId)
    const layers = this.versionDocument(projectVersionId, 'layers')
    return this.deps.editRuns.listForDocument(layers.id, {
      proposalSchemas: [...LAYER_CANDIDATE_PROPOSAL_SCHEMAS],
      definitionIds: [...LAYER_CANDIDATE_DEFINITION_IDS]
    })
  }

  /**
   * 版本维度的最近运行用于刷新后恢复进行中的分解与 PSD 导入；只覆盖图层文档范围
   * 与两个图层定义，候选本身仍由候选列表和运行详情驱动。
   */
  async listRuns(projectVersionId: string): Promise<Live2DLayerRunSummary[]> {
    this.deps.projects.getVersion(projectVersionId)
    const layers = this.versionDocument(projectVersionId, 'layers')
    const rows = this.deps.db
      .prepare(
        `select id from agent_runs
         where scope_kind = 'live2dDocument' and scope_id = ?
           and definition_id in (?, ?)
         order by created_at desc, id desc
         limit ?`
      )
      .all(layers.id, ...LAYER_RUN_DEFINITION_IDS, RECENT_RUN_LIMIT) as Array<{ id: string }>
    const summaries: Live2DLayerRunSummary[] = []
    for (const row of rows) {
      const run = await this.deps.agent.getRun(row.id)
      if (run === null) continue
      summaries.push({
        id: run.id,
        definitionId: run.definitionId,
        status: run.status,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt,
        errorCode: run.errorCode
      })
    }
    return summaries
  }

  /** 启动扫描补齐崩溃窗口：已完成但没有候选的分解运行在这里按同一收尾逻辑补记一次。 */
  async reconcile(): Promise<void> {
    const rows = this.deps.db
      .prepare(
        `select id from agent_runs
         where definition_id = ? and definition_version = ?
           and status = 'completed' and scope_kind = 'live2dDocument'
           and not exists (select 1 from live2d_edit_runs where agent_run_id = agent_runs.id)
         order by created_at asc
         limit 100`
      )
      .all(LIVE2D_LAYERS_DECOMPOSE_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION) as Array<{ id: string }>
    for (const row of rows) {
      try {
        const run = await this.deps.agent.getRun(row.id)
        if (run === null) continue
        await this.recordCompletedRun(run, internalIds())
      } catch (error) {
        console.error('live2d layer decompose reconcile failed', {
          runId: row.id,
          code: failureCode(error)
        })
      }
    }
  }

  /** 单机部署里发起运行本身就是授权；历史调用携带的 consentHash 只作为审计备注保留。 */
  private optionalConsent(input: StartLive2DSeeThroughRunInput): string | null {
    const consentHash = input.consentHash ?? ''
    return CONSENT_HASH_PATTERN.test(consentHash) ? consentHash : null
  }

  /** 参数在创建运行前校验并冻结进上下文；缺省字段由提供方适配器补齐。 */
  private validParameters(input: StartLive2DSeeThroughRunInput): Live2DDecomposeParameters | null {
    if (input.parameters === undefined) return null
    const parsed = live2dDecomposeParametersSchema.safeParse(input.parameters)
    if (!parsed.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'see-through parameters are invalid' })
    }
    return parsed.data
  }

  private async finalizeRun(runId: string, ids: RequestIds): Promise<void> {
    let run = await this.deps.agent.getRun(runId)
    if (run === null) return
    const timing = this.deps.timing ?? defaultTiming()
    // 发起即执行；收尾截止时间覆盖远程排队、下载与本地解析的完整墙钟。
    const deadline = timing.now() + live2dLayerDecomposeDefinition.limits.maxWallTimeMs + FINALIZE_GRACE_MS
    while (!isTerminalRunStatus(run.status)) {
      if (timing.now() >= deadline) return
      await timing.delay(FINALIZE_POLL_INTERVAL_MS)
      const next = await this.deps.agent.getRun(runId)
      if (next === null) return
      run = next
    }
    // 失败、取消与未知结果都不产生候选，也不重试或改写运行终态。
    if (run.status !== 'completed') return
    await this.recordCompletedRun(run, ids)
  }

  private async recordCompletedRun(run: AgentRunRecord, ids: RequestIds): Promise<void> {
    const expected = this.runContext(run)
    if (expected === null) return
    if (this.deps.editRuns.findByAgentRunId(run.id) !== null) return
    const proposal = this.parseProposal(run)
    if (proposal === null || proposal.providerMode !== expected.providerMode) return
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (baseContentHash === null) return
    let document: Live2DDocumentDto
    let preparation: Live2DDocumentDto
    try {
      document = this.deps.documents.get(expected.documentId)
      preparation = this.deps.documents.get(expected.preparationDocumentId)
    } catch {
      return
    }
    if (
      document.kind !== 'layers' ||
      document.live2dProjectVersionId !== expected.projectVersionId ||
      document.contentHash !== baseContentHash
    ) {
      return
    }
    if (
      preparation.kind !== 'preparation' ||
      preparation.live2dProjectVersionId !== expected.projectVersionId ||
      preparationLayerArtAssetId(preparation.state) !== expected.layerReadyArtAssetId
    ) {
      return
    }
    let psdAsset
    try {
      psdAsset = this.deps.psdAssets.get(proposal.psdAssetId)
    } catch {
      return
    }
    const candidate = proposal.candidate
    if (
      candidate.width !== psdAsset.width ||
      candidate.height !== psdAsset.height ||
      candidate.items.length !== psdAsset.metadata.layers.length
    ) {
      return
    }
    const knownPreviews = new Set<string>()
    for (const layer of psdAsset.metadata.layers) {
      if (layer.previewAssetId !== undefined) knownPreviews.add(layer.previewAssetId)
    }
    const compositePreviewAssetId = psdAsset.metadata.compositePreviewAssetId
    if (compositePreviewAssetId !== undefined) knownPreviews.add(compositePreviewAssetId)
    if (candidate.items.some((item) => !knownPreviews.has(item.previewAssetId))) return
    const beforeAssetIds = layerDocumentPreviewAssetIds(document.state)
    const afterAssetIds = [
      ...new Set([
        ...candidate.items.map((item) => item.previewAssetId),
        ...(compositePreviewAssetId === undefined ? [] : [compositePreviewAssetId])
      ])
    ]
    try {
      await this.deps.editRuns.recordCandidate({
        agentRunId: run.id,
        documentId: document.id,
        definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        baseRowVersion: document.rowVersion,
        baseContentHash,
        intent: '使用 See-through 分解分层用立绘生成图层文档候选',
        operationSource: 'ai',
        proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(proposal),
        context: {
          psdAssetId: psdAsset.id,
          psdAssetSha256: psdAsset.sha256,
          providerMode: proposal.providerMode,
          providerVersion: proposal.providerVersion,
          parametersHash: proposal.parametersHash,
          ...(expected.parameters === null ? {} : { parameters: expected.parameters }),
          warnings: proposal.warnings,
          projectVersionId: expected.projectVersionId,
          preparationDocumentId: expected.preparationDocumentId,
          layerReadyArtAssetId: expected.layerReadyArtAssetId,
          ...(expected.consentHash === null ? {} : { consentHash: expected.consentHash })
        },
        candidateState: candidate as unknown as Record<string, unknown>,
        beforeAssetIds,
        afterAssetIds,
        evidence: {
          psdAssetId: psdAsset.id,
          psdAssetSha256: psdAsset.sha256,
          providerMode: proposal.providerMode,
          providerVersion: proposal.providerVersion,
          ...(proposal.providerRevision === undefined ? {} : { providerRevision: proposal.providerRevision }),
          ...(proposal.elapsedMs === undefined ? {} : { elapsedMs: proposal.elapsedMs }),
          parametersHash: proposal.parametersHash,
          warnings: proposal.warnings,
          width: psdAsset.width,
          height: psdAsset.height,
          layerCount: psdAsset.layerCount,
          validation: candidate.validation
        },
        ids
      })
    } catch (error) {
      const code = failureCode(error)
      // 文档在运行期间被改写或移除时不再补记候选；留下日志，避免分解结果无声消失。
      if (code === 'LIVE2D_EDIT_RUN_STALE' || code === 'RESOURCE_NOT_FOUND') {
        console.warn('live2d layer decompose candidate skipped', { runId: run.id, code })
        return
      }
      throw error
    }
  }

  private runContext(run: AgentRunRecord): DecomposeRunContext | null {
    if (
      run.definitionId !== LIVE2D_LAYERS_DECOMPOSE_ID ||
      run.definitionVersion !== LIVE2D_LAYERS_AGENT_DEFINITION_VERSION ||
      run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE
    ) {
      return null
    }
    const context = run.context
    if (!isRecord(context) || context.documentKind !== 'layers') return null
    const documentId = stringOf(context.documentId)
    const projectVersionId = stringOf(context.projectVersionId)
    const preparationDocumentId = stringOf(context.preparationDocumentId)
    const layerReadyArtAssetId = stringOf(context.layerReadyArtAssetId)
    const providerMode = live2dDecomposeRunProviderModeSchema.safeParse(context.providerMode)
    const providerConfig =
      context.providerConfig === undefined
        ? null
        : live2dDecomposeProviderConfigSchema.safeParse(context.providerConfig)
    const parameters =
      context.parameters === undefined ? null : live2dDecomposeParametersSchema.safeParse(context.parameters)
    const consentHash = context.consentHash === undefined ? null : stringOf(context.consentHash)
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      preparationDocumentId === null ||
      layerReadyArtAssetId === null ||
      !providerMode.success ||
      (providerConfig !== null && !providerConfig.success) ||
      (parameters !== null && !parameters.success) ||
      (context.consentHash !== undefined && consentHash === null)
    ) {
      return null
    }
    return {
      documentId,
      projectVersionId,
      preparationDocumentId,
      layerReadyArtAssetId,
      providerMode: providerMode.data,
      providerConfig: providerConfig === null ? null : providerConfig.data,
      parameters: parameters === null ? null : parameters.data,
      consentHash
    }
  }

  private parseProposal(run: AgentRunRecord): Live2DLayerDecomposition | null {
    const output = run.output
    if (
      !isRecord(output) ||
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = live2dLayerDecompositionSchema.safeParse(output.payload)
    if (!parsed.success) return null
    if (hashCanonical(parsed.data) !== output.proposalHash) return null
    if (parsed.data.candidate.sourceKind !== 'see_through') return null
    if (parsed.data.candidate.bindingReadyPsdAssetId !== parsed.data.psdAssetId) return null
    return parsed.data
  }

  private versionDocument(projectVersionId: string, kind: 'preparation' | 'layers'): Live2DDocumentDto {
    const document = this.deps.documents
      .listVersionDocuments(projectVersionId)
      .find((candidate) => candidate.kind === kind)
    if (document === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: `${kind} document is missing` })
    }
    return document
  }
}
