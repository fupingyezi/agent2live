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
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { Live2DEditRunService } from '../edit-runs'
import {
  applyLayerOperationBatch,
  createLayerOperationAssetLookup,
  validateLayerEvidenceAssets,
  type LayerOperationAssetLookup,
  type LayerOperationRunScope
} from './operation-validator'
import type { LayerPreviewService } from './preview-service'
import { LIVE2D_LAYERS_AGENT_DEFINITION_VERSION, LIVE2D_LAYERS_OPTIMIZE_ID } from './agent-definitions'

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

/** 意图回显比较忽略首尾与连续空白，模型复述排版差异不应让候选丢失。 */
function normalizedIntent(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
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
    if (normalizedIntent(proposal.intent) !== normalizedIntent(expected.intent)) return 'skipped'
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
    const runScope: LayerOperationRunScope = {
      id: run.id,
      assetRunIds: this.childRunIds(run.id)
    }
    let candidateState
    try {
      validateLayerEvidenceAssets(proposal.evidence.previewAssetIds, this.lookupAsset, {
        documentId: document.id,
        run: runScope
      })
      // 既有图层只能改运行冻结的目标层；新增图层进入目标判定之外，但其资产仍受严格校验。
      if (!this.operationsInTargetScope(proposal.operations, expected.targetLayerIds)) return 'skipped'
      candidateState = applyLayerOperationBatch({
        storedState: document.state,
        operations: proposal.operations,
        actor: 'ai',
        run: runScope,
        lookupAsset: this.lookupAsset
      })
    } catch (error) {
      if (error instanceof AppError && error.code === 'REQUEST_INVALID') return 'skipped'
      throw error
    }
    // 结果失去必需角色或带有其它阻塞项时不记录候选，避免用户面对不可采用的提案。
    if (!candidateState.validation.passed) return 'skipped'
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
      run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE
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

  /** 既有图层的所有操作都必须落在运行冻结的目标层集合内；新增图层不在此列。 */
  private operationsInTargetScope(
    operations: readonly Live2DLayerAgentProposal['operations'][number][],
    targetLayerIds: readonly string[]
  ): boolean {
    const targets = new Set(targetLayerIds)
    return operations.every((operation) => operation.type === 'add_layer' || targets.has(operation.layerId))
  }

  /** 子定义不能继续编排，因此生成资产只可能来自直接子运行；查一次库即可覆盖本轮来源。 */
  private childRunIds(runId: string): string[] {
    const rows = this.deps.db
      .prepare('select id from agent_runs where parent_run_id = ?')
      .all(runId) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }
}
