import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  boardReferenceAssetsSchema,
  hashCanonical,
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  live2dLayerDocumentStateSchema,
  live2dLayerStateOutputSchema,
  type BoardReferenceAsset,
  type LayerOperation,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerStateResult
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { AuditService } from '../../../platform/services/audit'
import type { Live2DDocumentService } from '../documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { Live2DEditRunService } from '../edit-runs'
import {
  applyLayerOperationBatch,
  createLayerOperationAssetLookup,
  type LayerOperationAssetLookup
} from './operation-validator'
import type { LayerPreviewService } from './preview-service'
import { LIVE2D_LAYERS_AGENT_DEFINITION_VERSION, LIVE2D_LAYERS_STATE_ID } from './agent-definitions'

export interface LayerStateAdapterDeps {
  db: Database.Database
  documents: Pick<Live2DDocumentService, 'get'>
  editRuns: Pick<
    Live2DEditRunService,
    'findByAgentRunIdAndResultId' | 'recordResultCandidate' | 'recordFailedResult'
  >
  previews: Pick<LayerPreviewService, 'render'>
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestGenerated'>
  audit?: Pick<AuditService, 'append'>
}

interface LayerStateRunContext {
  projectVersionId: string
  documentId: string
  intent: string
  source: 'auto' | 'agent'
  boardReferenceAssets: BoardReferenceAsset[]
  baseContentHash: string
}

export type LayerStateFinalizeResult = 'recorded' | 'skipped'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function reasonOf(error: unknown): string {
  if (error instanceof AppError) {
    const reason = error.details['reason']
    if (typeof reason === 'string' && reason.length > 0) return reason.slice(0, 500)
    return error.code
  }
  if (error instanceof Error && error.message.length > 0) return error.message.slice(0, 500)
  return 'unknown error'
}

function newLayerId(): string {
  return `lyr_${randomUUID().replace(/-/g, '')}`
}

function referenceAssetIdsOfResult(
  result: Live2DLayerStateResult,
  context: LayerStateRunContext
): string[] | undefined {
  const raw = result.evidence['referenceAssetIds']
  if (!Array.isArray(raw)) return undefined
  const allowed = new Set(context.boardReferenceAssets.map((reference) => reference.assetId))
  const ids = [
    ...new Set(raw.filter((entry): entry is string => typeof entry === 'string' && allowed.has(entry)))
  ]
  return ids.length === 0 ? undefined : ids.slice(0, 16)
}

function operationsForResult(
  result: Live2DLayerStateResult,
  context: LayerStateRunContext
): LayerOperation[] {
  const operations: LayerOperation[] = []
  const newLayerIds: string[] = []
  const referenceAssetIds = referenceAssetIdsOfResult(result, context)
  for (const newLayer of result.newLayers ?? []) {
    const layerId = newLayerId()
    newLayerIds.push(layerId)
    const layer: Live2DLayerDocumentItem = {
      id: layerId,
      name: newLayer.name,
      role: newLayer.role,
      bbox: newLayer.bbox,
      visible: result.kind === 'add_layer',
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: newLayer.previewAssetId,
      pixelAssetId: newLayer.pixelAssetId,
      locked: false,
      source: {
        kind: result.kind === 'add_layer_state' ? 'layer_state' : 'missing_layer',
        ...(referenceAssetIds === undefined ? {} : { referenceAssetIds })
      }
    }
    operations.push({
      type: 'add_layer',
      layer,
      ...(result.kind === 'add_layer' && newLayer.afterLayerId !== undefined && newLayer.afterLayerId !== null
        ? { afterLayerId: newLayer.afterLayerId }
        : {})
    })
  }
  if (result.kind === 'add_layer_state') {
    operations.push({
      type: 'add_layer_state',
      state: {
        id: result.id,
        label: result.label,
        showLayerIds: newLayerIds,
        hideLayerIds: result.hideLayerIds ?? [],
        source: context.source
      }
    })
  }
  return operations
}

/**
 * 图层状态运行收尾：一次运行内多个结果各自落成独立候选，失败结果保留为 failed 行；
 * 任一结果的校验、预览或落库失败都不影响其他结果。
 */
export class LayerStateAdapter {
  private readonly lookupAsset: LayerOperationAssetLookup

  constructor(private readonly deps: LayerStateAdapterDeps) {
    this.lookupAsset = createLayerOperationAssetLookup(deps.db)
  }

