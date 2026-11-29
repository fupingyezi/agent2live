import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isTerminalRunStatus,
  live2dLayerDocumentStateSchema,
  newId,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_LAYERS_DEFINITION_VERSION,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA,
  live2dLayerImportPsdDefinition
} from '../../agent/definitions/live2d-layers'
import { AppError } from '../../errors'
import type { Clock } from '../../services/clock'
import type { RequestIds } from '../../services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import { layerDocumentPreviewAssetIds } from './layer-document'
import type { PsdAssetService } from './psd-assets'

export interface PsdImportUpload {
  bytes: Buffer
  originalName: string
}

export interface PsdImportStartResult {
  agentRunId: string
  psdAssetId: string
}

export interface Live2DLayerImportServiceDeps {
  db: Database.Database
  clock: Clock
  documents: Live2DDocumentService
  projects: Live2DProjectService
  editRuns: Live2DEditRunService
  psdAssets: Pick<PsdAssetService, 'get' | 'ingest'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
}

interface ImportRunContext {
  documentId: string
  projectVersionId: string
  psdAssetId: string
}

const FINALIZE_POLL_INTERVAL_MS = 100

/** 导入运行只做本地解析与候选成形，收尾轮询仍保留一段超出定义墙钟的余量。 */
const FINALIZE_GRACE_MS = 30_000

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
 * PSD 导入运行只产生候选：请求先登记内容寻址的 PSD 资产并创建共享 Harness 运行，
 * 收尾与启动对账都复用同一路径，候选记录成功后仍由用户显式接受才写入图层文档。
 */
export class Live2DLayerImportService {
  constructor(private readonly deps: Live2DLayerImportServiceDeps) {}

  async startPsdImport(
    projectVersionId: string,
    input: PsdImportUpload,
    ids: RequestIds = internalIds()
  ): Promise<PsdImportStartResult> {
    const version = this.deps.projects.getVersion(projectVersionId)
    const document = this.layersDocument(version.id)
    const asset = await this.deps.psdAssets.ingest({
      bytes: input.bytes,
      originalName: input.originalName
    })
    const run = await this.deps.agent.createRun({
      definitionId: LIVE2D_LAYERS_IMPORT_PSD_ID,
      definitionVersion: LIVE2D_LAYERS_DEFINITION_VERSION,
      scope: { kind: 'live2dDocument', id: document.id },
      context: {
        projectVersionId: version.id,
        documentId: document.id,
        documentKind: 'layers',
        psdAssetId: asset.id
      },
      provider: null,
      idempotencyKey: `live2d.layers.import-psd:${hashCanonical({
        projectVersionId: version.id,
        documentId: document.id,
        psdAssetId: asset.id,
        requestId: ids.requestId
      }).slice(0, 64)}`
    })
    if (this.deps.editRuns.findByAgentRunId(run.id) === null) {
      void this.finalizeRun(run.id).catch((error: unknown) => {
        console.error('live2d layer import finalize failed', {
          runId: run.id,
          code: failureCode(error)
        })
      })
    }
    return { agentRunId: run.id, psdAssetId: asset.id }
  }

