import type Database from 'better-sqlite3'
import {
  LIVE2D_EDIT_HISTORY_LIMIT,
  isId,
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  markRigRebindRequired,
  newId,
  normalizeLive2DRigDocumentState,
  validateRigDocument,
  type LayerOperation,
  type Live2DDocumentDto,
  type Live2DEditOperationDto,
  type Live2DRigDocumentState
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../platform/services/events-buffer'
import type { RequestIds } from '../../platform/services/request-ids'
import { applyLayerOperationBatch, createLayerOperationAssetLookup } from './layers/operation-validator'
import { parseDocumentState, toDocumentDto, type DocumentRow } from './projects'
import { hashLive2DDocumentState } from './state'

export interface Live2DDocumentServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
}

interface EditOperationRow {
  id: string
  document_id: string
  sequence: number
  before_state_json: string
  after_state_json: string
  before_hash: string
  after_hash: string
  source: 'manual' | 'ai'
  status: 'applied' | 'undone' | 'discarded'
  result_row_version: number
  created_at: number
  undone_at: number | null
}

type HistoryDirection = 'undo' | 'redo'

export interface Live2DEditSource {
  state: Record<string, unknown>
  source: 'manual' | 'ai'
  editRunId: string | null
}

export interface ApplyEditOptions {
  /** 接受候选时即使 hash 相等也写入操作，保证每次接受都有一条可撤销记录。 */
  alwaysRecord?: boolean
  /** 调用方已开启事务时复用它的事件缓冲，避免嵌套提交提前发出通知。 */
  events?: EventBuffer
}

const OPERATION_COLUMNS = `id, document_id, sequence, before_state_json, after_state_json,
  before_hash, after_hash, source, status, result_row_version, created_at, undone_at`

function requirePlainState(state: unknown): asserts state is Record<string, unknown> {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new AppError('REQUEST_INVALID', { reason: 'document state must be a plain object' })
  }
}

function toOperationDto(row: EditOperationRow): Live2DEditOperationDto {
  return {
    id: row.id,
    documentId: row.document_id,
    sequence: row.sequence,
    source: row.source,
    status: row.status,
    resultRowVersion: row.result_row_version,
    createdAt: row.created_at,
    undoneAt: row.undone_at
  }
}

/** 修复旧版本写出的依赖字段残缺绑定文档；保留行版本供现有深链继续使用。 */
export function normalizeLegacyRigDocuments(db: Database.Database): number {
  const rows = db
    .prepare(
      `select id, state_json, row_version
       from live2d_documents
       where kind = 'rig' and json_type(state_json, '$.schema') is null`
    )
    .all() as Array<{ id: string; state_json: string; row_version: number }>
  if (rows.length === 0) return 0
  const update = db.prepare(
    `update live2d_documents
     set state_json = ?, content_hash = ?
     where id = ? and row_version = ?`
  )
  const normalize = db.transaction((documents: typeof rows): number => {
    let changed = 0
    for (const row of documents) {
      const state = normalizeLive2DRigDocumentState(parseDocumentState(row.state_json))
      if (state === null) continue
      const stateJson = JSON.stringify(state)
      const result = update.run(stateJson, hashLive2DDocumentState(state), row.id, row.row_version)
      changed += result.changes
    }
    return changed
  })
  return normalize(rows)
}

export class Live2DDocumentService {
  constructor(private readonly deps: Live2DDocumentServiceDeps) {
    normalizeLegacyRigDocuments(this.deps.db)
  }

  get(documentId: string): Live2DDocumentDto {
    return toDocumentDto(this.requireDocumentRow(documentId))
  }

  /** 同一版本的三份文档按 preparation、layers、rig 固定顺序返回；快照装配按键读取。 */
  listVersionDocuments(versionId: string): Live2DDocumentDto[] {
    const rows = this.deps.db
      .prepare(
        `select * from live2d_documents
         where live2d_project_version_id = ?
         order by case kind when 'preparation' then 0 when 'layers' then 1 else 2 end`
      )
      .all(versionId) as DocumentRow[]
    return rows.map((row) => toDocumentDto(row))
  }