  async finalizeCompletedRun(run: AgentRunRecord): Promise<LayerStateFinalizeResult> {
    if (run.status !== 'completed') return 'skipped'
    const expected = this.runContext(run)
    if (expected === null) return this.skip(run, 'invalid_run_context')
    const parsedOutput = this.parseOutput(run)
    if (parsedOutput === null) return this.skip(run, 'invalid_output')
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
    let recorded = false
    for (const result of parsedOutput.results) {
      if (this.deps.editRuns.findByAgentRunIdAndResultId(run.id, result.id) !== null) continue
      const resultContext = this.candidateContext(expected, document.rowVersion, result)
      const proposalHash = hashCanonical(result)
      if (result.status === 'failed') {
        await this.recordFailed(run, result, expected, document.rowVersion, resultContext, proposalHash)
        continue
      }
      if (result.kind === 'add_layer_state' && result.id.length === 0) continue
      const operations = operationsForResult(result, expected)
      let candidateState: Live2DLayerDocumentState
      try {
        candidateState = applyLayerOperationBatch({
          storedState: baseState.data,
          operations,
          actor: 'ai',
          run: { id: run.id },
          lookupAsset: this.lookupAsset
        })
      } catch (error) {
        await this.recordFailed(
          run,
          result,
          expected,
          document.rowVersion,
          resultContext,
          proposalHash,
          `invalid_operations:${reasonOf(error)}`
        )
        continue
      }
      let preview
      try {
        preview = await this.deps.previews.render({
          documentId: document.id,
          state: baseState.data,
          operations,
          activeLayerStateId: result.kind === 'add_layer_state' ? result.id : null
        })
      } catch (error) {
        const code =
          error instanceof AppError ? error.code : error instanceof Error ? error.name : 'preview_failed'
        await this.recordFailed(
          run,
          result,
          expected,
          document.rowVersion,
          resultContext,
          proposalHash,
          `preview_failed:${code}`
        )
        continue
      }
      try {
        await this.deps.editRuns.recordResultCandidate({
          agentRunId: run.id,
          resultId: result.id,
          documentId: document.id,
          definitionId: LIVE2D_LAYERS_STATE_ID,
          definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
          baseRowVersion: document.rowVersion,
          baseContentHash: expected.baseContentHash,
          intent: expected.intent,
          operationSource: 'ai',
          proposalSchema: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
          proposalHash,
          context: resultContext,
          candidateOperations: operations,
          beforeAssetIds: [preview.beforeAssetId],
          afterAssetIds: [preview.afterAssetId],
          evidence: {
            ...result.evidence,
            kind: result.kind,
            label: result.label,
            newLayerCount: result.newLayers?.length ?? 0,
            ...(result.hideLayerIds === undefined ? {} : { hideLayerIds: result.hideLayerIds }),
            validation: candidateState.validation
          }
        })
        recorded = true
      } catch (error) {
        if (
          error instanceof AppError &&
          (error.code === 'LIVE2D_EDIT_RUN_STALE' || error.code === 'RESOURCE_NOT_FOUND')
        ) {
          continue
        }
        throw error
      }
    }
    return recorded ? 'recorded' : 'skipped'
  }

  private async recordFailed(
    run: AgentRunRecord,
    result: Live2DLayerStateResult,
    expected: LayerStateRunContext,
    baseRowVersion: number,
    context: Record<string, unknown>,
    proposalHash: string,
    failureOverride?: string
  ): Promise<void> {
    const failureReason = failureOverride ?? result.failureReason ?? 'result failed'
    try {
      await this.deps.editRuns.recordFailedResult({
        agentRunId: run.id,
        resultId: result.id,
        documentId: expected.documentId,
        definitionId: LIVE2D_LAYERS_STATE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        baseRowVersion,
        baseContentHash: expected.baseContentHash,
        intent: expected.intent,
        operationSource: 'ai',
        proposalSchema: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
        proposalHash,
        context,
        evidence: {
          ...result.evidence,
          kind: result.kind,
          label: result.label,
          failureReason: failureReason.slice(0, 500)
        }
      })
    } catch (error) {
      if (
        error instanceof AppError &&
        (error.code === 'LIVE2D_EDIT_RUN_STALE' || error.code === 'RESOURCE_NOT_FOUND')
      ) {
        return
      }
      throw error
    }
  }

  private candidateContext(
    expected: LayerStateRunContext,
    baseRowVersion: number,
    result: Live2DLayerStateResult
  ): Record<string, unknown> {
    return {
      projectVersionId: expected.projectVersionId,
      source: expected.source,
      resultId: result.id,
      kind: result.kind,
      label: result.label,
      baseRowVersion,
      baseContentHash: expected.baseContentHash,
      ...(expected.boardReferenceAssets.length === 0
        ? {}
        : { boardReferenceAssetIds: expected.boardReferenceAssets.map((reference) => reference.assetId) })
    }
  }

  private skip(run: AgentRunRecord, reason: string): LayerStateFinalizeResult {
    try {
      this.deps.audit?.append({
        actor: { kind: 'system', component: 'live2d-layer-state-agent' },
        action: 'live2d_layer_state_agent.finalize_skipped',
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

  private runContext(run: AgentRunRecord): LayerStateRunContext | null {
    if (
      run.definitionId !== LIVE2D_LAYERS_STATE_ID ||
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
    const source = context.source === 'auto' ? 'auto' : context.source === 'agent' ? 'agent' : null
    const boardReferences = boardReferenceAssetsSchema.safeParse(context.boardReferenceAssets ?? [])
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      intent === null ||
      source === null ||
      !boardReferences.success ||
      baseContentHash === null
    ) {
      return null
    }
    return {
      projectVersionId,
      documentId,
      intent,
      source,
      boardReferenceAssets: boardReferences.data,
      baseContentHash
    }
  }

  private parseOutput(run: AgentRunRecord) {
    const output = run.output
    if (
      !isRecord(output) ||
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = live2dLayerStateOutputSchema.safeParse(output.payload)
    if (!parsed.success) return null
    if (
      hashCanonical(parsed.data) !== output.proposalHash &&
      hashCanonical(output.payload) !== output.proposalHash
    ) {
      return null
    }
    return parsed.data
  }
}
