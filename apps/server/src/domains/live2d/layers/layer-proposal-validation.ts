import type Database from 'better-sqlite3'
import {
  layerOperationsSchema,
  live2dLayerCutPathSchema,
  live2dLayerDocumentStateSchema,
  type LayerOperation,
  type LayerValidateIssue,
  type Live2DLayerCutPath,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AgentRuntimeError } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import {
  applyLayerOperationBatch,
  createLayerOperationAssetLookup,
  validateLayerEvidenceAssets,
  type LayerOperationAssetLookup,
  type LayerOperationRunScope
} from './operation-validator'

export interface LayerProposalValidationPayload {
  operations: unknown
  previewAssetIds?: unknown
}

export interface LayerProposalValidateInput extends LayerProposalValidationPayload {
  runId: string
  snapshot: unknown
}

export interface LayerProposalValidationResult {
  ok: boolean
  issues: LayerValidateIssue[]
}

export type LayerProposalValidator = (
  input: LayerProposalValidateInput
) => Promise<LayerProposalValidationResult>

export interface LayerProposalValidatorDeps {
  db: Database.Database
}

export interface LayerProposalFacts {
  documentId: string
  targetLayerIds: string[]
  cutPath: Live2DLayerCutPath | null
  state: Live2DLayerDocumentState
}

export interface LayerProposalEvaluationInput {
  operations: unknown
  previewAssetIds?: unknown
  facts: LayerProposalFacts
  runScope: LayerOperationRunScope
  lookupAsset: LayerOperationAssetLookup
}

export interface LayerProposalEvaluation {
  issues: LayerValidateIssue[]
  candidateState: Live2DLayerDocumentState | null
}

const MAX_ISSUES = 64

const MAX_MESSAGE_LENGTH = 500

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function snapshotFactsOf(snapshot: unknown): LayerProposalFacts | string {
  const root = recordOf(snapshot)
  if (!root) return 'snapshot is invalid'
  const documentId = typeof root.documentId === 'string' && root.documentId.length > 0 ? root.documentId : ''
  if (documentId.length === 0) return 'snapshot documentId is missing'
  if (!Array.isArray(root.targetLayerIds)) return 'snapshot targetLayerIds is invalid'
  const targetLayerIds = root.targetLayerIds.filter(
    (item): item is string => typeof item === 'string' && item.length > 0
  )
  if (targetLayerIds.length !== root.targetLayerIds.length) {
    return 'snapshot targetLayerIds is invalid'
  }
  const documents = recordOf(root.documents)
  const layers = documents === null ? null : recordOf(documents.layers)
  const rawState = layers === null ? null : layers.state
  const state = live2dLayerDocumentStateSchema.safeParse(rawState)
  if (!state.success) return 'snapshot layer document state is invalid'
  const rawCutPath = root.cutPath
  let cutPath: Live2DLayerCutPath | null = null
  if (rawCutPath !== undefined && rawCutPath !== null) {
    const parsedCutPath = live2dLayerCutPathSchema.safeParse(rawCutPath)
    if (!parsedCutPath.success) return 'snapshot cutPath is invalid'
    cutPath = parsedCutPath.data
  }
  return { documentId, targetLayerIds, cutPath, state: state.data }
}

function evidenceIdsOf(value: unknown): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const ids = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return ids.length === value.length ? ids : null
}

function reasonOf(error: unknown): string {
  if (error instanceof AppError) {
    const reason = error.details['reason']
    return typeof reason === 'string' && reason.length > 0 ? reason.slice(0, MAX_MESSAGE_LENGTH) : error.code
  }
  if (error instanceof AgentRuntimeError) return error.code
  if (error instanceof Error && error.message.length > 0) {
    return error.message.slice(0, MAX_MESSAGE_LENGTH)
  }
  return 'layer proposal validation failed'
}

function block(code: string, message: string, layerId?: string): LayerValidateIssue {
  return {
    severity: 'block',
    code,
    message: message.slice(0, MAX_MESSAGE_LENGTH),
    ...(layerId === undefined ? {} : { layerId })
  }
}

function warning(code: string, message: string, layerId?: string): LayerValidateIssue {
  return {
    severity: 'warning',
    code,
    message: message.slice(0, MAX_MESSAGE_LENGTH),
    ...(layerId === undefined ? {} : { layerId })
  }
}

/** 查询运行子树内产生资产的 run id；工具生成的像素与预览按此范围归属。 */
function assetRunIdsOf(db: Database.Database, runId: string): string[] {
  const rows = db
    .prepare(
      `with recursive descendants(id) as (
         select id from agent_runs where parent_run_id = ?
         union all
         select r.id from agent_runs r join descendants d on r.parent_run_id = d.id
       )
       select id from descendants`
    )
    .all(runId) as Array<{ id: string }>
  return rows.map((row) => row.id)
}

