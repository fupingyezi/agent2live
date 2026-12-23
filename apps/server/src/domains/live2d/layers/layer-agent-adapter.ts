import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  cutPathHashOf,
  hashCanonical,
  live2dLayerAgentProposalSchema,
  live2dLayerCutPathSchema,
  live2dLayerDocumentStateSchema,
  type Live2DLayerAgentProposal,
  type Live2DLayerCutPath
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { AuditService } from '../../../platform/services/audit'
import type { Live2DDocumentService } from '../documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { Live2DEditRunService } from '../edit-runs'
import {
  createLayerOperationAssetLookup,
  type LayerOperationAssetLookup,
  type LayerOperationRunScope
} from './operation-validator'
import { locateLayerOnArtwork } from './locate'
import { evaluateLayerProposal } from './layer-proposal-validation'
import type { LayerPreviewService } from './preview-service'
import { LIVE2D_LAYERS_OPTIMIZE_ID, isSupportedLive2DLayersDefinitionVersion } from './agent-definitions'

export interface LayerAgentAdapterDeps {
  db: Database.Database
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  editRuns: Pick<Live2DEditRunService, 'findByAgentRunId' | 'recordCandidate'>
  previews: Pick<LayerPreviewService, 'render'>
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestGenerated'>
  audit?: Pick<AuditService, 'append'>
}

