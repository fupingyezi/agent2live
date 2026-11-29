import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isTerminalRunStatus,
  newId,
  targetRequirementsSchema,
  type Live2DDocumentDto,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  LIVE2D_PREPARATION_READY_ART_ID,
  LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
  live2dPreparationReadyArtDefinition
} from '../../agent/definitions/live2d-preparation'
import {
  readyArtGenerationResultSchema,
  type GenerateCallback,
  type ReadyArtGenerationResult
} from '../../agent/tools/live2d-preparation'
import { AppError } from '../../errors'
import type { AssetService } from '../../services/assets'
import type { Clock } from '../../services/clock'
import type { ProviderConnectionService } from '../../services/provider-connections'
import type { ProviderRegistry } from '../../services/provider-registry'
import type { RequestIds } from '../../services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import type { Live2DPreparationService } from './audit-service'
import {
  preparationPlanHashOfState,
  readPreparationPlan,
  requireChatSelection,
  type PreparationSpec
} from './planner'

export interface ReadyArtServiceDeps {
  db: Database.Database
  clock: Clock
  documents: Live2DDocumentService
  projects: Live2DProjectService
  editRuns: Live2DEditRunService
  assets: Pick<AssetService, 'ingestUpload'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
  preparation: Pick<Live2DPreparationService, 'startAudit'>
}

export interface GenerateCandidateInput {
  planHash: string
  candidateIndex: number
}

export interface GenerateCandidateResult {
  agentRunId: string
  editRunId: string | null
}

export interface ReadyArtUploadInput {
  bytes: Buffer
  mediaType: 'image/png' | 'image/jpeg'
  originalName: string
}

export interface ReadyArtUploadResult {
  assetId: string
  auditId: string
}

export interface ReadyArtGenerateCallbackDeps {
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  registry: Pick<ProviderRegistry, 'image'>
  sourceArtworkAssetId(projectVersionId: string): string
}

interface FrozenCandidateContext {
  documentId: string
  planHash: string
  candidateIndex: number
  plan: PreparationSpec
  target: TargetRequirements
}

const FINALIZE_POLL_INTERVAL_MS = 100

/** 生成运行的墙钟上限较宽松，收尾轮询在定义限制之后仍保留一段余量。 */
const FINALIZE_GRACE_MS = 60_000

/** 公开请求最多四个候选；索引由宿主从零开始逐个分配。 */
const MAX_CANDIDATE_INDEX = 3

const FULL_BODY_SIZE = '1024x1792'

const COMPACT_SIZE = '512x896'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function internalIds(): RequestIds {
  return { requestId: newId('request'), traceId: newId('trace') }
}

function failureCode(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 64)
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

function mapCreateRunError(error: unknown): never {
  if (isRecord(error) && error.code === 'IDEMPOTENCY_KEY_REUSED') {
    throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dReadyArt' })
  }
  throw error
}

function planPrompt(plan: PreparationSpec): string {
  const blocks = plan.promptBlocks.map((block) => `${block.category}: ${block.text}`)
  return [
    '生成一张可直接用于 Live2D 分层的单角色立绘。',
    `必须保持的身份特征：${plan.identityAnchors.join('、')}`,
    ...blocks
  ].join('\n')
}

function planNegativePrompt(plan: PreparationSpec): string {
  return plan.negativeRules.join('; ')
}

function imageSizeFor(target: TargetRequirements): string {
  return target.bodyRange === 'full_body' ? FULL_BODY_SIZE : COMPACT_SIZE
}

/**
 * 生成回调是 image.generate 的唯一实现：它在共享运行内解析图像 Provider，
 * 以来源立绘作为身份参考，并把返回图片按内容寻址入库后才交给模型。
 */
export function createReadyArtGenerateCallback(input: ReadyArtGenerateCallbackDeps): GenerateCallback {
  return async (value, context) => {
    if (context.signal.aborted) throw new Error('aborted')
    const document = input.documents
      .listVersionDocuments(value.projectVersionId)
      .find((candidate) => candidate.kind === 'preparation')
    if (document === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'preparation document is missing' })
    }
    const planHash = preparationPlanHashOfState(document.state)
    const plan = readPreparationPlan(document.state)
    if (planHash === null || plan === null || planHash !== value.planHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'planHash does not match the frozen plan' })
    }
    const target = targetRequirementsSchema.safeParse(document.state.target)
    if (!target.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'preparation target missing' })
    }
    const selection = requireImageSelection(input.connections)
    const provider = await input.registry.image(selection.providerConnectionId, selection)
    const artwork = input.assets.openContent(input.sourceArtworkAssetId(value.projectVersionId))
    const result = await provider.generate(
      {
        prompt: planPrompt(plan),
        negativePrompt: planNegativePrompt(plan),
        referenceImages: [
          {
            mimeType: artwork.asset.mediaType,
            data: artwork.bytes,
            role: 'identity_reference'
          }
        ],
        count: value.count ?? 1,
        size: imageSizeFor(target.data)
      },
      { requestId: context.runId, signal: context.signal }
    )
    const candidates: ReadyArtGenerationResult['candidates'] = []
    for (const image of result.images) {
      const ingested = await input.assets.ingestGenerated({
        bytes: image.data,
        mimeType: image.mimeType,
        sourceRef: `live2d-ready-art:${context.runId}`,
        modelRef: result.model
      })
      candidates.push({
        assetId: ingested.asset.id,
        width: ingested.asset.width ?? image.width,
        height: ingested.asset.height ?? image.height
      })
    }
    return {
      schemaVersion: 'live2d-ready-art-generation/1',
      candidates,
      providerVersion: result.model
    }
  }
}

