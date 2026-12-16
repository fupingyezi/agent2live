import type Database from 'better-sqlite3'
import {
  LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  RigOperationError,
  applyRigOperations,
  hashCanonical,
  live2dLayerDocumentStateSchema,
  live2dRigAgentProposalSchema,
  live2dRigDocumentStateSchema,
  type Live2DRigAgentProposal,
  type RigOperation
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AuditService } from '../../../platform/services/audit'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import {
  LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  LIVE2D_RIG_OPTIMIZE_ID,
  LIVE2D_RIG_VERIFY_ID,
  live2dRigVerificationOutputSchema
} from './agent-definitions'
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

/** 提案只能引用用户指定的目标部件及其新增子部件。 */
function referencedPartIds(operations: readonly RigOperation[]): string[] {
  const ids: string[] = []
  for (const operation of operations) {
    switch (operation.type) {
      case 'set_part':
      case 'remove_part':
        ids.push(operation.partId)
        break
      case 'add_part':
        if (operation.part.parentId !== null) ids.push(operation.part.parentId)
        break
      default:
        break
    }
  }
  return ids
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

  async availability(): Promise<RigPreviewAvailability> {
    const result = await this.deps.previews.availability?.()
    return result ?? { available: true, reason: null }
  }

  async finalizeCompletedRun(run: AgentRunRecord): Promise<RigAgentFinalizeResult> {
    if (run.status !== 'completed') return 'skipped'
    const expected = this.runContext(run)
    if (expected === null) return this.skip(run, 'invalid_run_context')
    if (this.deps.editRuns.findByAgentRunId(run.id) !== null) return 'skipped'
    const proposal = this.parseProposal(run)
    if (proposal === null) return this.skip(run, 'invalid_proposal')
    if (proposal.intent.trim() !== expected.intent) return this.skip(run, 'intent_mismatch')
    if (!this.verifyChildrenPassed(run.id)) return this.skip(run, 'verify_not_passed')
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
      document.contentHash !== expected.baseContentHash
    ) {
      return this.skip(run, 'base_changed')
    }
    const baseState = live2dRigDocumentStateSchema.safeParse(document.state)
    if (!baseState.success) return this.skip(run, 'invalid_rig_state')
    const layerDocument = this.deps.documents
      .listVersionDocuments(document.live2dProjectVersionId)
      .find((candidate) => candidate.kind === 'layers')
    const layerState =
      layerDocument === undefined ? null : live2dLayerDocumentStateSchema.safeParse(layerDocument.state)
    if (layerState === null || !layerState.success) return this.skip(run, 'layer_document_invalid')
    // 目标部件为空表示整篇绑定文档可编辑；有显式目标时才限制部件操作的引用范围。
    const targets = new Set(expected.targetPartIds)
    if (targets.size > 0 && referencedPartIds(proposal.operations).some((partId) => !targets.has(partId))) {
      return this.skip(run, 'target_part_out_of_scope')
    }
    let candidateState
    try {
      candidateState = applyRigOperations(baseState.data, proposal.operations, {
        actor: 'ai',
        layerItems: layerState.data.items
      })
    } catch (error) {
      if (error instanceof RigOperationError) {
        const first = error.blockers[0]?.code ?? 'RIG_OPERATION_INVALID'
        return this.skip(run, `invalid_operations:${first}`)
      }
      throw error
    }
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

  /** 验证子是候选门禁：缺少或任一 verifier 失败时不能记录候选。 */
  private verifyChildrenPassed(runId: string): boolean {
    const rows = this.deps.db
      .prepare(
        `select status, output_json from agent_runs
         where parent_run_id = ? and definition_id = ? and definition_version = ?`
      )
      .all(runId, LIVE2D_RIG_VERIFY_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION) as Array<{
      status: string
      output_json: string | null
    }>
    if (rows.length === 0) return false
    for (const row of rows) {
      if (row.status !== 'completed' || row.output_json === null) return false
      try {
        const output = JSON.parse(row.output_json) as { kind?: unknown; payload?: unknown }
        if (output.kind !== 'child_result') return false
        const parsed = live2dRigVerificationOutputSchema.safeParse(output.payload)
        if (!parsed.success || parsed.data.passed !== true) return false
      } catch {
        return false
      }
    }
    return true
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
    return { projectVersionId, documentId, intent, targetPartIds, baseContentHash }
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
