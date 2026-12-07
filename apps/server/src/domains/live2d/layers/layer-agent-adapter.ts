import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  hashCanonical,
  live2dLayerAgentProposalSchema,
  live2dLayerDocumentStateSchema,
  type Live2DLayerAgentProposal
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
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
import { locateLayerOnArtwork } from './locate'
import type { LayerPreviewService } from './preview-service'
import { LIVE2D_LAYERS_AGENT_DEFINITION_VERSION, LIVE2D_LAYERS_OPTIMIZE_ID } from './agent-definitions'

export interface LayerAgentAdapterDeps {
  db: Database.Database
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  editRuns: Pick<Live2DEditRunService, 'findByAgentRunId' | 'recordCandidate'>
  previews: Pick<LayerPreviewService, 'render'>
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestGenerated'>
}

interface LayerAgentRunContext {
  projectVersionId: string
  documentId: string
  intent: string
  selectionMaskAssetId: string
  /** 旧运行没有记录选区图层时仍可收尾，只是不出定位叠加图。 */
  selectionLayerId: string | null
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
 * 引擎在降级收尾时把失败原因注入 proposal payload；候选解析必须接受这个字段。
 * 模型侧的输出契约仍是干净的 proposal schema，额外字段只出现在落库载荷中。
 */
const degradedProposalSchema = live2dLayerAgentProposalSchema.extend({
  degradedBy: z.array(z.string().min(1).max(64)).max(16).optional()
})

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
    const parsed = this.parseProposal(run)
    if (parsed === null) return 'skipped'
    const { proposal, proposalHash, degradedBy } = parsed
    if (normalizedIntent(proposal.intent) !== normalizedIntent(expected.intent)) return 'skipped'
    if (proposal.operations.length === 0) return 'skipped'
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
    const locateAssetId = await this.locateEvidence(document.id, expected)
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
        proposalHash,
        context: {
          projectVersionId: expected.projectVersionId,
          selectionMaskAssetId: expected.selectionMaskAssetId,
          ...(expected.selectionLayerId === null ? {} : { selectionLayerId: expected.selectionLayerId }),
          targetLayerIds: expected.targetLayerIds,
          baseRowVersion: document.rowVersion,
          baseContentHash: expected.baseContentHash,
          ...(degradedBy.length === 0 ? {} : { degradedBy })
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
          validation: candidateState.validation,
          ...(locateAssetId === null ? {} : { locateAssetId })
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

  /** 定位图只是卡片上的位置参考：原画缺失或渲染失败都按无图处理，不影响候选落库。 */
  private async locateEvidence(documentId: string, expected: LayerAgentRunContext): Promise<string | null> {
    try {
      const located = await locateLayerOnArtwork(
        { documents: this.deps.documents, assets: this.deps.assets },
        {
          documentId,
          layerIds: expected.targetLayerIds,
          maskAssetId: expected.selectionMaskAssetId,
          ...(expected.selectionLayerId === null ? {} : { selectionLayerId: expected.selectionLayerId })
        }
      )
      return located.overlayAssetId
    } catch {
      return null
    }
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
    const selectionLayerId = stringOf(context.selectionLayerId)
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
      selectionLayerId,
      targetLayerIds,
      baseContentHash
    }
  }

  private parseProposal(
    run: AgentRunRecord
  ): { proposal: Live2DLayerAgentProposal; proposalHash: string; degradedBy: string[] } | null {
    const output = run.output
    if (
      !isRecord(output) ||
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = degradedProposalSchema.safeParse(output.payload)
    if (!parsed.success) return null
    // hash 覆盖引擎合并后的完整载荷（含 payload 里的 degradedBy），必须在剥离前比对。
    if (hashCanonical(parsed.data) !== output.proposalHash) return null
    const { degradedBy: payloadDegradedBy, ...proposal } = parsed.data
    const envelopeDegradedBy = Array.isArray(output.degradedBy)
      ? output.degradedBy.filter((entry): entry is string => typeof entry === 'string')
      : []
    return {
      proposal,
      // 候选行的 hash 必须覆盖磁盘上的完整 payload（含降级标记），而不是剥离后的模型载荷。
      proposalHash: output.proposalHash,
      degradedBy: [...new Set([...envelopeDegradedBy, ...(payloadDegradedBy ?? [])])]
    }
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
