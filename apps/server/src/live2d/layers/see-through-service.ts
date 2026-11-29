import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isTerminalRunStatus,
  live2dDecomposeRunProviderModeSchema,
  live2dLayerDecompositionSchema,
  newId,
  type Live2DDocumentDto,
  type Live2DEditRunDto,
  type Live2DLayerDecomposition,
  type StartLive2DSeeThroughRunInput
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  LIVE2D_LAYERS_DEFINITION_VERSION,
  live2dLayerDecomposeDefinition
} from '../../agent/definitions/live2d-layers'
import { AppError } from '../../errors'
import type { AssetService } from '../../services/assets'
import type { RequestIds } from '../../services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import { layerDocumentPreviewAssetIds } from './layer-document'
import type { PsdAssetService } from './psd-assets'
import type { SeeThroughProviderFactory } from './see-through-provider'

export interface SeeThroughServiceDeps {
  db: Database.Database
  documents: Live2DDocumentService
  projects: Live2DProjectService
  editRuns: Live2DEditRunService
  psdAssets: Pick<PsdAssetService, 'get'>
  assets: Pick<AssetService, 'getAsset'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
  providers: SeeThroughProviderFactory
}

interface DecomposeRunContext {
  documentId: string
  projectVersionId: string
  preparationDocumentId: string
  layerReadyArtAssetId: string
  providerMode: 'private_worker' | 'hf_space'
  consentHash: string | null
}

const FINALIZE_POLL_INTERVAL_MS = 100

/** 远程提供方的墙钟结束后仍需给解析与收尾留余量，避免恰好卡在边界时永远停在运行中。 */
const FINALIZE_GRACE_MS = 30_000

const CONSENT_HASH_PATTERN = /^[a-f0-9]{64}$/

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
    const consentHash = this.requireConsent(projectVersionId, input)
    const preparation = this.versionDocument(version.id, 'preparation')
    const layers = this.versionDocument(version.id, 'layers')
    const layerReadyArtAssetId = stringOf(preparation.state.layerReadyArtAssetId)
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
    if (consentHash !== null) context.consentHash = consentHash

    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
        definitionVersion: LIVE2D_LAYERS_DEFINITION_VERSION,
        scope: { kind: 'live2dDocument', id: layers.id },
        context,
        provider: null,
        idempotencyKey: `live2d.layers.decompose:${hashCanonical({
          projectVersionId: version.id,
          documentId: layers.id,
          preparationDocumentId: preparation.id,
          layerReadyArtAssetId,
          providerMode: input.providerMode,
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

  listCandidates(projectVersionId: string): Live2DEditRunDto[] {
    this.deps.projects.getVersion(projectVersionId)
    const layers = this.versionDocument(projectVersionId, 'layers')
    return this.deps.editRuns.listForDocument(layers.id)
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
      .all(LIVE2D_LAYERS_DECOMPOSE_ID, LIVE2D_LAYERS_DEFINITION_VERSION) as Array<{ id: string }>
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

  private requireConsent(projectVersionId: string, input: StartLive2DSeeThroughRunInput): string | null {
    if (input.providerMode !== 'hf_space') return null
    const consentHash = input.consentHash ?? ''
    if (!CONSENT_HASH_PATTERN.test(consentHash)) {
      throw new AppError('LIVE2D_DECOMPOSE_CONSENT_REQUIRED', { projectVersionId })
    }
    return consentHash
  }

  private async finalizeRun(runId: string, ids: RequestIds): Promise<void> {
    let run = await this.deps.agent.getRun(runId)
    if (run === null) return
    const deadline = Date.now() + live2dLayerDecomposeDefinition.limits.maxWallTimeMs + FINALIZE_GRACE_MS
    while (!isTerminalRunStatus(run.status)) {
      if (Date.now() >= deadline) return
      await delay(FINALIZE_POLL_INTERVAL_MS)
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
      stringOf(preparation.state.layerReadyArtAssetId) !== expected.layerReadyArtAssetId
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
        definitionVersion: LIVE2D_LAYERS_DEFINITION_VERSION,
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
      if (code === 'LIVE2D_EDIT_RUN_STALE' || code === 'RESOURCE_NOT_FOUND') return
      throw error
    }
  }

  private runContext(run: AgentRunRecord): DecomposeRunContext | null {
    if (
      run.definitionId !== LIVE2D_LAYERS_DECOMPOSE_ID ||
      run.definitionVersion !== LIVE2D_LAYERS_DEFINITION_VERSION ||
      run.scope.kind !== 'live2dDocument'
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
    const consentHash = context.consentHash === undefined ? null : stringOf(context.consentHash)
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      preparationDocumentId === null ||
      layerReadyArtAssetId === null ||
      !providerMode.success ||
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
