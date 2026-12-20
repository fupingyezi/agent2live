import type Database from 'better-sqlite3'
import {
  LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  hashCanonical,
  live2dLayerDocumentStateSchema,
  live2dRigAgentProposalSchema,
  live2dRigDocumentStateSchema,
  type Live2DRigDocumentState,
  type Live2DRigAgentProposal
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AuditService } from '../../../platform/services/audit'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import { LIVE2D_RIG_AGENT_DEFINITION_VERSION, LIVE2D_RIG_OPTIMIZE_ID } from './agent-definitions'
import { evaluateRigProposal } from './rig-agent-validation'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { RigPreviewAdapter, RigPreviewAvailability } from './preview-adapter'

export interface RigAgentAdapterDeps {
  db: Database.Database
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  editRuns: Pick<Live2DEditRunService, 'findByAgentRunId' | 'recordCandidate'>
  previews: RigPreviewAdapter
  audit?: Pick<AuditService, 'append'>
}

interface RigAgentRunContext {
  projectVersionId: string
  documentId: string
  intent: string
  targetPartIds: string[]
  baseRowVersion: number
  baseContentHash: string
}

export type RigAgentFinalizeResult = 'recorded' | 'skipped'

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

function skipReasonOf(error: unknown, fallback: string): string {
  if (error instanceof AppError) {
    const reason = typeof error.details['reason'] === 'string' ? error.details['reason'] : null
    return (reason === null ? error.code : `${error.code}:${reason}`).slice(0, 120)
  }
  if (isRecord(error) && typeof error.code === 'string' && error.code.length > 0) {
    return error.code.slice(0, 120)
  }
  return fallback
}

/**
 * 已完成运行只在收尾阶段产生候选：基底 hash 不符、操作被拒绝或预览失败都按跳过处理，
 * 运行终态保持完成，用户可以重新发起新的运行。
 */
export class RigAgentAdapter {
  constructor(private readonly deps: RigAgentAdapterDeps) {}

  async availability(state?: Live2DRigDocumentState): Promise<RigPreviewAvailability> {
    const result = await this.deps.previews.availability?.(state)
    return result ?? { available: true, reason: null }
  }

  async releaseRun(runId: string) {
    await this.deps.previews.releaseRun?.(runId)
  }

