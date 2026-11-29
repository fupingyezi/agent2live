import type Database from 'better-sqlite3'
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  hashCanonical,
  live2dLayerAgentProposalSchema,
  live2dLayerDocumentStateSchema,
  type Live2DLayerAgentProposal
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { AppError } from '../../errors'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import {
  applyLayerOperationBatch,
  createLayerOperationAssetLookup,
  type LayerOperationAssetLookup
} from './operation-validator'
import type { LayerPreviewService } from './preview-service'
import { LIVE2D_LAYERS_AGENT_DEFINITION_VERSION, LIVE2D_LAYERS_OPTIMIZE_ID } from './layer-agent-workflow'

export interface LayerAgentAdapterDeps {
  db: Database.Database
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  editRuns: Pick<Live2DEditRunService, 'findByAgentRunId' | 'recordCandidate'>
  previews: Pick<LayerPreviewService, 'render'>
}

interface LayerAgentRunContext {
  projectVersionId: string
  documentId: string
  intent: string
  selectionMaskAssetId: string
  targetLayerIds: string[]
  baseContentHash: string
}

export type LayerAgentFinalizeResult = 'recorded' | 'skipped'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

/**
 * 已完成运行只在收尾阶段产生候选：基底 hash 不符、操作被拒绝或资产未登记都按跳过处理，
 * 运行终态保持完成，用户可以重新发起新的运行。
 */
export class LayerAgentAdapter {
  private readonly lookupAsset: LayerOperationAssetLookup

  constructor(private readonly deps: LayerAgentAdapterDeps) {
    this.lookupAsset = createLayerOperationAssetLookup(deps.db)
  }

  async finalizeCompletedRun(run: AgentRunRecord): Promise<LayerAgentFinalizeResult> {
    if (run.status !== 'completed') return 'skipped'
    const expected = this.runContext(run)
    if (expected === null) return 'skipped'
    if (this.deps.editRuns.findByAgentRunId(run.id) !== null) return 'skipped'
    const proposal = this.parseProposal(run)
    if (proposal === null) return 'skipped'
    if (proposal.intent.trim() !== expected.intent) return 'skipped'
    if (!this.evidenceAssetsRegistered(proposal)) return 'skipped'
    let document
    try {
      document = this.deps.documents.get(expected.documentId)
    } catch {
      return 'skipped'
    }
    if (
      document.kind !== 'layers' ||
      document.live2dProjectVersionId !== expected.projectVersionId ||
      document.contentHash !== expected.baseContentHash
    ) {
      return 'skipped'
    }
    const baseState = live2dLayerDocumentStateSchema.safeParse(document.state)
    if (!baseState.success) return 'skipped'
    let candidateState
    try {
      candidateState = applyLayerOperationBatch({
        storedState: document.state,
        operations: proposal.operations,
        actor: 'ai',
        lookupAsset: this.lookupAsset
      })
    } catch (error) {
      if (error instanceof AppError && error.code === 'REQUEST_INVALID') return 'skipped'
      throw error
    }
    const preview = await this.deps.previews.render({
      documentId: document.id,
      state: baseState.data,
      operations: proposal.operations
    })
    try {
      await this.deps.editRuns.recordCandidate({
        agentRunId: run.id,
        documentId: document.id,
        definitionId: LIVE2D_LAYERS_OPTIMIZE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        baseRowVersion: document.rowVersion,
        baseContentHash: expected.baseContentHash,
        intent: expected.intent,
        operationSource: 'ai',
        proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(proposal),
        context: {
          projectVersionId: expected.projectVersionId,
          selectionMaskAssetId: expected.selectionMaskAssetId,
          targetLayerIds: expected.targetLayerIds,
          baseRowVersion: document.rowVersion,
          baseContentHash: expected.baseContentHash
        },
        candidateState: candidateState as unknown as Record<string, unknown>,
        beforeAssetIds: [preview.beforeAssetId],
        afterAssetIds: [preview.afterAssetId],
        evidence: {
          summary: proposal.evidence.summary,
          previewAssetIds: proposal.evidence.previewAssetIds,
          ...(proposal.evidence.sandboxRunId === undefined
            ? {}
            : { sandboxRunId: proposal.evidence.sandboxRunId }),
          operationCount: proposal.operations.length,
          validation: candidateState.validation
        }
      })
    } catch (error) {
      if (error instanceof AppError) {
        if (error.code === 'LIVE2D_EDIT_RUN_STALE' || error.code === 'RESOURCE_NOT_FOUND') {
          return 'skipped'
        }
      }
      throw error
    }
    return 'recorded'
  }

  private runContext(run: AgentRunRecord): LayerAgentRunContext | null {
    if (
      run.definitionId !== LIVE2D_LAYERS_OPTIMIZE_ID ||
      run.definitionVersion !== LIVE2D_LAYERS_AGENT_DEFINITION_VERSION ||
      run.scope.kind !== 'live2dDocument'
    ) {
      return null
    }
    const context = run.context
    if (!isRecord(context) || context.documentKind !== 'layers') return null
    const documentId = stringOf(context.documentId)
    const projectVersionId = stringOf(context.projectVersionId)
    const intent = stringOf(context.intent)
    const selectionMaskAssetId = stringOf(context.selectionMaskAssetId)
    const targetLayerIds = stringsOf(context.targetLayerIds)
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      intent === null ||
      selectionMaskAssetId === null ||
      targetLayerIds.length === 0 ||
      baseContentHash === null
    ) {
      return null
    }
    return {
      projectVersionId,
      documentId,
      intent,
      selectionMaskAssetId,
      targetLayerIds,
      baseContentHash
    }
  }

  private parseProposal(run: AgentRunRecord): Live2DLayerAgentProposal | null {
    const output = run.output
    if (
      !isRecord(output) ||
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = live2dLayerAgentProposalSchema.safeParse(output.payload)
    if (!parsed.success) return null
    if (hashCanonical(parsed.data) !== output.proposalHash) return null
    return parsed.data
  }

  /** 证据里的每个预览资产都必须是已登记图片；外部资产或跨文档资产在这里被拒绝。 */
  private evidenceAssetsRegistered(proposal: Live2DLayerAgentProposal): boolean {
    for (const assetId of proposal.evidence.previewAssetIds) {
      const facts = this.lookupAsset(assetId)
      if (facts === null || !facts.mediaType.startsWith('image/')) return false
    }
    return true
  }
}
