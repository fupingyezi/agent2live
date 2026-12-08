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
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import { LIVE2D_RIG_AGENT_DEFINITION_VERSION, LIVE2D_RIG_OPTIMIZE_ID } from './agent-definitions'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { RigPreviewAdapter } from './preview-adapter'

export interface RigAgentAdapterDeps {
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  editRuns: Pick<Live2DEditRunService, 'findByAgentRunId' | 'recordCandidate'>
  previews: RigPreviewAdapter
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

function previewFailure(error: unknown): AppError {
  if (error instanceof AppError) return error
  const code =
    isRecord(error) && typeof error.code === 'string' && error.code.length > 0
      ? error.code.slice(0, 64)
      : 'preview_failed'
  return new AppError('LIVE2D_BINDER_FAILED', { step: 'preview', reason: code })
}

/**
 * 已完成运行只在收尾阶段产生候选：基底 hash 不符、操作被拒绝或预览失败都按跳过处理，
 * 运行终态保持完成，用户可以重新发起新的运行。
 */
export class RigAgentAdapter {
  constructor(private readonly deps: RigAgentAdapterDeps) {}

  async finalizeCompletedRun(run: AgentRunRecord): Promise<RigAgentFinalizeResult> {
    if (run.status !== 'completed') return 'skipped'
    const expected = this.runContext(run)
    if (expected === null) return 'skipped'
    if (this.deps.editRuns.findByAgentRunId(run.id) !== null) return 'skipped'
    const proposal = this.parseProposal(run)
    if (proposal === null) return 'skipped'
    if (proposal.intent.trim() !== expected.intent) return 'skipped'
    let document
    try {
      document = this.deps.documents.get(expected.documentId)
    } catch {
      return 'skipped'
    }
    if (
      document.kind !== 'rig' ||
      document.live2dProjectVersionId !== expected.projectVersionId ||
      document.contentHash !== expected.baseContentHash
    ) {
      return 'skipped'
    }
    const baseState = live2dRigDocumentStateSchema.safeParse(document.state)
    if (!baseState.success) return 'skipped'
    const layerDocument = this.deps.documents
      .listVersionDocuments(document.live2dProjectVersionId)
      .find((candidate) => candidate.kind === 'layers')
    const layerState =
      layerDocument === undefined ? null : live2dLayerDocumentStateSchema.safeParse(layerDocument.state)
    if (layerState === null || !layerState.success) return 'skipped'
    // 目标部件为空表示整篇绑定文档可编辑；有显式目标时才限制部件操作的引用范围。
    const targets = new Set(expected.targetPartIds)
    if (targets.size > 0 && referencedPartIds(proposal.operations).some((partId) => !targets.has(partId))) {
      return 'skipped'
    }
    let candidateState
    try {
      candidateState = applyRigOperations(baseState.data, proposal.operations, {
        actor: 'ai',
        layerItems: layerState.data.items
      })
    } catch (error) {
      if (error instanceof RigOperationError) return 'skipped'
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
      throw previewFailure(error)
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
          return 'skipped'
        }
      }
      throw error
    }
    return 'recorded'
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
