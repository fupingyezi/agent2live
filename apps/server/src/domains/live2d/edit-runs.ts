import type Database from 'better-sqlite3'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  applyLayerOperations,
  hashCanonical,
  isId,
  LayerOperationError,
  layerOperationsSchema,
  live2dLayerDocumentStateSchema,
  live2dLayerStateOutputSchema,
  newId,
  validateLayerOperations,
  type LayerOperation,
  type Live2DDocumentDto,
  type Live2DEditRunDto,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import type { Live2DDocumentService } from './documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from './scope'
import { parseDocumentState } from './projects'
import {
  assetShaLookup,
  facialDependencyFingerprint,
  facialGroupVersion,
  readSavedFacialGroups
} from './layers/facial-dependencies'

const HASH_PATTERN = /^[0-9a-f]{64}$/

const DEFAULT_RESULT_ID = 'default'

interface EditRunRow {
  id: string
  agent_run_id: string
  document_id: string
  base_row_version: number
  base_content_hash: string
  intent: string
  operation_source: 'manual' | 'ai'
  proposal_schema: string
  proposal_hash: string
  context_json: string
  candidate_state_json: string | null
  candidate_operations_json: string | null
  result_id: string
  before_asset_ids_json: string
  after_asset_ids_json: string
  evidence_json: string
  status: Live2DEditRunDto['status']
  created_at: number
  finished_at: number | null
}

export interface RecordLive2DCandidateInput {
  agentRunId: string
  documentId: string
  definitionId: string
  definitionVersion: string
  baseRowVersion: number
  baseContentHash: string
  intent: string
  operationSource: 'manual' | 'ai'
  proposalSchema: string
  proposalHash: string
  context: Record<string, unknown>
  candidateState: Record<string, unknown>
  beforeAssetIds: string[]
  afterAssetIds: string[]
  evidence: Record<string, unknown>
  /** 调用方已有请求上下文时用于审计关联；缺省时生成独立关联 ID。 */
  ids?: RequestIds
}

export interface RecordLive2DResultCandidateInput {
  agentRunId: string
  resultId: string
  documentId: string
  definitionId: string
  definitionVersion: string
  baseRowVersion: number
  baseContentHash: string
  intent: string
  operationSource: 'manual' | 'ai'
  proposalSchema: string
  proposalHash: string
  context: Record<string, unknown>
  candidateOperations: LayerOperation[]
  beforeAssetIds: string[]
  afterAssetIds: string[]
  evidence: Record<string, unknown>
  ids?: RequestIds
}

export interface RecordLive2DFailedResultInput {
  agentRunId: string
  resultId: string
  documentId: string
  definitionId: string
  definitionVersion: string
  baseRowVersion: number
  baseContentHash: string
  intent: string
  operationSource: 'manual' | 'ai'
  proposalSchema: string
  proposalHash: string
  context: Record<string, unknown>
  evidence: Record<string, unknown>
  ids?: RequestIds
}

export interface Live2DEditRunServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
  documents: Live2DDocumentService
  agentRuns: Pick<AgentHarness, 'getRun'>
}

const EDIT_RUN_COLUMNS = `id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
  operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
  candidate_operations_json, result_id, before_asset_ids_json, after_asset_ids_json, evidence_json,
  status, created_at, finished_at`

const JOINED_EDIT_RUN_COLUMNS = `e.id, e.agent_run_id, e.document_id, e.base_row_version,
  e.base_content_hash, e.intent, e.operation_source, e.proposal_schema, e.proposal_hash,
  e.context_json, e.candidate_state_json, e.candidate_operations_json, e.result_id,
  e.before_asset_ids_json, e.after_asset_ids_json, e.evidence_json, e.status, e.created_at,
  e.finished_at`

export interface Live2DEditRunListFilter {
  proposalSchemas?: string[]
  definitionIds?: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 并发重复记录依赖 (agent_run_id, result_id) 唯一约束收敛；其他约束错误照常抛出。 */
function isAgentRunUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  const message = (error as { message?: unknown }).message
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' &&
    typeof message === 'string' &&
    message.includes('live2d_edit_runs.agent_run_id')
  )
}

function parseAssetIds(json: string): string[] {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new AppError('SYS_INTERNAL', { reason: 'edit run asset list is not valid JSON' })
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new AppError('SYS_INTERNAL', { reason: 'edit run asset list is not a string array' })
  }
  return value
}

function parseCandidateOperations(json: string): LayerOperation[] {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new AppError('SYS_INTERNAL', { reason: 'edit run operations are not valid JSON' })
  }
  const parsed = layerOperationsSchema.safeParse(value)
  if (!parsed.success) {
    throw new AppError('SYS_INTERNAL', { reason: 'edit run operations are invalid' })
  }
  return parsed.data
}

interface EditRunDocumentContext {
  contentHash: string
  state: Live2DLayerDocumentState | null
  db: Database.Database
}

interface FacialCandidateContext {
  actionKey: string
  dependencyFingerprint: string
}