  /** 启动扫描补齐崩溃窗口：已完成但没有候选的导入运行在这里按同一收尾逻辑补记。 */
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
      .all(LIVE2D_LAYERS_IMPORT_PSD_ID, LIVE2D_LAYERS_DEFINITION_VERSION) as Array<{ id: string }>
    for (const row of rows) {
      try {
        const run = await this.deps.agent.getRun(row.id)
        if (run === null) continue
        await this.recordCompletedRun(run)
      } catch (error) {
        console.error('live2d layer import reconcile failed', {
          runId: row.id,
          code: failureCode(error)
        })
      }
    }
  }

  private async finalizeRun(runId: string): Promise<void> {
    let run = await this.deps.agent.getRun(runId)
    if (run === null) return
    const deadline = Date.now() + live2dLayerImportPsdDefinition.limits.maxWallTimeMs + FINALIZE_GRACE_MS
    while (!isTerminalRunStatus(run.status)) {
      if (Date.now() >= deadline) return
      await delay(FINALIZE_POLL_INTERVAL_MS)
      const next = await this.deps.agent.getRun(runId)
      if (next === null) return
      run = next
    }
    if (run.status !== 'completed') return
    await this.recordCompletedRun(run)
  }

  private async recordCompletedRun(run: AgentRunRecord): Promise<void> {
    const expected = this.importContext(run)
    if (expected === null) return
    if (this.deps.editRuns.findByAgentRunId(run.id) !== null) return
    const proposal = this.parseProposal(run)
    if (proposal === null) return
    if (proposal.sourceKind !== 'psd_import' || proposal.bindingReadyPsdAssetId !== expected.psdAssetId) {
      return
    }
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (baseContentHash === null) return
    let document
    try {
      document = this.deps.documents.get(expected.documentId)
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
    let asset
    try {
      asset = this.deps.psdAssets.get(expected.psdAssetId)
    } catch {
      return
    }
    const beforeAssetIds = layerDocumentPreviewAssetIds(document.state)
    const afterAssetIds = [
      ...new Set([
        ...proposal.items.map((item) => item.previewAssetId),
        ...(asset.metadata.compositePreviewAssetId === undefined
          ? []
          : [asset.metadata.compositePreviewAssetId])
      ])
    ]
    try {
      await this.deps.editRuns.recordCandidate({
        agentRunId: run.id,
        documentId: document.id,
        definitionId: LIVE2D_LAYERS_IMPORT_PSD_ID,
        definitionVersion: LIVE2D_LAYERS_DEFINITION_VERSION,
        baseRowVersion: document.rowVersion,
        baseContentHash,
        intent: `导入 PSD「${asset.metadata.originalName}」生成图层文档候选`,
        operationSource: 'manual',
        proposalSchema: LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(proposal),
        context: {
          psdAssetId: asset.id,
          psdAssetSha256: asset.sha256,
          sourceKind: 'psd_import',
          projectVersionId: expected.projectVersionId
        },
        candidateState: proposal as unknown as Record<string, unknown>,
        beforeAssetIds,
        afterAssetIds,
        evidence: {
          psdAssetId: asset.id,
          psdAssetSha256: asset.sha256,
          width: asset.width,
          height: asset.height,
          layerCount: asset.layerCount,
          validation: proposal.validation
        },
        ids: internalIds()
      })
    } catch (error) {
      const code = failureCode(error)
      if (code === 'LIVE2D_EDIT_RUN_STALE' || code === 'RESOURCE_NOT_FOUND') return
      throw error
    }
  }

  private importContext(run: AgentRunRecord): ImportRunContext | null {
    if (
      run.definitionId !== LIVE2D_LAYERS_IMPORT_PSD_ID ||
      run.definitionVersion !== LIVE2D_LAYERS_DEFINITION_VERSION ||
      run.scope.kind !== 'live2dDocument'
    ) {
      return null
    }
    const context = run.context
    if (!isRecord(context) || context.documentKind !== 'layers') return null
    const documentId = stringOf(context.documentId)
    const projectVersionId = stringOf(context.projectVersionId)
    const psdAssetId = stringOf(context.psdAssetId)
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      psdAssetId === null
    ) {
      return null
    }
    return { documentId, projectVersionId, psdAssetId }
  }

  private parseProposal(run: AgentRunRecord): Live2DLayerDocumentState | null {
    const output = run.output
    if (
      !isRecord(output) ||
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = live2dLayerDocumentStateSchema.safeParse(output.payload)
    if (!parsed.success) return null
    if (hashCanonical(parsed.data) !== output.proposalHash) return null
    return parsed.data
  }

  private layersDocument(projectVersionId: string) {
    const document = this.deps.documents
      .listVersionDocuments(projectVersionId)
      .find((candidate) => candidate.kind === 'layers')
    if (document === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'layers document is missing' })
    }
    return document
  }
}
