import type Database from 'better-sqlite3'
import { hashCanonical } from '@agent2live/contracts'
import { hashLive2DDocumentState } from '../state'

const LEGACY_KEY = 'layerReadyArtAssetId'

const MAIN_KEY = 'boardArtAssetId'

/** 只有这些状态的运行会在下次启动时恢复；准备文档存在它们时先不转换基底。 */
const PENDING_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_user',
  'waiting_child'
] as const

export interface LayerArtKeyConflict {
  documentId: string
  keptAssetId: string
  legacyAssetId: string
}

export interface LayerArtKeySkip {
  kind: 'document' | 'editRun' | 'run'
  id: string
  reason: string
}

export interface LayerArtKeyConversionReport {
  mode: 'preflight' | 'apply'
  documents: number
  operations: number
  candidateStates: number
  editRunContexts: number
  runContexts: number
  baseHashes: number
  conflicts: LayerArtKeyConflict[]
  skipped: LayerArtKeySkip[]
}

interface ConversionCounts {
  documents: number
  operations: number
  candidateStates: number
  editRunContexts: number
  runContexts: number
  baseHashes: number
}

interface StateConversion {
  state: Record<string, unknown>
  changed: boolean
  conflict: boolean
  boardAssetId: string | null
  legacyAssetId: string | null
}

interface DocumentResolution {
  skipped: LayerArtKeySkip | null
  state: Record<string, unknown>
  changed: boolean
  conflict: LayerArtKeyConflict | null
}

interface DocumentUpdate {
  id: string
  stateJson: string
  contentHash: string
}

interface OperationUpdate {
  id: string
  beforeStateJson: string
  afterStateJson: string
  beforeHash: string
  afterHash: string
}

interface EditRunUpdate {
  id: string
  contextJson: string
  candidateStateJson: string | null
  baseContentHash: string
}

interface AgentRunUpdate {
  id: string
  contextJson: string
  inputHash: string
}

interface ConversionPlan {
  documents: DocumentUpdate[]
  operations: OperationUpdate[]
  editRuns: EditRunUpdate[]
  agentRuns: AgentRunUpdate[]
  hashMap: Map<string, string>
  counts: ConversionCounts
  conflicts: LayerArtKeyConflict[]
  skipped: LayerArtKeySkip[]
}

interface ConvertedSnapshot {
  json: string
  hash: string
  changed: boolean
}