/** 图像 Provider 选择与聊天 Provider 解耦：没有图能力的启用连接被跳过。 */
function requireImageSelection(connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>) {
  for (const connection of connections.list()) {
    if (!connection.enabled) continue
    try {
      return connections.resolveModel(connection.id, 'image')
    } catch {
      // 没有图像模型的连接不参与选择；继续尝试下一个启用连接。
    }
  }
  throw new AppError('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE', { reason: 'NO_IMAGE_PROVIDER' })
}

/**
 * 分层用立绘的生成与上传统一走准备文档：一个运行只产出一个候选，
 * 收尾只记录候选，不直接改写文档；接受仍由用户经编辑运行审批完成。
 */
export class ReadyArtService {
  constructor(private readonly deps: ReadyArtServiceDeps) {}

  async generateCandidate(
    projectVersionId: string,
    input: GenerateCandidateInput,
    idempotencyKey: string,
    ids: RequestIds = internalIds()
  ): Promise<GenerateCandidateResult> {
    this.deps.projects.getVersion(projectVersionId)
    const document = this.preparationDocument(projectVersionId)
    this.requireCandidateIndex(input.candidateIndex)
    const plan = readPreparationPlan(document.state)
    const planHash = preparationPlanHashOfState(document.state)
    if (plan === null || planHash === null || planHash !== input.planHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'planHash does not match the frozen plan' })
    }
    const target = targetRequirementsSchema.safeParse(document.state.target)
    if (!target.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'preparation target missing' })
    }
    const selection = requireChatSelection(this.deps.connections)
    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_PREPARATION_READY_ART_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope: { kind: 'live2dDocument', id: document.id },
        context: {
          projectVersionId,
          documentId: document.id,
          documentKind: 'preparation',
          target: target.data,
          planHash,
          candidateIndex: input.candidateIndex,
          plan,
          identityAnchors: plan.identityAnchors,
          sourceArtworkAssetId: this.sourceArtworkAssetId(projectVersionId),
          layerReadyArtAssetId: stringOf(document.state.layerReadyArtAssetId),
          characterReferenceBoardAssetId: stringOf(document.state.characterReferenceBoardAssetId)
        },
        provider: { connectionId: selection.providerConnectionId, modelId: selection.modelId },
        idempotencyKey: `live2d.ready-art:${hashCanonical({
          projectVersionId,
          planHash,
          candidateIndex: input.candidateIndex,
          idempotencyKey
        }).slice(0, 64)}`
      })
    } catch (error) {
      mapCreateRunError(error)
    }
    const existing = this.deps.editRuns.findByAgentRunId(run.id)
    if (existing !== null) return { agentRunId: run.id, editRunId: existing.id }
    if (stringOf(run.baseHashes.live2dDocument) !== null) {
      void this.finalizeCandidateRun(run.id, {
        documentId: document.id,
        planHash,
        candidateIndex: input.candidateIndex,
        plan,
        target: target.data
      }).catch((error: unknown) => {
        console.error('live2d ready-art finalize failed', { runId: run.id, code: failureCode(error) })
      })
    }
    return { agentRunId: run.id, editRunId: null }
  }

  listForDocument(documentId: string) {
    return this.deps.editRuns.listForDocument(documentId)
  }

  async uploadReadyArt(
    documentId: string,
    input: ReadyArtUploadInput,
    expectedDocumentRowVersion: number,
    idempotencyKey: string,
    ids: RequestIds = internalIds()
  ): Promise<ReadyArtUploadResult> {
    if (input.mediaType !== 'image/png' && input.mediaType !== 'image/jpeg') {
      throw new AppError('REQUEST_INVALID', { reason: 'ready art must be a PNG or JPEG image' })
    }
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'preparation') {
      throw new AppError('REQUEST_INVALID', { reason: 'ready art upload requires a preparation document' })
    }
    const target = targetRequirementsSchema.safeParse(document.state.target)
    if (!target.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'preparation target is required before upload' })
    }
    const ingested = await this.deps.assets.ingestUpload({
      bytes: input.bytes,
      declaredMime: input.mediaType,
      originalName: input.originalName,
      requestId: ids.requestId,
      traceId: ids.traceId
    })
    const currentLayerReady = stringOf(document.state.layerReadyArtAssetId)
    // 重复上传同一资产时不再写第二条编辑，幂等键只需继续收敛审计运行。
    if (currentLayerReady !== ingested.asset.id) {
      this.deps.documents.applyEdit(
        document.id,
        {
          state: { ...document.state, layerReadyArtAssetId: ingested.asset.id },
          source: 'manual',
          editRunId: null
        },
        expectedDocumentRowVersion,
        ids
      )
    }
    const audit = await this.deps.preparation.startAudit(
      document.live2dProjectVersionId,
      { subjectAssetId: ingested.asset.id, target: target.data },
      `live2d.ready-art-upload:${hashCanonical({
        documentId,
        idempotencyKey,
        assetId: ingested.asset.id
      }).slice(0, 64)}`,
      ids,
      { persistInput: false }
    )
    return { assetId: ingested.asset.id, auditId: audit.auditId }
  }

  private async finalizeCandidateRun(runId: string, expected: FrozenCandidateContext): Promise<void> {
    const ids = internalIds()
    let run = await this.deps.agent.getRun(runId)
    if (run === null) return
    const deadline = Date.now() + live2dPreparationReadyArtDefinition.limits.maxWallTimeMs + FINALIZE_GRACE_MS
    while (!isTerminalRunStatus(run.status)) {
      if (Date.now() >= deadline) return
      await delay(FINALIZE_POLL_INTERVAL_MS)
      const next = await this.deps.agent.getRun(runId)
      if (next === null) return
      run = next
    }
    if (run.status !== 'completed') return
    const proposal = this.parseReadyArtProposal(run)
    if (proposal === null) return
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (baseContentHash === null) return
    let document: Live2DDocumentDto
    try {
      document = this.deps.documents.get(expected.documentId)
    } catch {
      return
    }
    if (document.contentHash !== baseContentHash) return
    const chosen = proposal.candidates[0]
    if (chosen === undefined) return
    const beforeAssetId = stringOf(document.state.layerReadyArtAssetId)
    const candidateState: Record<string, unknown> = {
      ...document.state,
      plan: expected.plan,
      planHash: expected.planHash,
      target: expected.target,
      layerReadyArtAssetId: chosen.assetId
    }
    const referenceBoard = stringOf(document.state.characterReferenceBoardAssetId)
    if (referenceBoard !== null) candidateState.characterReferenceBoardAssetId = referenceBoard
    try {
      await this.deps.editRuns.recordCandidate({
        agentRunId: run.id,
        documentId: document.id,
        definitionId: LIVE2D_PREPARATION_READY_ART_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        baseRowVersion: document.rowVersion,
        baseContentHash,
        intent: `按冻结计划生成第 ${expected.candidateIndex + 1} 张分层用立绘候选`,
        operationSource: 'ai',
        proposalSchema: LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(proposal),
        context: {
          planHash: expected.planHash,
          candidateIndex: expected.candidateIndex,
          target: expected.target,
          providerVersion: proposal.providerVersion
        },
        candidateState,
        beforeAssetIds: beforeAssetId === null ? [] : [beforeAssetId],
        afterAssetIds: proposal.candidates.map((candidate) => candidate.assetId),
        evidence: {
          planHash: expected.planHash,
          candidateIndex: expected.candidateIndex,
          providerVersion: proposal.providerVersion
        },
        ids
      })
    } catch (error) {
      const code = failureCode(error)
      if (code === 'LIVE2D_EDIT_RUN_STALE' || code === 'RESOURCE_NOT_FOUND') return
      throw error
    }
  }

  private parseReadyArtProposal(run: AgentRunRecord): ReadyArtGenerationResult | null {
    const output = run.output
    if (!isRecord(output)) return null
    if (
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = readyArtGenerationResultSchema.safeParse(output.payload)
    return parsed.success ? parsed.data : null
  }

  private requireCandidateIndex(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > MAX_CANDIDATE_INDEX) {
      throw new AppError('REQUEST_INVALID', {
        reason: `candidateIndex must be an integer between 0 and ${MAX_CANDIDATE_INDEX}`
      })
    }
  }

  private preparationDocument(projectVersionId: string): Live2DDocumentDto {
    const document = this.deps.documents
      .listVersionDocuments(projectVersionId)
      .find((candidate) => candidate.kind === 'preparation')
    if (document === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'preparation document is missing' })
    }
    return document
  }

  private sourceArtworkAssetId(projectVersionId: string): string {
    const row = this.deps.db
      .prepare(
        `select av.artwork_asset_id as artworkAssetId
         from live2d_project_versions lpv
         join art_versions av on av.id = lpv.source_art_version_id
         where lpv.id = ?`
      )
      .get(projectVersionId) as { artworkAssetId: string } | undefined
    if (!row) throw new AppError('SYS_INTERNAL', { reason: 'source artwork is missing' })
    return row.artworkAssetId
  }
}