function outOfScopeLayerIds(
  operations: readonly LayerOperation[],
  targetLayerIds: readonly string[]
): string[] {
  if (targetLayerIds.length === 0) return []
  const allowed = new Set(targetLayerIds)
  for (const operation of operations) {
    if (operation.type === 'add_layer') allowed.add(operation.layer.id)
  }
  const ids: string[] = []
  for (const operation of operations) {
    if (operation.type === 'add_layer' || operation.type === 'add_layer_state') continue
    if (allowed.has(operation.layerId) || ids.includes(operation.layerId)) continue
    ids.push(operation.layerId)
  }
  return ids
}

function evidenceIssues(
  input: LayerProposalEvaluationInput,
  evidenceIds: string[] | null
): LayerValidateIssue[] {
  if (evidenceIds === null) return [block('EVIDENCE_INVALID', 'evidence previewAssetIds are invalid')]
  if (evidenceIds.length === 0) return []
  try {
    validateLayerEvidenceAssets(evidenceIds, input.lookupAsset, {
      documentId: input.facts.documentId,
      run: input.runScope
    })
    return []
  } catch (error) {
    return [block('EVIDENCE_ASSET_REJECTED', reasonOf(error))]
  }
}

function scopeWarnings(
  operations: readonly LayerOperation[],
  targetLayerIds: readonly string[]
): LayerValidateIssue[] {
  return outOfScopeLayerIds(operations, targetLayerIds).map((layerId) =>
    warning('TARGET_OUT_OF_SCOPE', `operation touches a layer outside targetLayerIds: ${layerId}`, layerId)
  )
}

function documentValidationWarnings(state: Live2DLayerDocumentState): LayerValidateIssue[] {
  return [
    ...state.validation.blockers.map((entry) => warning('DOCUMENT_VALIDATION_BLOCKER', entry)),
    ...state.validation.warnings.map((entry) => warning('DOCUMENT_VALIDATION_WARNING', entry))
  ]
}

function applyOperations(input: LayerProposalEvaluationInput, operations: readonly LayerOperation[]) {
  try {
    const candidateState = applyLayerOperationBatch({
      storedState: input.facts.state,
      operations,
      actor: 'ai',
      run: input.runScope,
      lookupAsset: input.lookupAsset,
      cutPath: input.facts.cutPath
    })
    return {
      candidateState,
      issues: documentValidationWarnings(candidateState)
    }
  } catch (error) {
    return { candidateState: null, issues: [block('OPERATION_REJECTED', reasonOf(error))] }
  }
}

/**
 * 提案评估同时给出可应用性与质量提示：可应用性问题为 block，范围越界与文档质量提示为 warning。
 * 工具校验与收尾共用这套判定，避免两边规则漂移。
 */
export function evaluateLayerProposal(input: LayerProposalEvaluationInput): LayerProposalEvaluation {
  if (Array.isArray(input.operations) && input.operations.length === 0) {
    return { issues: [block('OPERATIONS_EMPTY', 'layer operations are empty')], candidateState: null }
  }
  const parsed = layerOperationsSchema.safeParse(input.operations)
  if (!parsed.success) {
    return {
      issues: [block('OPERATIONS_INVALID', 'layer operations are invalid')],
      candidateState: null
    }
  }
  const operations = parsed.data
  const applied = applyOperations(input, operations)
  const issues = [
    ...evidenceIssues(input, evidenceIdsOf(input.previewAssetIds)),
    ...scopeWarnings(operations, input.facts.targetLayerIds),
    ...applied.issues
  ]
  return { issues: issues.slice(0, MAX_ISSUES), candidateState: applied.candidateState }
}

/** 宿主校验：读取冻结快照与运行资产，返回结构化 issues，不做任何候选写入。 */
export function createLayerProposalValidator(deps: LayerProposalValidatorDeps): LayerProposalValidator {
  const lookupAsset = createLayerOperationAssetLookup(deps.db)
  return async (input) => {
    const facts = snapshotFactsOf(input.snapshot)
    if (typeof facts === 'string') {
      return { ok: false, issues: [block('SNAPSHOT_INVALID', facts)] }
    }
    const runScope: LayerOperationRunScope = {
      id: input.runId,
      assetRunIds: assetRunIdsOf(deps.db, input.runId)
    }
    const evaluation = evaluateLayerProposal({
      operations: input.operations,
      ...(Object.hasOwn(input, 'previewAssetIds') ? { previewAssetIds: input.previewAssetIds } : {}),
      facts,
      runScope,
      lookupAsset
    })
    return {
      ok: evaluation.issues.every((issue) => issue.severity !== 'block'),
      issues: evaluation.issues
    }
  }
}