function facialCandidateContextOf(row: EditRunRow): FacialCandidateContext | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(row.context_json)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  const facial = parsed['facial']
  if (!isPlainObject(facial)) return null
  const actionKey = facial['actionKey']
  const dependencyFingerprint = facial['dependencyFingerprint']
  if (typeof actionKey !== 'string' || actionKey.length === 0) return null
  if (typeof dependencyFingerprint !== 'string' || !HASH_PATTERN.test(dependencyFingerprint)) {
    return null
  }
  return { actionKey, dependencyFingerprint }
}

/** 表情候选在结构校验之外还要核对基础层内容、分组版本、动作键冲突与素材存在性。 */
function facialCandidateDependency(
  row: EditRunRow,
  state: Live2DLayerDocumentState,
  db: Database.Database
): 'current' | 'stale' {
  const facial = facialCandidateContextOf(row)
  if (facial === null) return 'current'
  const saved = readSavedFacialGroups(db, row.document_id)
  const groupVersion = facialGroupVersion(state, saved)
  const current = facialDependencyFingerprint({
    state,
    assetSha256: assetShaLookup(db),
    groupVersion
  })
  if (current !== facial.dependencyFingerprint) return 'stale'
  if ((state.layerStates ?? []).some((layerState) => layerState.id === facial.actionKey)) {
    return 'stale'
  }
  if (row.candidate_operations_json !== null) {
    let operations: LayerOperation[]
    try {
      operations = parseCandidateOperations(row.candidate_operations_json)
    } catch {
      return 'stale'
    }
    const assetStatement = db.prepare('select 1 as found from assets where id = ?')
    for (const operation of operations) {
      if (operation.type === 'add_layer') {
        for (const assetId of [operation.layer.pixelAssetId, operation.layer.previewAssetId]) {
          if (assetId !== undefined && assetStatement.get(assetId) === undefined) return 'stale'
        }
      } else if (operation.type === 'replace_layer_pixels') {
        for (const assetId of [operation.assetId, operation.previewAssetId]) {
          if (assetId !== undefined && assetStatement.get(assetId) === undefined) return 'stale'
        }
      }
    }
  }
  return 'current'
}

function editRunStatus(row: EditRunRow, current?: EditRunDocumentContext): Live2DEditRunDto['status'] {
  if (row.status !== 'preview_ready') return row.status
  if (row.candidate_operations_json !== null) {
    if (current === undefined || current.state === null) return row.status
    try {
      const operations = parseCandidateOperations(row.candidate_operations_json)
      const validation = validateLayerOperations(current.state, operations, { actor: 'ai' })
      if (!validation.valid) return 'stale'
      return facialCandidateDependency(row, current.state, current.db) === 'stale' ? 'stale' : 'preview_ready'
    } catch {
      return 'stale'
    }
  }
  if (current !== undefined && row.base_content_hash !== current.contentHash) return 'stale'
  return row.status
}

function toEditRunDto(row: EditRunRow, current?: EditRunDocumentContext): Live2DEditRunDto {
  return {
    id: row.id,
    agentRunId: row.agent_run_id,
    resultId: row.result_id,
    documentId: row.document_id,
    intent: row.intent,
    operationSource: row.operation_source,
    status: editRunStatus(row, current),
    proposalSchema: row.proposal_schema,
    proposalHash: row.proposal_hash,
    baseRowVersion: row.base_row_version,
    baseContentHash: row.base_content_hash,
    context: parseDocumentState(row.context_json),
    candidateState: row.candidate_state_json === null ? null : parseDocumentState(row.candidate_state_json),
    candidateOperations:
      row.candidate_operations_json === null ? null : parseCandidateOperations(row.candidate_operations_json),
    beforeAssetIds: parseAssetIds(row.before_asset_ids_json),
    afterAssetIds: parseAssetIds(row.after_asset_ids_json),
    evidence: parseDocumentState(row.evidence_json),
    createdAt: row.created_at,
    finishedAt: row.finished_at
  }
}

/** AI 候选只经本地审批写入文档：接受复用文档服务的编辑链，拒绝只收敛运行状态。 */
export class Live2DEditRunService {
  constructor(private readonly deps: Live2DEditRunServiceDeps) {}

