import type Database from 'better-sqlite3'
import type { AgentHarness } from '@agent2live/agent-runtime'
import {
  hashCanonical,
  isId,
  live2dLayerDocumentStateSchema,
  newId,
  type Live2DDocumentDto,
  type Live2DEditRunDto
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

const HASH_PATTERN = /^[0-9a-f]{64}$/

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
  before_asset_ids_json, after_asset_ids_json, evidence_json, status, created_at, finished_at`

const JOINED_EDIT_RUN_COLUMNS = `e.id, e.agent_run_id, e.document_id, e.base_row_version,
  e.base_content_hash, e.intent, e.operation_source, e.proposal_schema, e.proposal_hash,
  e.context_json, e.candidate_state_json, e.before_asset_ids_json, e.after_asset_ids_json,
  e.evidence_json, e.status, e.created_at, e.finished_at`

export interface Live2DEditRunListFilter {
  proposalSchemas?: string[]
  definitionIds?: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 并发重复记录依赖 agent_run_id 唯一约束收敛；其他约束错误照常抛出。 */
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

function toEditRunDto(row: EditRunRow, currentContentHash?: string): Live2DEditRunDto {
  const status =
    row.status === 'preview_ready' &&
    currentContentHash !== undefined &&
    row.base_content_hash !== currentContentHash
      ? 'stale'
      : row.status
  return {
    id: row.id,
    agentRunId: row.agent_run_id,
    documentId: row.document_id,
    intent: row.intent,
    operationSource: row.operation_source,
    status,
    proposalSchema: row.proposal_schema,
    proposalHash: row.proposal_hash,
    baseRowVersion: row.base_row_version,
    baseContentHash: row.base_content_hash,
    context: parseDocumentState(row.context_json),
    candidateState: row.candidate_state_json === null ? null : parseDocumentState(row.candidate_state_json),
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
              before_asset_ids_json, after_asset_ids_json, evidence_json, status, created_at, finished_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preview_ready', ?, ?)`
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

  /** 运行与候选一一对应；重复请求据此返回已记录的候选标识。 */
  findByAgentRunId(agentRunId: string): Live2DEditRunDto | null {
    if (!isId('agentRun', agentRunId)) return null
    const row = this.findRunByAgentRunId(agentRunId)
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
    return rows.map((row) => toEditRunDto(row, document.contentHash))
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
    if (run.candidate_state_json === null) {
      throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', { runId: run.id, status: run.status })
    }
    if (document.rowVersion !== expectedDocumentRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: expectedDocumentRowVersion,
        actual: document.rowVersion
      })
    }
    if (run.base_row_version !== document.rowVersion || run.base_content_hash !== document.contentHash) {
      throw new AppError('LIVE2D_EDIT_RUN_STALE', {
        runId: run.id,
        baseContentHash: run.base_content_hash,
        currentContentHash: document.contentHash
      })
    }
    const candidateState = parseDocumentState(run.candidate_state_json)
    // 采用是候选进入文档的最后一道门：图层文档必须仍满足 schema 与验证结论才允许写入。
    if (document.kind === 'layers') {
      const parsed = live2dLayerDocumentStateSchema.safeParse(candidateState)
      if (!parsed.success || !parsed.data.validation.passed) {
        throw new AppError('LIVE2D_EDIT_RUN_NOT_READY', {
          runId: run.id,
          reason: 'layers candidate failed revalidation'
        })
      }
    }

    return withEvents(this.deps.db, this.deps.events, (events) => {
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
      .prepare(`select ${EDIT_RUN_COLUMNS} from live2d_edit_runs where agent_run_id = ?`)
      .get(agentRunId) as EditRunRow | undefined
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