  listOperations(documentId: string): Live2DEditOperationDto[] {
    this.requireDocumentRow(documentId)
    const rows = this.deps.db
      .prepare(
        `select ${OPERATION_COLUMNS}
         from live2d_edit_operations
         where document_id = ?
         order by sequence asc`
      )
      .all(documentId) as EditOperationRow[]
    return rows.map((row) => toOperationDto(row))
  }

  patch(
    documentId: string,
    input: { state: Record<string, unknown>; operations?: readonly LayerOperation[] | undefined },
    expectedRowVersion: number,
    ids: RequestIds
  ): Live2DDocumentDto {
    const document = this.requireDocumentRow(documentId)
    const state = this.validatedPatchState(document, input)
    return this.applyEdit(documentId, { state, source: 'manual', editRunId: null }, expectedRowVersion, ids)
  }

  /**
   * 图层与绑定文档的手工提交都必须先是合法结构。绑定文档还依赖当前图层内容：
   * 已绑定的状态必须指向当前图层 hash，部件引用要能在当前图层条目中核对。
   */
  private validatedPatchState(
    document: DocumentRow,
    input: { state: Record<string, unknown>; operations?: readonly LayerOperation[] | undefined }
  ): Record<string, unknown> {
    if (document.kind === 'layers') {
      return this.validatedLayerPatchState(document, input)
    }
    if (document.kind === 'rig') {
      return this.validatedRigPatchState(document, input.state)
    }
    return input.state
  }