  async recordCandidate(input: RecordLive2DCandidateInput): Promise<Live2DEditRunDto> {
    const ids = input.ids ?? { requestId: newId('request'), traceId: newId('trace') }
    this.requireHash(input.baseContentHash, 'base content hash')
    this.requireHash(input.proposalHash, 'proposal hash')
    if (input.intent.length < 1 || input.intent.length > 4_000) {
      throw new AppError('REQUEST_INVALID', { reason: 'intent must be 1..4000 characters' })
    }
    if (input.proposalSchema.length < 1 || input.proposalSchema.length > 200) {
      throw new AppError('REQUEST_INVALID', { reason: 'proposal schema must be 1..200 characters' })
    }
    if (input.operationSource !== 'manual' && input.operationSource !== 'ai') {
      throw new AppError('REQUEST_INVALID', { reason: 'operation source must be manual or ai' })
    }
    if (!Number.isSafeInteger(input.baseRowVersion) || input.baseRowVersion < 1) {
      throw new AppError('REQUEST_INVALID', { reason: 'base row version must be a positive integer' })
    }
    if (!isPlainObject(input.candidateState)) {
      throw new AppError('REQUEST_INVALID', { reason: 'candidate state must be a plain object' })
    }
    if (!isPlainObject(input.context)) {
      throw new AppError('REQUEST_INVALID', { reason: 'context must be a plain object' })
    }
    if (!isPlainObject(input.evidence)) {
      throw new AppError('REQUEST_INVALID', { reason: 'evidence must be a plain object' })
    }
    const beforeAssetIds = this.requireAssetIdList(input.beforeAssetIds)
    const afterAssetIds = this.requirePreviewAssets(input.afterAssetIds)

    // 运行读取是唯一异步点：候选与文档基底的一致性判断必须在它之后的事务里一次完成。
    const run = await this.deps.agentRuns.getRun(input.agentRunId)
    if (!run) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'agentRun' })
    if (run.status !== 'completed') {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run is not completed' })
    }
    const output = run.output
    if (!output || output.kind !== 'proposal') {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run output is not a proposal' })
    }
    if (run.definitionId !== input.definitionId || run.definitionVersion !== input.definitionVersion) {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run definition does not match' })
    }

    return withEvents(this.deps.db, this.deps.events, (events) => {
      // 一个 Harness run 最多产生一个候选；重复记录返回既有行，审计与事件不再重复写入。
      // 既有行必须属于请求的文档，否则同一个 run 会被跨文档复用。
      const existing = this.findRunByAgentRunId(input.agentRunId)
      if (existing) {
        this.requireExistingDocument(existing, input.documentId)
        return toEditRunDto(existing)
      }

      // 文档读取、基底校验与插入之间不能让出事件循环，否则并发候选会落在同一基底上。
      const document = this.deps.documents.get(input.documentId)
      if (run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE || run.scope.id !== document.id) {
        throw new AppError('REQUEST_INVALID', { reason: 'agent run scope does not match document' })
      }
      if (output.proposalSchema !== input.proposalSchema) {
        throw new AppError('REQUEST_INVALID', { reason: 'proposal schema does not match' })
      }
      const payloadHash = hashCanonical(output.payload)
      if (payloadHash !== output.proposalHash || payloadHash !== input.proposalHash) {
        throw new AppError('REQUEST_INVALID', { reason: 'proposal hash does not match' })
      }
      if (run.baseHashes.live2dDocument !== input.baseContentHash) {
        throw new AppError('REQUEST_INVALID', {
          reason: 'base content hash does not match agent run'
        })
      }
      if (document.rowVersion !== input.baseRowVersion || document.contentHash !== input.baseContentHash) {
        throw new AppError('LIVE2D_EDIT_RUN_STALE', {
          runId: input.agentRunId,
          baseContentHash: input.baseContentHash,
          currentContentHash: document.contentHash
        })
      }

      const runId = newId('live2dEditRun')
      const now = this.deps.clock.now()
      try {
        this.deps.db
          .prepare(
            `insert into live2d_edit_runs
             (id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
              operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
              candidate_operations_json, result_id, before_asset_ids_json, after_asset_ids_json,
              evidence_json, status, created_at, finished_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, ?, 'preview_ready', ?, ?)`
          )
          .run(
            runId,
            input.agentRunId,
            document.id,
            input.baseRowVersion,
            input.baseContentHash,
            input.intent,
            input.operationSource,
            input.proposalSchema,
            input.proposalHash,
            JSON.stringify(input.context),
            JSON.stringify(input.candidateState),
            DEFAULT_RESULT_ID,
            JSON.stringify(beforeAssetIds),
            JSON.stringify(afterAssetIds),
            JSON.stringify(input.evidence),
            now,
            now
          )
      } catch (error) {
        if (!isAgentRunUniqueViolation(error)) throw error
        const concurrent = this.findRunByAgentRunId(input.agentRunId)
        if (!concurrent) throw error
        this.requireExistingDocument(concurrent, input.documentId)
        return toEditRunDto(concurrent)
      }
      const live2dProjectId = this.requireLive2DProjectId(document.live2dProjectVersionId)
      this.recordAudit({
        action: 'live2d_edit_run.recorded',
        document,
        runId,
        agentRunId: input.agentRunId,
        status: 'preview_ready',
        baseRowVersion: input.baseRowVersion,
        baseContentHash: input.baseContentHash,
        proposalSchema: input.proposalSchema,
        proposalHash: input.proposalHash,
        operationSource: input.operationSource,
        beforeCount: beforeAssetIds.length,
        afterCount: afterAssetIds.length,
        beforeHash: null,
        afterHash: null,
        ids
      })
      events.append({
        type: 'live2d.edit_run.recorded',
        scopeKind: 'project',
        scopeId: live2dProjectId,
        payload: {
          runId,
          agentRunId: input.agentRunId,
          documentId: document.id,
          versionId: document.live2dProjectVersionId,
          live2dProjectId,
          status: 'preview_ready',
          baseRowVersion: input.baseRowVersion,
          baseContentHash: input.baseContentHash,
          proposalSchema: input.proposalSchema,
          proposalHash: input.proposalHash,
          operationSource: input.operationSource,
          beforeAssetCount: beforeAssetIds.length,
          afterAssetCount: afterAssetIds.length
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return toEditRunDto(this.requireRunRow(runId))
    })
  }

  async recordResultCandidate(input: RecordLive2DResultCandidateInput): Promise<Live2DEditRunDto> {
    const ids = input.ids ?? { requestId: newId('request'), traceId: newId('trace') }
    this.requireHash(input.baseContentHash, 'base content hash')
    this.requireHash(input.proposalHash, 'proposal hash')
    if (input.intent.length < 1 || input.intent.length > 4_000) {
      throw new AppError('REQUEST_INVALID', { reason: 'intent must be 1..4000 characters' })
    }
    if (input.proposalSchema.length < 1 || input.proposalSchema.length > 200) {
      throw new AppError('REQUEST_INVALID', { reason: 'proposal schema must be 1..200 characters' })
    }
    if (input.resultId.length < 1 || input.resultId.length > 64) {
      throw new AppError('REQUEST_INVALID', { reason: 'result id must be 1..64 characters' })
    }
    if (input.operationSource !== 'manual' && input.operationSource !== 'ai') {
      throw new AppError('REQUEST_INVALID', { reason: 'operation source must be manual or ai' })
    }
    if (!Number.isSafeInteger(input.baseRowVersion) || input.baseRowVersion < 1) {
      throw new AppError('REQUEST_INVALID', { reason: 'base row version must be a positive integer' })
    }
    const parsedOperations = layerOperationsSchema.safeParse(input.candidateOperations)
    if (!parsedOperations.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'candidate operations are invalid' })
    }
    if (!isPlainObject(input.context) || !isPlainObject(input.evidence)) {
      throw new AppError('REQUEST_INVALID', { reason: 'context and evidence must be plain objects' })
    }
    const beforeAssetIds = this.requireAssetIdList(input.beforeAssetIds)
    const afterAssetIds = this.requirePreviewAssets(input.afterAssetIds)

    const run = await this.requireCompletedRun(input.agentRunId, input.definitionId, input.definitionVersion)
    const output = this.requireProposalOutput(run)
    if (output.proposalSchema !== input.proposalSchema) {
      throw new AppError('REQUEST_INVALID', { reason: 'proposal schema does not match' })
    }
    if (run.baseHashes.live2dDocument !== input.baseContentHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'base content hash does not match agent run' })
    }
    const result = this.requireStateResult(output.payload, input.resultId, input.proposalHash)
    if (result.status !== 'ready') {
      throw new AppError('REQUEST_INVALID', { reason: 'result is not ready' })
    }
    const document = this.deps.documents.get(input.documentId)
    if (run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE || run.scope.id !== document.id) {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run scope does not match document' })
    }

    return withEvents(this.deps.db, this.deps.events, (events) => {
      const existing = this.findRunByAgentRunIdAndResultId(input.agentRunId, input.resultId)
      if (existing) {
        this.requireExistingDocument(existing, input.documentId)
        return toEditRunDto(existing)
      }
      const runId = newId('live2dEditRun')
      const now = this.deps.clock.now()
      try {
        this.deps.db
          .prepare(
            `insert into live2d_edit_runs
             (id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
              operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
              candidate_operations_json, result_id, before_asset_ids_json, after_asset_ids_json,
              evidence_json, status, created_at, finished_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, ?, ?, 'preview_ready', ?, ?)`
          )
          .run(
            runId,
            input.agentRunId,
            document.id,
            input.baseRowVersion,
            input.baseContentHash,
            input.intent,
            input.operationSource,
            input.proposalSchema,
            input.proposalHash,
            JSON.stringify(input.context),
            JSON.stringify(parsedOperations.data),
            input.resultId,
            JSON.stringify(beforeAssetIds),
            JSON.stringify(afterAssetIds),
            JSON.stringify(input.evidence),
            now,
            now
          )
      } catch (error) {
        if (!isAgentRunUniqueViolation(error)) throw error
        const concurrent = this.findRunByAgentRunIdAndResultId(input.agentRunId, input.resultId)
        if (!concurrent) throw error
        this.requireExistingDocument(concurrent, input.documentId)
        return toEditRunDto(concurrent)
      }
      const live2dProjectId = this.requireLive2DProjectId(document.live2dProjectVersionId)
      this.recordAudit({
        action: 'live2d_edit_run.recorded',
        document,
        runId,
        agentRunId: input.agentRunId,
        status: 'preview_ready',
        baseRowVersion: input.baseRowVersion,
        baseContentHash: input.baseContentHash,
        proposalSchema: input.proposalSchema,
        proposalHash: input.proposalHash,
        operationSource: input.operationSource,
        beforeCount: beforeAssetIds.length,
        afterCount: afterAssetIds.length,
        beforeHash: null,
        afterHash: null,
        ids
      })
      events.append({
        type: 'live2d.edit_run.recorded',
        scopeKind: 'project',
        scopeId: live2dProjectId,
        payload: {
          runId,
          agentRunId: input.agentRunId,
          resultId: input.resultId,
          documentId: document.id,
          versionId: document.live2dProjectVersionId,
          live2dProjectId,
          status: 'preview_ready',
          baseRowVersion: input.baseRowVersion,
          baseContentHash: input.baseContentHash,
          proposalSchema: input.proposalSchema,
          proposalHash: input.proposalHash,
          operationSource: input.operationSource,
          beforeAssetCount: beforeAssetIds.length,
          afterAssetCount: afterAssetIds.length
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return toEditRunDto(this.requireRunRow(runId))
    })
  }

  async recordFailedResult(input: RecordLive2DFailedResultInput): Promise<Live2DEditRunDto> {
    const ids = input.ids ?? { requestId: newId('request'), traceId: newId('trace') }
    this.requireHash(input.baseContentHash, 'base content hash')
    this.requireHash(input.proposalHash, 'proposal hash')
    if (input.intent.length < 1 || input.intent.length > 4_000) {
      throw new AppError('REQUEST_INVALID', { reason: 'intent must be 1..4000 characters' })
    }
    if (input.proposalSchema.length < 1 || input.proposalSchema.length > 200) {
      throw new AppError('REQUEST_INVALID', { reason: 'proposal schema must be 1..200 characters' })
    }
    if (input.resultId.length < 1 || input.resultId.length > 64) {
      throw new AppError('REQUEST_INVALID', { reason: 'result id must be 1..64 characters' })
    }
    if (!isPlainObject(input.context) || !isPlainObject(input.evidence)) {
      throw new AppError('REQUEST_INVALID', { reason: 'context and evidence must be plain objects' })
    }
    const run = await this.requireCompletedRun(input.agentRunId, input.definitionId, input.definitionVersion)
    const output = this.requireProposalOutput(run)
    if (output.proposalSchema !== input.proposalSchema) {
      throw new AppError('REQUEST_INVALID', { reason: 'proposal schema does not match' })
    }
    if (run.baseHashes.live2dDocument !== input.baseContentHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'base content hash does not match agent run' })
    }
    // 宿主校验失败的 ready 结果也按 failed 行记录，便于界面灰显并保留失败原因。
    this.requireStateResult(output.payload, input.resultId, input.proposalHash)
    const document = this.deps.documents.get(input.documentId)
    if (run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE || run.scope.id !== document.id) {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run scope does not match document' })
    }

    return withEvents(this.deps.db, this.deps.events, (events) => {
      const existing = this.findRunByAgentRunIdAndResultId(input.agentRunId, input.resultId)
      if (existing) {
        this.requireExistingDocument(existing, input.documentId)
        return toEditRunDto(existing)
      }
      const runId = newId('live2dEditRun')
      const now = this.deps.clock.now()
      try {
        this.deps.db
          .prepare(
            `insert into live2d_edit_runs
             (id, agent_run_id, document_id, base_row_version, base_content_hash, intent,
              operation_source, proposal_schema, proposal_hash, context_json, candidate_state_json,
              candidate_operations_json, result_id, before_asset_ids_json, after_asset_ids_json,
              evidence_json, status, created_at, finished_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, ?, '[]', '[]', ?, 'failed', ?, ?)`
          )
          .run(
            runId,
            input.agentRunId,
            document.id,
            input.baseRowVersion,
            input.baseContentHash,
            input.intent,
            input.operationSource,
            input.proposalSchema,
            input.proposalHash,
            JSON.stringify(input.context),
            input.resultId,
            JSON.stringify(input.evidence),
            now,
            now
          )
      } catch (error) {
        if (!isAgentRunUniqueViolation(error)) throw error
        const concurrent = this.findRunByAgentRunIdAndResultId(input.agentRunId, input.resultId)
        if (!concurrent) throw error
        this.requireExistingDocument(concurrent, input.documentId)
        return toEditRunDto(concurrent)
      }
      this.recordAudit({
        action: 'live2d_edit_run.recorded',
        document,
        runId,
        agentRunId: input.agentRunId,
        status: 'failed',
        baseRowVersion: input.baseRowVersion,
        baseContentHash: input.baseContentHash,
        proposalSchema: input.proposalSchema,
        proposalHash: input.proposalHash,
        operationSource: input.operationSource,
        beforeCount: 0,
        afterCount: 0,
        beforeHash: null,
        afterHash: null,
        ids
      })
      events.append({
        type: 'live2d.edit_run.recorded',
        scopeKind: 'project',
        scopeId: this.requireLive2DProjectId(document.live2dProjectVersionId),
        payload: {
          runId,
          agentRunId: input.agentRunId,
          resultId: input.resultId,
          documentId: document.id,
          versionId: document.live2dProjectVersionId,
          status: 'failed',
          baseRowVersion: input.baseRowVersion,
          baseContentHash: input.baseContentHash,
          proposalSchema: input.proposalSchema,
          proposalHash: input.proposalHash,
          operationSource: input.operationSource
        },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return toEditRunDto(this.requireRunRow(runId))
    })
  }

  /** 运行与候选一一对应；重复请求据此返回已记录的候选标识。 */
  findByAgentRunId(agentRunId: string): Live2DEditRunDto | null {
    if (!isId('agentRun', agentRunId)) return null
    const row = this.findRunByAgentRunId(agentRunId)
    return row === undefined ? null : toEditRunDto(row)
  }

  findByAgentRunIdAndResultId(agentRunId: string, resultId: string): Live2DEditRunDto | null {
    if (!isId('agentRun', agentRunId)) return null
    const row = this.findRunByAgentRunIdAndResultId(agentRunId, resultId)
    return row === undefined ? null : toEditRunDto(row)
  }

  /**
   * 文档维度的候选列表按创建时间倒序；同一游标内再按 id 倒序保持稳定分页顺序。
   * 定义 id 只存在于共享运行行，筛选时按 agent_run_id 联结而不是复制到候选表。
   */
  listForDocument(documentId: string, filter: Live2DEditRunListFilter = {}): Live2DEditRunDto[] {
    const document = this.deps.documents.get(documentId)
    const conditions = ['e.document_id = ?']
    const params: string[] = [documentId]
    if ((filter.proposalSchemas?.length ?? 0) > 0) {
      conditions.push(`e.proposal_schema in (${filter.proposalSchemas!.map(() => '?').join(', ')})`)
      params.push(...filter.proposalSchemas!)
    }
    if ((filter.definitionIds?.length ?? 0) > 0) {
      conditions.push(`r.definition_id in (${filter.definitionIds!.map(() => '?').join(', ')})`)
      params.push(...filter.definitionIds!)
    }
    const rows = this.deps.db
      .prepare(
        `select ${JOINED_EDIT_RUN_COLUMNS}
         from live2d_edit_runs e
         join agent_runs r on r.id = e.agent_run_id
         where ${conditions.join(' and ')}
         order by e.created_at desc, e.id desc`
      )
      .all(...params) as EditRunRow[]
    const parsedState = live2dLayerDocumentStateSchema.safeParse(document.state)
    const context: EditRunDocumentContext = {
      contentHash: document.contentHash,
      state: parsedState.success ? parsedState.data : null,
      db: this.deps.db
    }
    return rows.map((row) => toEditRunDto(row, context))
  }

  accept(
    documentId: string,
    runId: string,
    expectedDocumentRowVersion: number,
    ids: RequestIds
  ): Live2DDocumentDto {
    const document = this.deps.documents.get(documentId)
    const run = this.requireRunRow(runId)
    this.requireRunDocument(document, run)
    this.requirePreviewReady(run)
    if (document.rowVersion !== expectedDocumentRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: expectedDocumentRowVersion,
        actual: document.rowVersion
      })
    }
    let candidateState: Record<string, unknown>
    if (run.candidate_operations_json !== null) {
      if (document.kind !== 'layers') {
        throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', {
          runId: run.id,
          reason: 'layer operations candidate requires a layers document'
        })
      }
      const parsedDocument = live2dLayerDocumentStateSchema.safeParse(document.state)
      if (!parsedDocument.success) {
        throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', {
          runId: run.id,
          reason: 'layers document state is invalid'
        })
      }
      if (facialCandidateDependency(run, parsedDocument.data, this.deps.db) === 'stale') {
        throw new AppError('LIVE2D_EDIT_RUN_STALE', {
          runId: run.id,
          baseContentHash: run.base_content_hash,
          currentContentHash: document.contentHash
        })
      }
      const operations = parseCandidateOperations(run.candidate_operations_json).map((operation) => {
        if (operation.type === 'add_layer_state') {
          return {
            ...operation,
            state: {
              ...operation.state,
              source: operation.state.source ?? 'manual',
              editRunId: run.id
            }
          }
        }
        if (operation.type === 'add_layer' && operation.layer.source !== undefined) {
          return {
            ...operation,
            layer: {
              ...operation.layer,
              source: { ...operation.layer.source, editRunId: run.id }
            }
          }
        }
        return operation
      })
      try {
        const applied = applyLayerOperations(parsedDocument.data, operations, { actor: 'ai' })
        const parsed = live2dLayerDocumentStateSchema.safeParse(applied)
        if (!parsed.success) {
          throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', {
            runId: run.id,
            reason: 'layers candidate state is invalid'
          })
        }
        candidateState = parsed.data as unknown as Record<string, unknown>
      } catch (error) {
        if (error instanceof AppError) throw error
        if (error instanceof LayerOperationError) {
          throw new AppError('LIVE2D_EDIT_RUN_STALE', {
            runId: run.id,
            baseContentHash: run.base_content_hash,
            currentContentHash: document.contentHash
          })
        }
        throw error
      }
    } else {
      if (run.candidate_state_json === null) {
        throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', { runId: run.id, status: run.status })
      }
      if (run.base_row_version !== document.rowVersion || run.base_content_hash !== document.contentHash) {
        throw new AppError('LIVE2D_EDIT_RUN_STALE', {
          runId: run.id,
          baseContentHash: run.base_content_hash,
          currentContentHash: document.contentHash
        })
      }
      candidateState = parseDocumentState(run.candidate_state_json)
      // 采用是候选进入文档的最后一道门：图层文档结构必须可解析；内部质量提示不阻止用户接受。
      if (document.kind === 'layers') {
        const parsed = live2dLayerDocumentStateSchema.safeParse(candidateState)
        if (!parsed.success) {
          throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', {
            runId: run.id,
            reason: 'layers candidate state is invalid'
          })
        }
      }
    }

    const acceptedDocument = withEvents(this.deps.db, this.deps.events, (events) => {
      const updated = this.deps.documents.applyEdit(
        document.id,
        { state: candidateState, source: run.operation_source, editRunId: run.id },
        expectedDocumentRowVersion,
        ids,
        { alwaysRecord: true, events }
      )
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update live2d_edit_runs
           set status = 'accepted', finished_at = ?
           where id = ? and status = 'preview_ready'`
        )
        .run(now, run.id)
      if (changed.changes !== 1) {
        const current = this.requireRunRow(run.id)
        throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', { runId: run.id, status: current.status })
      }
      this.recordResolution({
        action: 'live2d_edit_run.accepted',
        eventType: 'live2d.edit_run.accepted',
        document,
        run,
        status: 'accepted',
        beforeHash: run.base_content_hash,
        afterHash: updated.contentHash,
        rowVersion: updated.rowVersion,
        ids,
        events
      })
      return updated
    })
    return acceptedDocument
  }

  reject(documentId: string, runId: string, ids: RequestIds): Live2DEditRunDto {
    const document = this.deps.documents.get(documentId)
    const run = this.requireRunRow(runId)
    this.requireRunDocument(document, run)
    this.requirePreviewReady(run)
    const now = this.deps.clock.now()
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const changed = this.deps.db
        .prepare(
          `update live2d_edit_runs
           set status = 'rejected', finished_at = ?
           where id = ? and status = 'preview_ready'`
        )
        .run(now, run.id)
      if (changed.changes !== 1) {
        const current = this.requireRunRow(run.id)
        throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', { runId: run.id, status: current.status })
      }
      this.recordResolution({
        action: 'live2d_edit_run.rejected',
        eventType: 'live2d.edit_run.rejected',
        document,
        run,
        status: 'rejected',
        beforeHash: run.base_content_hash,
        afterHash: null,
        rowVersion: document.rowVersion,
        ids,
        events
      })
      return toEditRunDto(this.requireRunRow(run.id))
    })
  }

  private findRunByAgentRunId(agentRunId: string): EditRunRow | undefined {
    return this.deps.db
      .prepare(`select ${EDIT_RUN_COLUMNS} from live2d_edit_runs where agent_run_id = ? and result_id = ?`)
      .get(agentRunId, DEFAULT_RESULT_ID) as EditRunRow | undefined
  }

  private findRunByAgentRunIdAndResultId(agentRunId: string, resultId: string): EditRunRow | undefined {
    return this.deps.db
      .prepare(`select ${EDIT_RUN_COLUMNS} from live2d_edit_runs where agent_run_id = ? and result_id = ?`)
      .get(agentRunId, resultId) as EditRunRow | undefined
  }

  private async requireCompletedRun(
    agentRunId: string,
    definitionId: string,
    definitionVersion: string
  ): Promise<Awaited<ReturnType<AgentHarness['getRun']>> & object> {
    const run = await this.deps.agentRuns.getRun(agentRunId)
    if (!run) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'agentRun' })
    if (run.status !== 'completed') {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run is not completed' })
    }
    const output = run.output
    if (!output || output.kind !== 'proposal') {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run output is not a proposal' })
    }
    if (run.definitionId !== definitionId || run.definitionVersion !== definitionVersion) {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run definition does not match' })
    }
    return run
  }

  private requireProposalOutput(run: Pick<AgentRunRecord, 'output'>): {
    proposalSchema: string
    proposalHash: string
    payload: unknown
  } {
    const output = run.output
    if (!output || output.kind !== 'proposal') {
      throw new AppError('REQUEST_INVALID', { reason: 'agent run output is not a proposal' })
    }
    return {
      proposalSchema: output.proposalSchema,
      proposalHash: output.proposalHash,
      payload: output.payload
    }
  }

  private requireStateResult(payload: unknown, resultId: string, proposalHash: string) {
    const parsed = live2dLayerStateOutputSchema.safeParse(payload)
    if (!parsed.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'layer state output is invalid' })
    }
    const result = parsed.data.results.find((candidate) => candidate.id === resultId)
    if (!result) {
      throw new AppError('REQUEST_INVALID', { reason: 'layer state result is missing' })
    }
    if (hashCanonical(result) !== proposalHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'proposal hash does not match result' })
    }
    return result
  }

  private requireRunRow(runId: string): EditRunRow {
    if (!isId('live2dEditRun', runId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dEditRun' })
    }
    const row = this.deps.db
      .prepare(`select ${EDIT_RUN_COLUMNS} from live2d_edit_runs where id = ?`)
      .get(runId) as EditRunRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dEditRun' })
    return row
  }

  private requirePreviewReady(run: EditRunRow): void {
    if (run.status !== 'preview_ready') {
      throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', { runId: run.id, status: run.status })
    }
  }

  private requireRunDocument(document: Live2DDocumentDto, run: EditRunRow): void {
    if (run.document_id === document.id) return
    const runDocument = this.deps.documents.get(run.document_id)
    if (runDocument.live2dProjectVersionId !== document.live2dProjectVersionId) {
      throw new AppError('LIVE2D_VERSION_MISMATCH', {
        expectedProjectVersionId: document.live2dProjectVersionId,
        actualProjectVersionId: runDocument.live2dProjectVersionId
      })
    }
    throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dEditRun' })
  }

  private requireExistingDocument(existing: EditRunRow, documentId: string): void {
    if (existing.document_id === documentId) return
    const requested = this.deps.documents.get(documentId)
    const existingDocument = this.deps.documents.get(existing.document_id)
    if (requested.live2dProjectVersionId !== existingDocument.live2dProjectVersionId) {
      throw new AppError('LIVE2D_VERSION_MISMATCH', {
        expectedProjectVersionId: requested.live2dProjectVersionId,
        actualProjectVersionId: existingDocument.live2dProjectVersionId
      })
    }
    throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dEditRun' })
  }

  /**
   * 候选之前的资产只是审计留痕：历史文档可能引用已被清理的资产，校验其存在性
   * 会让新候选永远无法记录，因此这里只要求是字符串数组。
   */
  private requireAssetIdList(assetIds: string[]): string[] {
    if (!Array.isArray(assetIds) || assetIds.some((assetId) => typeof assetId !== 'string')) {
      throw new AppError('REQUEST_INVALID', { reason: 'asset ids must be a string array' })
    }
    return [...assetIds]
  }

  /** 候选自己的预览资产要真正可读：它们随后进入文档，必须存在于资产库且是图片。 */
  private requirePreviewAssets(assetIds: string[]): string[] {
    if (!Array.isArray(assetIds)) {
      throw new AppError('REQUEST_INVALID', { reason: 'preview asset ids must be arrays' })
    }
    for (const assetId of assetIds) {
      if (!isId('asset', assetId)) {
        throw new AppError('RESOURCE_NOT_FOUND', { resource: 'asset' })
      }
      const row = this.deps.db.prepare('select media_type from assets where id = ?').get(assetId) as
        | { media_type: string }
        | undefined
      if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'asset' })
      if (!row.media_type.startsWith('image/')) {
        throw new AppError('REQUEST_INVALID', { reason: 'preview asset must be an image' })
      }
    }
    return [...assetIds]
  }

  private requireHash(value: string, label: string): void {
    if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
      throw new AppError('REQUEST_INVALID', {
        reason: `${label} must be 64 lowercase hex characters`
      })
    }
  }

  private requireLive2DProjectId(versionId: string): string {
    const row = this.deps.db
      .prepare('select live2d_project_id from live2d_project_versions where id = ?')
      .get(versionId) as { live2d_project_id: string } | undefined
    if (!row) throw new AppError('SYS_INTERNAL', {})
    return row.live2d_project_id
  }

  private recordAudit(input: {
    action: string
    document: Live2DDocumentDto
    runId: string
    agentRunId: string
    status: Live2DEditRunDto['status']
    baseRowVersion: number
    baseContentHash: string
    proposalSchema: string
    proposalHash: string
    operationSource: 'manual' | 'ai'
    beforeCount: number
    afterCount: number
    beforeHash: string | null
    afterHash: string | null
    ids: RequestIds
  }): void {
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: input.action,
      targetType: 'live2d_edit_run',
      targetId: input.runId,
      outcome: 'success',
      requestId: input.ids.requestId,
      traceId: input.ids.traceId,
      beforeHash: input.beforeHash,
      afterHash: input.afterHash,
      metadata: {
        agentRunId: input.agentRunId,
        documentId: input.document.id,
        live2dProjectVersionId: input.document.live2dProjectVersionId,
        baseRowVersion: input.baseRowVersion,
        baseContentHash: input.baseContentHash,
        proposalSchema: input.proposalSchema,
        proposalHash: input.proposalHash,
        operationSource: input.operationSource,
        beforeAssetCount: input.beforeCount,
        afterAssetCount: input.afterCount,
        status: input.status
      }
    })
  }

  private recordResolution(input: {
    action: string
    eventType: string
    document: Live2DDocumentDto
    run: EditRunRow
    status: Live2DEditRunDto['status']
    beforeHash: string | null
    afterHash: string | null
    rowVersion: number
    ids: RequestIds
    events: EventBuffer
  }): void {
    const live2dProjectId = this.requireLive2DProjectId(input.document.live2dProjectVersionId)
    this.recordAudit({
      action: input.action,
      document: input.document,
      runId: input.run.id,
      agentRunId: input.run.agent_run_id,
      status: input.status,
      baseRowVersion: input.run.base_row_version,
      baseContentHash: input.run.base_content_hash,
      proposalSchema: input.run.proposal_schema,
      proposalHash: input.run.proposal_hash,
      operationSource: input.run.operation_source,
      beforeCount: parseAssetIds(input.run.before_asset_ids_json).length,
      afterCount: parseAssetIds(input.run.after_asset_ids_json).length,
      beforeHash: input.beforeHash,
      afterHash: input.afterHash,
      ids: input.ids
    })
    input.events.append({
      type: input.eventType,
      scopeKind: 'project',
      scopeId: live2dProjectId,
      payload: {
        runId: input.run.id,
        agentRunId: input.run.agent_run_id,
        documentId: input.document.id,
        versionId: input.document.live2dProjectVersionId,
        live2dProjectId,
        status: input.status,
        baseRowVersion: input.run.base_row_version,
        baseContentHash: input.run.base_content_hash,
        proposalSchema: input.run.proposal_schema,
        proposalHash: input.run.proposal_hash,
        contentHash: input.afterHash,
        rowVersion: input.rowVersion
      },
      requestId: input.ids.requestId,
      traceId: input.ids.traceId
    })
  }
}