  async finalizeCompletedRun(run: AgentRunRecord): Promise<RigAgentFinalizeResult> {
    if (run.status !== 'completed') return 'skipped'
    const expected = this.runContext(run)
    if (expected === null) return this.skip(run, 'invalid_run_context')
    if (this.deps.editRuns.findByAgentRunId(run.id) !== null) return 'skipped'
    const proposal = this.parseProposal(run)
    if (proposal === null) return this.skip(run, 'invalid_proposal')
    // The model can paraphrase intent. Use the frozen request for attribution and preserve the original proposal hash.
    if (proposal.operations.length === 0) return this.skip(run, 'empty_operations')
    let document
    try {
      document = this.deps.documents.get(expected.documentId)
    } catch {
      return this.skip(run, 'document_missing')
    }
    if (
      document.kind !== 'rig' ||
      document.live2dProjectVersionId !== expected.projectVersionId ||
      document.rowVersion !== expected.baseRowVersion ||
      document.contentHash !== expected.baseContentHash
    ) {
      return this.skip(run, 'base_changed')
    }
    const baseState = live2dRigDocumentStateSchema.safeParse(document.state)
    if (!baseState.success) return this.skip(run, 'invalid_rig_state')
    const layerState = this.readLayers(document.live2dProjectVersionId)
    if (!layerState.success) return this.skip(run, 'layer_document_invalid')
    const evaluation = evaluateRigProposal({
      operations: proposal.operations,
      facts: {
        documentId: document.id,
        targetPartIds: expected.targetPartIds,
        state: baseState.data,
        layerItems: layerState.data.items
      }
    })
    const blocker = evaluation.issues.find((issue) => issue.severity === 'block')
    if (blocker !== undefined) return this.skip(run, `invalid_operations:${blocker.code}`)
    let candidateState = evaluation.candidateState
    if (candidateState === null) return this.skip(run, 'invalid_candidate_state')
    let preview
    try {
      preview = await this.deps.previews.render({
        runId: run.id,
        documentId: document.id,
        projectVersionId: document.live2dProjectVersionId,
        state: baseState.data,
        operations: proposal.operations,
        signal: new AbortController().signal
      })
      candidateState = verifiedCandidateState(baseState.data, candidateState, preview.candidateState)
    } catch (error) {
      return this.skip(run, `preview_failed:${skipReasonOf(error, 'preview_failed')}`)
    }
    try {
      await this.deps.editRuns.recordCandidate({
        agentRunId: run.id,
        documentId: document.id,
        definitionId: LIVE2D_RIG_OPTIMIZE_ID,
        definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
        baseRowVersion: document.rowVersion,
        baseContentHash: expected.baseContentHash,
        intent: expected.intent,
        operationSource: 'ai',
        proposalSchema: LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(proposal),
        context: {
          projectVersionId: expected.projectVersionId,
          targetPartIds: expected.targetPartIds,
          baseRowVersion: document.rowVersion,
          baseContentHash: expected.baseContentHash,
          sourceLayerContentHash: baseState.data.sourceLayerContentHash
        },
        candidateState: candidateState as unknown as Record<string, unknown>,
        beforeAssetIds: preview.beforeAssetIds,
        afterAssetIds: preview.afterAssetIds,
        evidence: {
          summary: proposal.evidence.summary,
          ...(proposal.evidence.rootCause === undefined ? {} : { rootCause: proposal.evidence.rootCause }),
          previewUrls: preview.previewUrls,
          proposedPreviewAssetIds: proposal.evidence.previewAssetIds ?? [],
          binder: {
            needsRebind: baseState.data.needsRebind,
            sourceLayerContentHash: baseState.data.sourceLayerContentHash,
            binderStateAssetId: baseState.data.binderStateAssetId
          },
          operationCount: proposal.operations.length,
          validation: candidateState.validation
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

  /** 收尾跳过写审计记录，避免 completed 运行无候选成为不可解释的黑洞。 */
  private skip(run: AgentRunRecord, reason: string): RigAgentFinalizeResult {
    try {
      this.deps.audit?.append({
        actor: { kind: 'system', component: 'live2d-rig-agent' },
        action: 'live2d_rig_agent.finalize_skipped',
        targetType: 'agent_run',
        targetId: run.id,
        outcome: 'failed',
        requestId: run.id,
        traceId: run.id,
        metadata: { reason: reason.slice(0, 200) }
      })
    } catch {
      // 审计写入失败不能改变收尾结果；跳过原因仍由返回值表达。
    }
    return 'skipped'
  }

  private readLayers(versionId: string) {
    const layer = this.deps.documents.listVersionDocuments(versionId).find((d) => d.kind === 'layers')
    return live2dLayerDocumentStateSchema.safeParse(layer?.state)
  }

  private runContext(run: AgentRunRecord): RigAgentRunContext | null {
    if (
      run.definitionId !== LIVE2D_RIG_OPTIMIZE_ID ||
      run.definitionVersion !== LIVE2D_RIG_AGENT_DEFINITION_VERSION ||
      run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE
    ) {
      return null
    }
    const context = run.context
    if (!isRecord(context) || context.documentKind !== 'rig') return null
    const documentId = stringOf(context.documentId)
    const projectVersionId = stringOf(context.projectVersionId)
    const intent = stringOf(context.intent)
    const targetPartIds = stringsOf(context.targetPartIds)
    const baseRowVersion = context.baseRowVersion
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      intent === null ||
      typeof baseRowVersion !== 'number' ||
      baseContentHash === null
    ) {
      return null
    }
    return { projectVersionId, documentId, intent, targetPartIds, baseRowVersion, baseContentHash }
  }

  private parseProposal(run: AgentRunRecord): Live2DRigAgentProposal | null {
    const output = run.output
    if (
      !isRecord(output) ||
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = live2dRigAgentProposalSchema.safeParse(output.payload)
    if (!parsed.success) return null
    if (hashCanonical(parsed.data) !== output.proposalHash) return null
    return parsed.data
  }
}

function verifiedCandidateState(
  base: Live2DRigDocumentState,
  local: Live2DRigDocumentState,
  rendered?: Live2DRigDocumentState
) {
  if (!base.psd2live) return local
  if (!rendered?.psd2live || rendered.sourceLayerContentHash !== base.sourceLayerContentHash)
    throw new AppError('LIVE2D_BINDER_FAILED', { reason: 'missing_project' })
  return rendered
}