  private validatedLayerPatchState(
    document: DocumentRow,
    input: { state: Record<string, unknown>; operations?: readonly LayerOperation[] | undefined }
  ): Record<string, unknown> {
    const submitted = live2dLayerDocumentStateSchema.safeParse(input.state)
    if (!submitted.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'layer document state is invalid' })
    }
    if (input.operations === undefined) return submitted.data
    const current = live2dLayerDocumentStateSchema.safeParse(parseDocumentState(document.state_json))
    if (!current.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'stored layer document state is invalid' })
    }
    const derived = applyLayerOperationBatch({
      storedState: current.data,
      operations: input.operations,
      actor: 'user',
      lookupAsset: createLayerOperationAssetLookup(this.deps.db)
    })
    if (hashLive2DDocumentState(derived) !== hashLive2DDocumentState(submitted.data)) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'layer document state does not match the submitted operations'
      })
    }
    return derived
  }

  private validatedRigPatchState(
    document: DocumentRow,
    state: Record<string, unknown>
  ): Record<string, unknown> {
    const submitted = live2dRigDocumentStateSchema.safeParse(state)
    if (!submitted.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'rig document state is invalid' })
    }
    if (submitted.data.psd2live || parseDocumentState(document.state_json)['psd2live']) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'saved rig projects require a server-side binding operation'
      })
    }
    const layers = this.deps.db
      .prepare(
        `select state_json, content_hash from live2d_documents
         where live2d_project_version_id = ? and kind = 'layers'`
      )
      .get(document.live2d_project_version_id) as { state_json: string; content_hash: string } | undefined
    if (!layers) {
      throw new AppError('REQUEST_INVALID', { reason: 'layer document is missing' })
    }
    if (!submitted.data.needsRebind && submitted.data.sourceLayerContentHash !== layers.content_hash) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'rig document is not bound to the current layer content'
      })
    }
    // 新版本的图层文档可能仍是空状态；此时只能核对绑定结构，图层引用在图层成形后重新判定。
    const layerState = live2dLayerDocumentStateSchema.safeParse(parseDocumentState(layers.state_json))
    const validation = validateRigDocument(submitted.data, layerState.success ? layerState.data.items : null)
    if (!validation.passed) {
      throw new AppError('REQUEST_INVALID', { reason: 'rig document validation failed' })
    }
    return { ...submitted.data, validation }
  }

  /**
   * 手工编辑与已接受候选共用的写入路径：两者产生同样的操作、CAS、历史裁剪与图层失效。
   * `alwaysRecord` 供候选接受使用，使内容未变的候选仍留下恰好一条操作。
   */
  applyEdit(
    documentId: string,
    edit: Live2DEditSource,
    expectedRowVersion: number,
    ids: RequestIds,
    options: ApplyEditOptions = {}
  ): Live2DDocumentDto {
    requirePlainState(edit.state)
    const document = this.requireDocumentRow(documentId)
    this.requireRowVersion(document, expectedRowVersion)
    const stateJson = JSON.stringify(edit.state)
    const contentHash = hashLive2DDocumentState(edit.state)
    if (contentHash === document.content_hash && options.alwaysRecord !== true) {
      return toDocumentDto(document)
    }
    const write = (events: EventBuffer): Live2DDocumentDto => {
      const now = this.deps.clock.now()
      const rowVersion = document.row_version + 1
      this.discardUndoneOperations(document.id)
      const sequence = this.nextSequence(document.id)
      this.insertOperation({
        document,
        sequence,
        stateJson,
        contentHash,
        rowVersion,
        now,
        source: edit.source,
        editRunId: edit.editRunId
      })
      this.writeDocument(document, stateJson, contentHash, rowVersion, now)
      this.trimOperations(document.id)
      if (document.kind === 'layers') {
        this.invalidateRig(document.live2d_project_version_id, contentHash, now, ids, events)
      }
      this.recordDocumentWrite({
        document,
        previousHash: document.content_hash,
        contentHash,
        rowVersion,
        operationSequence: sequence,
        operationCount: this.operationCount(document.id),
        operationSource: edit.source,
        editRunId: edit.editRunId,
        action: 'live2d_document.updated',
        eventType: 'live2d.document.updated',
        ids,
        events
      })
      return this.get(document.id)
    }
    if (options.events) return write(options.events)
    return withEvents(this.deps.db, this.deps.events, write)
  }

  undo(documentId: string, expectedRowVersion: number, ids: RequestIds): Live2DDocumentDto {
    return this.moveHistory('undo', documentId, expectedRowVersion, ids)
  }

  redo(documentId: string, expectedRowVersion: number, ids: RequestIds): Live2DDocumentDto {
    return this.moveHistory('redo', documentId, expectedRowVersion, ids)
  }

  private moveHistory(
    direction: HistoryDirection,
    documentId: string,
    expectedRowVersion: number,
    ids: RequestIds
  ): Live2DDocumentDto {
    const document = this.requireDocumentRow(documentId)
    this.requireRowVersion(document, expectedRowVersion)
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const now = this.deps.clock.now()
      const operation = this.selectHistoryOperation(document.id, direction)
      if (!operation) {
        throw new AppError('REQUEST_INVALID', {
          reason: direction === 'undo' ? 'nothing to undo' : 'nothing to redo'
        })
      }
      const undoing = direction === 'undo'
      const stateJson = undoing ? operation.before_state_json : operation.after_state_json
      const contentHash = undoing ? operation.before_hash : operation.after_hash
      const rowVersion = document.row_version + 1
      this.writeDocument(document, stateJson, contentHash, rowVersion, now)
      const changed = this.deps.db
        .prepare(
          `update live2d_edit_operations
           set status = ?, undone_at = ?
           where id = ? and status = ?`
        )
        .run(undoing ? 'undone' : 'applied', undoing ? now : null, operation.id, operation.status)
      if (changed.changes !== 1) throw new AppError('SYS_INTERNAL', {})
      if (document.kind === 'layers') {
        this.invalidateRig(document.live2d_project_version_id, contentHash, now, ids, events)
      }
      this.recordDocumentWrite({
        document,
        previousHash: document.content_hash,
        contentHash,
        rowVersion,
        operationSequence: operation.sequence,
        operationCount: this.operationCount(document.id),
        operationSource: operation.source,
        editRunId: null,
        action: undoing ? 'live2d_document.undone' : 'live2d_document.redone',
        eventType: undoing ? 'live2d.document.undone' : 'live2d.document.redone',
        ids,
        events
      })
      return this.get(document.id)
    })
  }

  private selectHistoryOperation(
    documentId: string,
    direction: HistoryDirection
  ): EditOperationRow | undefined {
    const order = direction === 'undo' ? 'desc' : 'asc'
    const status = direction === 'undo' ? 'applied' : 'undone'
    return this.deps.db
      .prepare(
        `select ${OPERATION_COLUMNS}
         from live2d_edit_operations
         where document_id = ? and status = ?
         order by sequence ${order}
         limit 1`
      )
      .get(documentId, status) as EditOperationRow | undefined
  }

  private recordDocumentWrite(input: {
    document: DocumentRow
    previousHash: string
    contentHash: string
    rowVersion: number
    operationSequence: number
    operationCount: number
    operationSource: 'manual' | 'ai'
    editRunId: string | null
    action: string
    eventType: string
    ids: RequestIds
    events: EventBuffer
  }): void {
    const live2dProjectId = this.requireLive2DProjectId(input.document.live2d_project_version_id)
    const candidateMetadata =
      input.editRunId === null ? {} : { operationSource: input.operationSource, editRunId: input.editRunId }
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: input.action,
      targetType: 'live2d_document',
      targetId: input.document.id,
      outcome: 'success',
      requestId: input.ids.requestId,
      traceId: input.ids.traceId,
      beforeHash: input.previousHash,
      afterHash: input.contentHash,
      metadata: {
        live2dProjectVersionId: input.document.live2d_project_version_id,
        documentKind: input.document.kind,
        operationSequence: input.operationSequence,
        operationCount: input.operationCount,
        rowVersion: input.rowVersion,
        ...candidateMetadata
      }
    })
    input.events.append({
      type: input.eventType,
      scopeKind: 'project',
      scopeId: live2dProjectId,
      payload: {
        live2dProjectId,
        versionId: input.document.live2d_project_version_id,
        documentId: input.document.id,
        documentKind: input.document.kind,
        previousContentHash: input.previousHash,
        contentHash: input.contentHash,
        rowVersion: input.rowVersion,
        operationSequence: input.operationSequence,
        operationCount: input.operationCount,
        ...candidateMetadata
      },
      requestId: input.ids.requestId,
      traceId: input.ids.traceId
    })
  }

  private requireDocumentRow(documentId: string): DocumentRow {
    if (!isId('live2dDocument', documentId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dDocument' })
    }
    const row = this.deps.db.prepare('select * from live2d_documents where id = ?').get(documentId) as
      | DocumentRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dDocument' })
    return row
  }

  private requireRowVersion(document: DocumentRow, expected: number): void {
    if (document.row_version !== expected) {
      throw new AppError('ROW_VERSION_CONFLICT', { expected, actual: document.row_version })
    }
  }

  private requireLive2DProjectId(versionId: string): string {
    const row = this.deps.db
      .prepare('select live2d_project_id from live2d_project_versions where id = ?')
      .get(versionId) as { live2d_project_id: string } | undefined
    if (!row) throw new AppError('SYS_INTERNAL', {})
    return row.live2d_project_id
  }

  private writeDocument(
    document: DocumentRow,
    stateJson: string,
    contentHash: string,
    rowVersion: number,
    now: number
  ): void {
    const changed = this.deps.db
      .prepare(
        `update live2d_documents
         set state_json = ?, content_hash = ?, updated_at = ?, row_version = ?
         where id = ? and row_version = ?`
      )
      .run(stateJson, contentHash, now, rowVersion, document.id, document.row_version)
    if (changed.changes === 1) return
    const actual = this.deps.db
      .prepare('select row_version from live2d_documents where id = ?')
      .get(document.id) as { row_version: number } | undefined
    throw new AppError('ROW_VERSION_CONFLICT', {
      expected: document.row_version,
      actual: actual?.row_version ?? document.row_version
    })
  }

  /**
   * 图层变化只失效绑定依赖，不写入绑定操作历史；但绑定文档本身的内容仍变了，
   * 因此要留下审计与同类型事件，让只订阅绑定文档的客户端也能看到 needsRebind。
   */
  private invalidateRig(
    versionId: string,
    layerHash: string,
    now: number,
    ids: RequestIds,
    events: EventBuffer
  ): void {
    const rig = this.deps.db
      .prepare(
        `select * from live2d_documents
         where live2d_project_version_id = ? and kind = 'rig'`
      )
      .get(versionId) as DocumentRow | undefined
    if (!rig) return
    const normalized = normalizeLive2DRigDocumentState(parseDocumentState(rig.state_json))
    if (normalized === null) {
      throw new AppError('SYS_INTERNAL', { reason: 'rig document state is malformed' })
    }
    const state: Live2DRigDocumentState = markRigRebindRequired(normalized, layerHash)
    const stateJson = JSON.stringify(state)
    const contentHash = hashLive2DDocumentState(state)
    const rowVersion = rig.row_version + 1
    const changed = this.deps.db
      .prepare(
        `update live2d_documents
         set state_json = ?, content_hash = ?, updated_at = ?, row_version = row_version + 1
         where id = ? and row_version = ?`
      )
      .run(stateJson, contentHash, now, rig.id, rig.row_version)
    if (changed.changes !== 1) {
      const actual = this.deps.db
        .prepare('select row_version from live2d_documents where id = ?')
        .get(rig.id) as { row_version: number } | undefined
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: rig.row_version,
        actual: actual?.row_version ?? rig.row_version
      })
    }
    const live2dProjectId = this.requireLive2DProjectId(versionId)
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'live2d_rig.rebind_required',
      targetType: 'live2d_document',
      targetId: rig.id,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      beforeHash: rig.content_hash,
      afterHash: contentHash,
      metadata: {
        live2dProjectVersionId: versionId,
        documentKind: 'rig',
        sourceLayerContentHash: state.sourceLayerContentHash,
        rowVersion
      }
    })
    events.append({
      type: 'live2d.document.updated',
      scopeKind: 'project',
      scopeId: live2dProjectId,
      payload: {
        live2dProjectId,
        versionId,
        documentId: rig.id,
        documentKind: 'rig',
        previousContentHash: rig.content_hash,
        contentHash,
        rowVersion,
        needsRebind: true,
        sourceLayerContentHash: state.sourceLayerContentHash
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private discardUndoneOperations(documentId: string): void {
    this.deps.db
      .prepare(
        `update live2d_edit_operations
         set status = 'discarded', undone_at = null
         where document_id = ? and status = 'undone'`
      )
      .run(documentId)
  }

  private insertOperation(input: {
    document: DocumentRow
    sequence: number
    stateJson: string
    contentHash: string
    rowVersion: number
    now: number
    source: 'manual' | 'ai'
    editRunId: string | null
  }): void {
    this.deps.db
      .prepare(
        `insert into live2d_edit_operations
         (id, document_id, sequence, before_state_json, after_state_json, before_hash, after_hash,
          source, edit_run_id, status, result_row_version, created_at, undone_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, null)`
      )
      .run(
        newId('live2dEditOperation'),
        input.document.id,
        input.sequence,
        input.document.state_json,
        input.stateJson,
        input.document.content_hash,
        input.contentHash,
        input.source,
        input.editRunId,
        input.rowVersion,
        input.now
      )
  }

  private nextSequence(documentId: string): number {
    const row = this.deps.db
      .prepare(
        `select coalesce(max(sequence), 0) + 1 as next
         from live2d_edit_operations
         where document_id = ?`
      )
      .get(documentId) as { next: number }
    return row.next
  }

  private operationCount(documentId: string): number {
    const row = this.deps.db
      .prepare('select count(*) as count from live2d_edit_operations where document_id = ?')
      .get(documentId) as { count: number }
    return row.count
  }

  private trimOperations(documentId: string): void {
    const excess = this.operationCount(documentId) - LIVE2D_EDIT_HISTORY_LIMIT
    if (excess <= 0) return
    this.deps.db
      .prepare(
        `delete from live2d_edit_operations
         where document_id = ? and sequence in (
           select sequence from live2d_edit_operations
           where document_id = ?
           order by sequence asc
           limit ?
         )`
      )
      .run(documentId, documentId, excess)
  }
}
