import type Database from 'better-sqlite3'
import {
  layerOperationsSchema,
  live2dLayerCutPathSchema,
  live2dLayerDocumentStateSchema,
  type LayerOperation,
  type Live2DLayerCutPath,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AgentRuntimeError } from '@agent2live/agent-runtime'
import type { AgentDomainRegistration } from '../../../platform/agent/contracts'
import { AppError } from '../../../platform/errors'
import {
  applyLayerOperationBatch,
  createLayerOperationAssetLookup,
  operationsInTargetScope,
  validateLayerEvidenceAssets,
  type LayerOperationAssetLookup,
  type LayerOperationRunScope
} from './operation-validator'

export function createLayerPipelineHost(
  layerValidate: LayerProposalValidator
): NonNullable<AgentDomainRegistration['pipelineHost']> {
  return ({ runId, snapshot }) => ({
    layerValidate: (payload: { operations: unknown; previewAssetIds: unknown }) =>
      layerValidate({ runId, snapshot, ...payload })
  })
}

export interface LayerProposalValidationPayload {
  operations: unknown
  previewAssetIds: unknown
}

export type LayerProposalValidatorResult = { ok: true } | { ok: false; reason: string }

export type LayerProposalValidator = (
  input: LayerProposalValidationPayload & { runId: string; snapshot: unknown }
) => Promise<LayerProposalValidatorResult>

export interface LayerProposalValidatorDeps {
  db: Database.Database
}

interface SnapshotFacts {
  documentId: string
  targetLayerIds: string[]
  cutPath: Live2DLayerCutPath | null
  state: Live2DLayerDocumentState
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function snapshotFactsOf(snapshot: unknown): SnapshotFacts | string {
  const root = recordOf(snapshot)
  if (!root) return 'snapshot is invalid'
  const documentId = typeof root.documentId === 'string' && root.documentId.length > 0 ? root.documentId : ''
  if (documentId.length === 0) return 'snapshot documentId is missing'
  if (!Array.isArray(root.targetLayerIds)) return 'snapshot targetLayerIds is invalid'
  const targetLayerIds = root.targetLayerIds.filter(
    (item): item is string => typeof item === 'string' && item.length > 0
  )
  if (targetLayerIds.length !== root.targetLayerIds.length || targetLayerIds.length === 0) {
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
  if (!Array.isArray(value)) return null
  const ids = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return ids.length === value.length ? ids : null
}

function reasonOf(error: unknown): string {
  if (error instanceof AppError) {
    const reason = error.details['reason']
    return typeof reason === 'string' && reason.length > 0 ? reason.slice(0, 200) : error.code
  }
  if (error instanceof AgentRuntimeError) return error.code
  return 'layer proposal validation failed'
}

/** 子树内产生资产的 run id：脚本子 run 及其后代生成的像素与预览都属于本 run 范围。 */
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

function validateParsedOperations(input: {
  operations: unknown
  previewAssetIds: unknown
  facts: SnapshotFacts
  runScope: LayerOperationRunScope
  lookupAsset: LayerOperationAssetLookup
}): LayerProposalValidatorResult {
  const parsed = layerOperationsSchema.safeParse(input.operations)
  if (!parsed.success) return { ok: false, reason: 'layer operations are invalid' }
  const operations: LayerOperation[] = parsed.data
  if (operations.length === 0) return { ok: false, reason: 'layer operations are empty' }
  const evidenceIds = evidenceIdsOf(input.previewAssetIds)
  if (evidenceIds === null) return { ok: false, reason: 'evidence previewAssetIds are invalid' }
  if (!operationsInTargetScope(operations, input.facts.targetLayerIds)) {
    return { ok: false, reason: 'operation target is out of run scope' }
  }
  try {
    validateLayerEvidenceAssets(evidenceIds, input.lookupAsset, {
      documentId: input.facts.documentId,
      run: input.runScope
    })
    applyLayerOperationBatch({
      storedState: input.facts.state,
      operations,
      actor: 'ai',
      run: input.runScope,
      lookupAsset: input.lookupAsset,
      cutPath: input.facts.cutPath
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}

/**
 * 宿主确定性校验：快照图层状态 + 运行子树资产归属 + 操作/证据约束，
 * 在 verify 子 run 之前拦截非法操作，adapter 收尾仍保留同一套防御性校验。
 */
export function createLayerProposalValidator(deps: LayerProposalValidatorDeps): LayerProposalValidator {
  const lookupAsset = createLayerOperationAssetLookup(deps.db)
  return async (input) => {
    const facts = snapshotFactsOf(input.snapshot)
    if (typeof facts === 'string') return { ok: false, reason: facts }
    const runScope: LayerOperationRunScope = {
      id: input.runId,
      assetRunIds: assetRunIdsOf(deps.db, input.runId)
    }
    return validateParsedOperations({
      operations: input.operations,
      previewAssetIds: input.previewAssetIds,
      facts,
      runScope,
      lookupAsset
    })
  }
}