interface ConvertedRecord {
  json: string | null
  changed: boolean
  skippedReason: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function tryParseRecord(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 把状态对象里的旧主图键并到主图字段：主图已有值时优先保留主图。 */
function convertLayerArtKeyState(state: Record<string, unknown>): StateConversion {
  const board = stringOf(state[MAIN_KEY])
  const legacy = stringOf(state[LEGACY_KEY])
  if (!(LEGACY_KEY in state)) {
    return { state, changed: false, conflict: false, boardAssetId: board, legacyAssetId: null }
  }
  const next: Record<string, unknown> = { ...state }
  delete next[LEGACY_KEY]
  if (board === null && legacy !== null) next[MAIN_KEY] = legacy
  return {
    state: next,
    changed: true,
    conflict: board !== null && legacy !== null && board !== legacy,
    boardAssetId: stringOf(next[MAIN_KEY]),
    legacyAssetId: legacy
  }
}

function assetIsImage(db: Database.Database, assetId: string): boolean {
  const row = db.prepare('select media_type from assets where id = ?').get(assetId) as
    | { media_type: string }
    | undefined
  return row !== undefined && row.media_type.startsWith('image/')
}

/** 准备文档的当前主图必须指向可显示的图片；两键冲突且主图失效时退回旧键的资产。 */
function resolveDocumentState(
  db: Database.Database,
  documentId: string,
  state: Record<string, unknown>
): DocumentResolution {
  if (!(LEGACY_KEY in state)) return { skipped: null, state, changed: false, conflict: null }
  const converted = convertLayerArtKeyState(state)
  const board = stringOf(state[MAIN_KEY])
  const boardValid = board !== null && assetIsImage(db, board)
  const legacyValid = converted.legacyAssetId !== null && assetIsImage(db, converted.legacyAssetId)
  if (converted.boardAssetId !== null && !boardValid && !legacyValid) {
    return {
      skipped: { kind: 'document', id: documentId, reason: 'asset_not_found' },
      state,
      changed: false,
      conflict: null
    }
  }
  let next = converted.state
  let kept = converted.boardAssetId
  if (!boardValid && legacyValid && converted.legacyAssetId !== null) {
    next = { ...next, [MAIN_KEY]: converted.legacyAssetId }
    kept = converted.legacyAssetId
  }
  const conflict =
    converted.conflict && kept !== null && converted.legacyAssetId !== null
      ? { documentId, keptAssetId: kept, legacyAssetId: converted.legacyAssetId }
      : null
  return { skipped: null, state: next, changed: true, conflict }
}

function convertStateSnapshot(json: string, fallbackHash: string): ConvertedSnapshot {
  const parsed = tryParseRecord(json)
  if (parsed === null) return { json, hash: fallbackHash, changed: false }
  const converted = convertLayerArtKeyState(parsed)
  if (!converted.changed) return { json, hash: fallbackHash, changed: false }
  return {
    json: JSON.stringify(converted.state),
    hash: hashLive2DDocumentState(converted.state),
    changed: true
  }
}

/** 候选上下文与运行输入里的旧主图键同样迁移；引用资产缺失时保留原记录并报告。 */
function convertRecordKey(db: Database.Database, json: string, validateAsset: boolean): ConvertedRecord {
  const record = tryParseRecord(json)
  if (record === null || !(LEGACY_KEY in record)) {
    return { json: null, changed: false, skippedReason: null }
  }
  const converted = convertLayerArtKeyState(record)
  if (validateAsset && converted.boardAssetId !== null && !assetIsImage(db, converted.boardAssetId)) {
    return { json: null, changed: false, skippedReason: 'asset_not_found' }
  }
  return { json: JSON.stringify(converted.state), changed: true, skippedReason: null }
}

function recordHash(hashMap: Map<string, string>, oldHash: string, newHash: string): void {
  if (oldHash !== newHash) hashMap.set(oldHash, newHash)
}

function legacyDocumentIds(db: Database.Database): string[] {
  const rows = db
    .prepare(
      `select id from live2d_documents
       where kind = 'preparation' and (
         json_type(state_json, '$.layerReadyArtAssetId') is not null
         or id in (
           select document_id from live2d_edit_operations
           where json_type(before_state_json, '$.layerReadyArtAssetId') is not null
              or json_type(after_state_json, '$.layerReadyArtAssetId') is not null
         )
         or id in (
           select document_id from live2d_edit_runs
           where candidate_state_json is not null
             and json_type(candidate_state_json, '$.layerReadyArtAssetId') is not null
         )
       )
       order by id`
    )
    .all() as Array<{ id: string }>
  return rows.map((row) => row.id)
}

function hasPendingRuns(db: Database.Database, documentId: string): boolean {
  const placeholders = PENDING_RUN_STATUSES.map(() => '?').join(', ')
  const row = db
    .prepare(
      `select 1 as found from agent_runs
       where scope_kind = 'live2dDocument' and scope_id = ? and status in (${placeholders})
       limit 1`
    )
    .get(documentId, ...PENDING_RUN_STATUSES)
  return row !== undefined
}

function planOperations(
  db: Database.Database,
  documentId: string,
  hashMap: Map<string, string>,
  counts: ConversionCounts
): OperationUpdate[] {
  const rows = db
    .prepare(
      `select id, before_state_json, after_state_json, before_hash, after_hash
       from live2d_edit_operations where document_id = ? order by sequence`
    )
    .all(documentId) as Array<{
    id: string
    before_state_json: string
    after_state_json: string
    before_hash: string
    after_hash: string
  }>
  const updates: OperationUpdate[] = []
  for (const row of rows) {
    const before = convertStateSnapshot(row.before_state_json, row.before_hash)
    const after = convertStateSnapshot(row.after_state_json, row.after_hash)
    if (!before.changed && !after.changed) continue
    recordHash(hashMap, row.before_hash, before.hash)
    recordHash(hashMap, row.after_hash, after.hash)
    updates.push({
      id: row.id,
      beforeStateJson: before.json,
      afterStateJson: after.json,
      beforeHash: before.hash,
      afterHash: after.hash
    })
    counts.operations += 1
  }
  return updates
}

interface DocumentPlan {
  document: DocumentUpdate | null
  operations: OperationUpdate[]
}

function planDocument(
  db: Database.Database,
  documentId: string,
  hashMap: Map<string, string>,
  counts: ConversionCounts,
  conflicts: LayerArtKeyConflict[],
  skipped: LayerArtKeySkip[]
): DocumentPlan {
  if (hasPendingRuns(db, documentId)) {
    skipped.push({ kind: 'document', id: documentId, reason: 'pending_run' })
    return { document: null, operations: [] }
  }
  const row = db
    .prepare('select state_json, content_hash from live2d_documents where id = ?')
    .get(documentId) as { state_json: string; content_hash: string }
  const state = tryParseRecord(row.state_json)
  let document: DocumentUpdate | null = null
  if (state !== null) {
    const resolution = resolveDocumentState(db, documentId, state)
    if (resolution.skipped !== null) {
      skipped.push(resolution.skipped)
      return { document: null, operations: [] }
    }
    if (resolution.conflict !== null) conflicts.push(resolution.conflict)
    if (resolution.changed) {
      const stateJson = JSON.stringify(resolution.state)
      const contentHash = hashLive2DDocumentState(resolution.state)
      document = { id: documentId, stateJson, contentHash }
      recordHash(hashMap, row.content_hash, contentHash)
      counts.documents += 1
    }
  }
  const operations = planOperations(db, documentId, hashMap, counts)
  return { document, operations }
}

function remapBaseHashes(
  baseHashes: Record<string, unknown>,
  hashMap: Map<string, string>
): Record<string, unknown> | null {
  if (hashMap.size === 0) return null
  let changed = false
  const next: Record<string, unknown> = { ...baseHashes }
  for (const [key, value] of Object.entries(baseHashes)) {
    if (typeof value !== 'string') continue
    const mapped = hashMap.get(value)
    if (mapped === undefined || mapped === value) continue
    next[key] = mapped
    changed = true
  }
  return changed ? next : null
}

interface EditRunPlan {
  update: EditRunUpdate | null
  skip: LayerArtKeySkip | null
  editRunContexts: boolean
  candidateStates: boolean
  baseHashes: boolean
}

interface EditRunRow {
  id: string
  context_json: string
  candidate_state_json: string | null
  base_content_hash: string
}

const EMPTY_EDIT_RUN_PLAN: EditRunPlan = {
  update: null,
  skip: null,
  editRunContexts: false,
  candidateStates: false,
  baseHashes: false
}

function planEditRunRow(db: Database.Database, row: EditRunRow, hashMap: Map<string, string>): EditRunPlan {
  const context = convertRecordKey(db, row.context_json, true)
  if (context.skippedReason !== null) {
    return {
      ...EMPTY_EDIT_RUN_PLAN,
      skip: { kind: 'editRun', id: row.id, reason: context.skippedReason }
    }
  }
  const candidate =
    row.candidate_state_json === null ? null : convertRecordKey(db, row.candidate_state_json, false)
  const contextJson = context.changed ? context.json : null
  const candidateJson = candidate !== null && candidate.changed ? candidate.json : null
  const mappedBaseHash = hashMap.get(row.base_content_hash) ?? row.base_content_hash
  const baseChanged = mappedBaseHash !== row.base_content_hash
  if (contextJson === null && candidateJson === null && !baseChanged) return EMPTY_EDIT_RUN_PLAN
  return {
    update: {
      id: row.id,
      contextJson: contextJson ?? row.context_json,
      candidateStateJson: candidateJson ?? row.candidate_state_json,
      baseContentHash: mappedBaseHash
    },
    skip: null,
    editRunContexts: contextJson !== null,
    candidateStates: candidateJson !== null,
    baseHashes: baseChanged
  }
}

function planEditRuns(
  db: Database.Database,
  hashMap: Map<string, string>,
  counts: ConversionCounts,
  skipped: LayerArtKeySkip[]
): EditRunUpdate[] {
  const rows = db
    .prepare(
      'select id, context_json, candidate_state_json, base_content_hash from live2d_edit_runs order by id'
    )
    .all() as EditRunRow[]
  const updates: EditRunUpdate[] = []
  for (const row of rows) {
    const plan = planEditRunRow(db, row, hashMap)
    if (plan.skip !== null) skipped.push(plan.skip)
    if (plan.update === null) continue
    if (plan.editRunContexts) counts.editRunContexts += 1
    if (plan.candidateStates) counts.candidateStates += 1
    if (plan.baseHashes) counts.baseHashes += 1
    updates.push(plan.update)
  }
  return updates
}

interface AgentRunRow {
  id: string
  definition_id: string
  definition_version: string
  scope_kind: string
  scope_id: string
  context_json: string
  input_hash: string
}

interface RunInputPlan {
  input: unknown
  changed: boolean
  skipped: boolean
}

function planRunInput(db: Database.Database, input: unknown): RunInputPlan {
  if (!isRecord(input) || !(LEGACY_KEY in input)) return { input, changed: false, skipped: false }
  const converted = convertLayerArtKeyState(input)
  if (converted.boardAssetId !== null && !assetIsImage(db, converted.boardAssetId)) {
    return { input, changed: false, skipped: true }
  }
  return { input: converted.state, changed: true, skipped: false }
}

function runInputHash(row: AgentRunRow, context: unknown): string {
  return hashCanonical({
    definitionId: row.definition_id,
    definitionVersion: row.definition_version,
    scope: { kind: row.scope_kind, id: row.scope_id },
    context
  })
}

interface AgentRunPlan {
  update: AgentRunUpdate | null
  skip: LayerArtKeySkip | null
  runContexts: boolean
  baseHashes: boolean
}

const EMPTY_AGENT_RUN_PLAN: AgentRunPlan = {
  update: null,
  skip: null,
  runContexts: false,
  baseHashes: false
}

function planAgentRunRow(
  db: Database.Database,
  row: AgentRunRow,
  hashMap: Map<string, string>
): AgentRunPlan {
  const context = tryParseRecord(row.context_json)
  if (context === null) return EMPTY_AGENT_RUN_PLAN
  const input = planRunInput(db, context.input)
  if (input.skipped) {
    return { ...EMPTY_AGENT_RUN_PLAN, skip: { kind: 'run', id: row.id, reason: 'asset_not_found' } }
  }
  const baseHashes = isRecord(context.baseHashes) ? remapBaseHashes(context.baseHashes, hashMap) : null
  if (!input.changed && baseHashes === null) return EMPTY_AGENT_RUN_PLAN
  const nextContext = {
    ...context,
    ...(input.changed ? { input: input.input } : {}),
    ...(baseHashes === null ? {} : { baseHashes })
  }
  return {
    update: {
      id: row.id,
      contextJson: JSON.stringify(nextContext),
      inputHash: input.changed ? runInputHash(row, input.input) : row.input_hash
    },
    skip: null,
    runContexts: input.changed,
    baseHashes: baseHashes !== null
  }
}

function planAgentRuns(
  db: Database.Database,
  hashMap: Map<string, string>,
  counts: ConversionCounts,
  skipped: LayerArtKeySkip[]
): AgentRunUpdate[] {
  const rows = db
    .prepare(
      `select id, definition_id, definition_version, scope_kind, scope_id, context_json, input_hash
       from agent_runs order by id`
    )
    .all() as AgentRunRow[]
  const updates: AgentRunUpdate[] = []
  for (const row of rows) {
    const plan = planAgentRunRow(db, row, hashMap)
    if (plan.skip !== null) skipped.push(plan.skip)
    if (plan.update === null) continue
    if (plan.runContexts) counts.runContexts += 1
    if (plan.baseHashes) counts.baseHashes += 1
    updates.push(plan.update)
  }
  return updates
}

function buildPlan(db: Database.Database): ConversionPlan {
  const counts: ConversionCounts = {
    documents: 0,
    operations: 0,
    candidateStates: 0,
    editRunContexts: 0,
    runContexts: 0,
    baseHashes: 0
  }
  const conflicts: LayerArtKeyConflict[] = []
  const skipped: LayerArtKeySkip[] = []
  const hashMap = new Map<string, string>()
  const documents: DocumentUpdate[] = []
  const operations: OperationUpdate[] = []
  for (const documentId of legacyDocumentIds(db)) {
    const plan = planDocument(db, documentId, hashMap, counts, conflicts, skipped)
    if (plan.document !== null) documents.push(plan.document)
    operations.push(...plan.operations)
  }
  const editRuns = planEditRuns(db, hashMap, counts, skipped)
  const agentRuns = planAgentRuns(db, hashMap, counts, skipped)
  return { documents, operations, editRuns, agentRuns, hashMap, counts, conflicts, skipped }
}

function reportOf(plan: ConversionPlan, mode: 'preflight' | 'apply'): LayerArtKeyConversionReport {
  return {
    mode,
    ...plan.counts,
    conflicts: plan.conflicts,
    skipped: plan.skipped
  }
}

/** 预检只计算结果与冲突，不写入数据库；第二次运行没有旧键时返回全零结果。 */
export function preflightLayerArtKeyConversion(db: Database.Database): LayerArtKeyConversionReport {
  return reportOf(buildPlan(db), 'preflight')
}

/**
 * 一次性把准备文档链与冻结运行上下文里的旧主图键归一到当前字段：
 * 文档、撤销记录、候选状态、候选上下文与运行输入分别迁移，哈希按同一映射改写；
 * 资产缺失或存在待恢复运行的文档保持原样并在报告中列出。
 */
export function applyLayerArtKeyConversion(db: Database.Database): LayerArtKeyConversionReport {
  const plan = buildPlan(db)
  const updateDocument = db.prepare(
    'update live2d_documents set state_json = ?, content_hash = ? where id = ?'
  )
  const updateOperation = db.prepare(
    `update live2d_edit_operations
     set before_state_json = ?, after_state_json = ?, before_hash = ?, after_hash = ?
     where id = ?`
  )
  const updateEditRun = db.prepare(
    `update live2d_edit_runs
     set context_json = ?, candidate_state_json = ?, base_content_hash = ?
     where id = ?`
  )
  const updateAgentRun = db.prepare('update agent_runs set context_json = ?, input_hash = ? where id = ?')
  const write = db.transaction(() => {
    for (const row of plan.documents) updateDocument.run(row.stateJson, row.contentHash, row.id)
    for (const row of plan.operations) {
      updateOperation.run(row.beforeStateJson, row.afterStateJson, row.beforeHash, row.afterHash, row.id)
    }
    for (const row of plan.editRuns) {
      updateEditRun.run(row.contextJson, row.candidateStateJson, row.baseContentHash, row.id)
    }
    for (const row of plan.agentRuns) updateAgentRun.run(row.contextJson, row.inputHash, row.id)
  })
  write()
  return reportOf(plan, 'apply')
}