interface LayerAgentRunContext {
  projectVersionId: string
  documentId: string
  intent: string
  cutPath: Live2DLayerCutPath | null
  selectionMaskAssetId: string | null
  /** 只有显式 null 才证明选区使用文档坐标；旧运行未记录该字段时不生成定位叠加图。 */
  selectionLayerPositioned: boolean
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
    if (expected === null) return this.skip(run, 'invalid_run_context')
    if (this.deps.editRuns.findByAgentRunId(run.id) !== null) return 'skipped'
    const parsed = this.parseProposal(run)
    if (parsed === null) return this.skip(run, 'invalid_proposal')
    const { proposal, proposalHash, degradedBy } = parsed
    if (proposal.operations.length === 0) return this.skip(run, 'empty_operations')
    let document
    try {
      document = this.deps.documents.get(expected.documentId)
    } catch {
      return this.skip(run, 'document_missing')
    }
    if (
      document.kind !== 'layers' ||
      document.live2dProjectVersionId !== expected.projectVersionId ||
      document.contentHash !== expected.baseContentHash
    ) {
      return this.skip(run, 'base_changed')
    }
    const baseState = live2dLayerDocumentStateSchema.safeParse(document.state)
    if (!baseState.success) return this.skip(run, 'invalid_base_state')
    const runScope: LayerOperationRunScope = { id: run.id, assetRunIds: [] }
    const evaluation = evaluateLayerProposal({
      operations: proposal.operations,
      previewAssetIds: proposal.evidence.previewAssetIds,
      facts: {
        documentId: document.id,
        targetLayerIds: expected.targetLayerIds,
        cutPath: expected.cutPath,
        state: baseState.data
      },
      runScope,
      lookupAsset: this.lookupAsset
    })
    const blocker = evaluation.issues.find((issue) => issue.severity === 'block')
    if (blocker !== undefined) return this.skip(run, `invalid_operations:${blocker.message}`)
    const candidateState = evaluation.candidateState
    if (candidateState === null) return this.skip(run, 'invalid_candidate_state')
    const addedStateIds = proposal.operations
      .filter((operation) => operation.type === 'add_layer_state')
      .map((operation) => operation.state.id)
    const activeLayerStateId = addedStateIds.at(-1) ?? null
    let preview
    try {
      preview = await this.deps.previews.render({
        documentId: document.id,
        state: baseState.data,
        operations: proposal.operations,
        ...(activeLayerStateId === null ? {} : { activeLayerStateId })
      })
    } catch (error) {
      const code =
        error instanceof AppError ? error.code : error instanceof Error ? error.name : 'preview_failed'
      return this.skip(run, `preview_failed:${code}`)
    }
    const locateAssetId = await this.locateEvidence(document.id, expected)
    try {
      await this.deps.editRuns.recordCandidate({
        agentRunId: run.id,
        documentId: document.id,
        definitionId: LIVE2D_LAYERS_OPTIMIZE_ID,
        definitionVersion: run.definitionVersion,
        baseRowVersion: document.rowVersion,
        baseContentHash: expected.baseContentHash,
        intent: expected.intent,
        operationSource: 'ai',
        proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
        proposalHash,
        context: this.candidateContext(expected, document.rowVersion, degradedBy),
        candidateState: candidateState as unknown as Record<string, unknown>,
        beforeAssetIds: [preview.beforeAssetId],
        afterAssetIds: [preview.afterAssetId],
        evidence: {
          summary: proposal.evidence.summary,
          previewAssetIds: proposal.evidence.previewAssetIds,
          operationCount: proposal.operations.length,
          validation: candidateState.validation,
          ...(locateAssetId === null ? {} : { locateAssetId })
        }
      })
    } catch (error) {
      if (error instanceof AppError) {
        if (error.code === 'LIVE2D_EDIT_RUN_STALE' || error.code === 'RESOURCE_NOT_FOUND') {
          return this.skip(run, `candidate_rejected:${error.code}`)
        }
      }
      throw error
    }
    return 'recorded'
  }

  private candidateContext(
    expected: LayerAgentRunContext,
    baseRowVersion: number,
    degradedBy: readonly string[]
  ): Record<string, unknown> {
    return {
      projectVersionId: expected.projectVersionId,
      selectionMaskAssetId: expected.selectionMaskAssetId,
      ...(expected.selectionLayerPositioned ? { selectionLayerId: null } : {}),
      targetLayerIds: expected.targetLayerIds,
      ...(expected.cutPath === null
        ? {}
        : {
            cutPathTargetLayerId: expected.cutPath.targetLayerId,
            cutPathHash: cutPathHashOf(expected.cutPath)
          }),
      baseRowVersion,
      baseContentHash: expected.baseContentHash,
      ...(degradedBy.length === 0 ? {} : { degradedBy })
    }
  }

  /** 收尾跳过写审计，避免 completed 运行无候选无法排查。 */
  private skip(run: AgentRunRecord, reason: string): LayerAgentFinalizeResult {
    try {
      this.deps.audit?.append({
        actor: { kind: 'system', component: 'live2d-layer-agent' },
        action: 'live2d_layer_agent.finalize_skipped',
        targetType: 'agent_run',
        targetId: run.id,
        outcome: 'failed',
        requestId: run.id,
        traceId: run.id,
        metadata: { reason: reason.slice(0, 200) }
      })
    } catch {
      // 审计写入失败不改变收尾结论。
    }
    return 'skipped'
  }

  /** 定位图只是卡片上的位置参考：原画缺失或渲染失败都按无图处理，不影响候选落库。 */
  private async locateEvidence(documentId: string, expected: LayerAgentRunContext): Promise<string | null> {
    if (expected.selectionMaskAssetId === null || !expected.selectionLayerPositioned) return null
    try {
      const located = await locateLayerOnArtwork(
        { documents: this.deps.documents, assets: this.deps.assets },
        {
          documentId,
          layerIds: expected.targetLayerIds,
          maskAssetId: expected.selectionMaskAssetId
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
      !isSupportedLive2DLayersDefinitionVersion(run.definitionVersion) ||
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
    // 只有显式 null 的选区图层字段才表示文档坐标；缺失字段或旧局部 mask id 都不能安全定位。
    const selectionLayerPositioned =
      Object.hasOwn(context, 'selectionLayerId') && context.selectionLayerId === null
    let cutPath: Live2DLayerCutPath | null = null
    if (context.cutPath !== undefined && context.cutPath !== null) {
      const parsedCutPath = live2dLayerCutPathSchema.safeParse(context.cutPath)
      if (!parsedCutPath.success) return null
      cutPath = parsedCutPath.data
    }
    const targetLayerIds = stringsOf(context.targetLayerIds)
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      intent === null ||
      baseContentHash === null
    ) {
      return null
    }
    return {
      projectVersionId,
      documentId,
      intent,
      cutPath,
      selectionMaskAssetId,
      selectionLayerPositioned,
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
}
