import type Database from 'better-sqlite3'
import {
  AGENT_RUN_STATUSES,
  agentSessionImageSchema,
  agentSessionMemorySchema,
  agentSessionStateSchema,
  isTerminalRunStatus,
  type AgentSessionImage,
  type AgentSessionMemory,
  type AgentOutput,
  type AgentRunStatus,
  type AgentSessionState
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  canTransition,
  type AgentChildResultRecord,
  type AgentEventBus,
  type AgentMessage,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentRunInputRecord,
  type AgentSessionRecord,
  type AgentSessionListFilter,
  type AgentSessionSummary,
  type AgentSkillBindingRecord,
  type AgentStreamItem,
  type ApprovalProofBindings,
  type ApprovalProofRecord,
  type ApprovalResolution,
  type Clock,
  type EventSink,
  type LiveAgentEvent,
  type NewAgentSessionRecord,
  type NewAgentRunRecord,
  type PendingApproval,
  type PersistedAgentEvent,
  type SnapshotRef,
  type ToolCallRecord
} from '@agent2live/agent-runtime'
import type { InterruptionCommit } from './sweep'

interface RunRow {
  id: string
  session_id: string
  parent_run_id: string | null
  parent_session_id: string | null
  caused_by_run_id: string | null
  depth: number
  workflow_name: string | null
  definition_id: string
  definition_version: string
  scope_kind: string
  scope_id: string
  status: AgentRunStatus
  input_hash: string
  context_json: string
  provider_connection_id: string | null
  provider_model_id: string | null
  idempotency_key: string
  output_json: string | null
  error_code: string | null
  created_at: number
  finished_at: number | null
  lease_owner: string | null
  lease_expires_at: number | null
}

interface SessionRow {
  id: string
  surface: string | null
  scope_kind: string | null
  scope_id: string | null
  state_json: string
  row_version: number
  created_at: number
  updated_at: number
  session_memory_failures: number
  title: string
  title_source: 'auto' | 'manual'
  archived_at: number | null
  creation_key: string | null
}

interface SessionMemoryRow {
  session_id: string
  through_run_id: string
  source_hash: string
  summary_json: string
  facts_json: string
  summary_run_id: string | null
  token_count: number
  created_at: number
  updated_at: number
}

interface SessionImageRow {
  session_id: string
  asset_id: string
  run_id: string
  kind: AgentSessionImage['kind']
  description: string
  layer_ids_json: string
  created_at: number
}

interface ChildResultRow {
  id: string
  workflow_run_id: string
  child_run_id: string
  definition_id: string
  result_schema: string
  result_hash: string | null
  payload_json: string | null
  novelty: AgentChildResultRecord['novelty']
  created_at: number
}

interface SkillBindingRow {
  id: string
  run_id: string
  skill_id: string
  skill_version: string
  skill_hash: string
  status: AgentSkillBindingRecord['status']
  created_at: number
}

interface RunInputRow {
  id: string
  run_id: string
  kind: AgentRunInputRecord['kind']
  text: string
  created_at: number
}

interface EventRow {
  run_id: string
  seq: number
  event_id: string
  parent_run_id: string | null
  schema_version: 'agent-chunk/1'
  event_hash: string
  kind: PersistedAgentEvent['kind']
  payload_json: string
  emitted_at: number
}

interface MessageRow {
  role: AgentMessage['role']
  content_json: string
}

interface ApprovalRow {
  id: string
  run_id: string
  tool_call_record_id: string
  tool_id: string
  tool_call_id: string
  status: PendingApproval['status']
  requires_proof: number
  input_hash: string | null
  state_hash: string | null
  content_hash: string | null
  created_at: number
  resolved_at: number | null
}

interface ApprovalProofRow {
  id: string
  approval_id: string
  tool_call_id: string
  state_hash: string
  content_hash: string
  status: ApprovalProofRecord['status']
  created_at: number
  expires_at: number
  consumed_at: number | null
}

interface ToolInvocationRow {
  status: ToolCallRecord['status']
  output_hash: string | null
  error_code: string | null
  finished_at: number | null
}

interface ToolCallRow {
  id: string
  run_id: string
  tool_id: string
  tool_version: string
  call_id: string
  input_hash: string
  output_hash: string | null
  status: ToolCallRecord['status']
  error_code: string | null
  policy_rule: string | null
  started_at: number
  finished_at: number | null
}

/** 终态调用不再接受状态推进；重复写入保持原行，避免重试覆盖已完成的审计结果。 */
const TERMINAL_TOOL_STATUSES: readonly ToolCallRecord['status'][] = ['succeeded', 'failed', 'denied']

/**
 * 这些持久事件标志一轮助手输出的结束：之后的流式增量属于下一轮。
 * 工具调用边界不合并，因为每次调用前后的文本是独立的助手消息。
 */
const ASSISTANT_TURN_BOUNDARIES: ReadonlySet<string> = new Set([
  'assistant.message',
  'tool.call.requested',
  'user.message'
])

/** 仍可能推进的 run 状态由状态全集派生，新增状态时扫描范围自动跟随。 */
const NON_TERMINAL_RUN_STATUSES: readonly AgentRunStatus[] = AGENT_RUN_STATUSES.filter(
  (status) => !isTerminalRunStatus(status)
)

/** 单次订阅的投递队列；终态关闭后已排队项仍会送达，随后迭代结束。 */
interface Subscriber {
  push(item: AgentStreamItem): void
  end(): void
}

/** 正在接收流式增量的助手行；text 是已落库内容的镜像，避免每次增量回读整行。 */
interface PendingAssistantTurn {
  ordinal: number
  text: string
}

interface SubscriberQueue extends Subscriber {
  iterator: AsyncGenerator<AgentStreamItem, void, void>
}

export interface AgentStore extends AgentRunStore, EventSink, AgentEventBus {
  /** 生产存储按 callId 索引查询工具结果，不随 run 长度线性扫描。 */
  findToolResult(runId: string, callId: string): Promise<unknown | null>
  enqueueRunInput(record: AgentRunInputRecord): Promise<void>
  claimRunInputs(runId: string): Promise<AgentRunInputRecord[]>
  consumeRunInputs(runId: string, inputIds: readonly string[]): Promise<void>
  countQueuedRunInputs(runId: string): Promise<number>
  /** 启动扫描的输入：所有仍可能推进的 run，按创建时间升序排列。 */
  listNonTerminalRuns(): Promise<AgentRunRecord[]>
  /** 查询根 run 及其后代树中最早的待审批项，供父运行 UI 展示子任务审批。 */
  findPendingApprovalInTree(runId: string): Promise<PendingApproval | null>
  commitInterruption(input: InterruptionCommit): Promise<boolean>
}

/** JSON 列统一走这里，undefined 落成 null 字面量而不是让 SQLite 收到 undefined。 */
function toJson(value: unknown): string {
  const json = JSON.stringify(value)
  return json === undefined ? 'null' : json
}

/** run 行用同一 JSON 列保存业务输入、base 快照与可选的大对象引用；读回时拆成独立字段。 */
interface StoredRunContext {
  input: unknown
  baseHashes: Record<string, string>
  snapshotRef: SnapshotRef | null
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/

function isHashRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every((entry) => typeof entry === 'string')
}

/** 引用损坏不能退回内联输入：模型会在与创建时不同的快照上继续，必须按重放失败拒绝。 */
function parseSnapshotRef(value: unknown): SnapshotRef | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'object' && !Array.isArray(value)) {
    const candidate = value as { artifactId?: unknown; hash?: unknown }
    if (
      typeof candidate.artifactId === 'string' &&
      typeof candidate.hash === 'string' &&
      SHA256_PATTERN.test(candidate.artifactId) &&
      SHA256_PATTERN.test(candidate.hash)
    ) {
      return { artifactId: candidate.artifactId, hash: candidate.hash }
    }
  }
  throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SNAPSHOT_REF_INVALID' })
}

/**
 * 只有包装结构是合法行：agent_runs 自首版迁移起就写入 input/baseHashes/snapshotRef，
 * 缺字段或类型不符说明行被改写，不能退回成一份来历不明的内联输入。
 */
function parseRunContext(json: string): StoredRunContext {
  let parsed: unknown
  try {
    parsed = JSON.parse(json) as unknown
  } catch {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'CONTEXT_JSON_INVALID' })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'CONTEXT_JSON_INVALID' })
  }
  if (!('input' in parsed) || !('baseHashes' in parsed)) {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'CONTEXT_JSON_INVALID' })
  }
  const candidate = parsed as { input: unknown; baseHashes: unknown; snapshotRef?: unknown }
  if (!isHashRecord(candidate.baseHashes)) {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'CONTEXT_JSON_INVALID' })
  }
  return {
    input: candidate.input,
    baseHashes: candidate.baseHashes,
    snapshotRef: parseSnapshotRef(candidate.snapshotRef)
  }
}

function toRunRecord(row: RunRow): AgentRunRecord {
  const stored = parseRunContext(row.context_json)
  return {
    id: row.id,
    sessionId: row.session_id,
    parentRunId: row.parent_run_id,
    parentSessionId: row.parent_session_id,
    causedByRunId: row.caused_by_run_id,
    depth: row.depth,
    workflowName: row.workflow_name,
    definitionId: row.definition_id,
    definitionVersion: row.definition_version,
    scope: { kind: row.scope_kind, id: row.scope_id },
    status: row.status,
    inputHash: row.input_hash,
    context: stored.input,
    baseHashes: stored.baseHashes,
    snapshotRef: stored.snapshotRef,
    provider:
      row.provider_connection_id === null || row.provider_model_id === null
        ? null
        : { connectionId: row.provider_connection_id, modelId: row.provider_model_id },
    output: row.output_json === null ? null : (JSON.parse(row.output_json) as AgentOutput),
    errorCode: row.error_code,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at
  }
}

function parseSessionState(json: string): AgentSessionState {
  let parsed: unknown
  try {
    parsed = JSON.parse(json) as unknown
  } catch {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_STATE_JSON_INVALID' })
  }
  const state = agentSessionStateSchema.safeParse(parsed)
  if (!state.success) {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_STATE_INVALID' })
  }
  return state.data
}

function toSession(row: SessionRow): AgentSessionRecord {
  const scope =
    row.surface === null || row.scope_kind === null || row.scope_id === null
      ? null
      : { kind: row.scope_kind, id: row.scope_id }
  return {
    id: row.id,
    surface: row.surface,
    scope,
    title: row.title,
    titleSource: row.title_source,
    state: parseSessionState(row.state_json),
    rowVersion: row.row_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at
  }
}

function toSessionMemory(row: SessionMemoryRow): AgentSessionMemory {
  let summary: unknown
  let facts: unknown
  try {
    summary = JSON.parse(row.summary_json) as unknown
    facts = JSON.parse(row.facts_json) as unknown
  } catch {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_MEMORY_JSON_INVALID' })
  }
  if (typeof summary !== 'object' || summary === null || Array.isArray(summary)) {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_MEMORY_JSON_INVALID' })
  }
  const content = summary as Record<string, unknown>
  const parsed = agentSessionMemorySchema.safeParse({
    sessionId: row.session_id,
    throughRunId: row.through_run_id,
    sourceHash: row.source_hash,
    summary: content.summary,
    openQuestions: content.openQuestions,
    nextStep: content.nextStep,
    facts,
    summaryRunId: row.summary_run_id,
    tokenCount: row.token_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  })
  if (!parsed.success) {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_MEMORY_INVALID' })
  }
  return parsed.data
}

function toSessionImage(row: SessionImageRow): AgentSessionImage {
  let layerIds: unknown
  try {
    layerIds = JSON.parse(row.layer_ids_json) as unknown
  } catch {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_IMAGE_JSON_INVALID' })
  }
  const parsed = agentSessionImageSchema.safeParse({
    sessionId: row.session_id,
    assetId: row.asset_id,
    runId: row.run_id,
    kind: row.kind,
    description: row.description,
    layerIds,
    createdAt: row.created_at
  })
  if (!parsed.success) {
    throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_IMAGE_INVALID' })
  }
  return parsed.data
}

function toChildResult(row: ChildResultRow): AgentChildResultRecord {
  return {
    id: row.id,
    workflowRunId: row.workflow_run_id,
    childRunId: row.child_run_id,
    definitionId: row.definition_id,
    resultSchema: row.result_schema,
    resultHash: row.result_hash,
    payload: row.payload_json === null ? null : (JSON.parse(row.payload_json) as unknown),
    novelty: row.novelty,
    createdAt: row.created_at
  }
}

function toSkillBinding(row: SkillBindingRow): AgentSkillBindingRecord {
  return {
    id: row.id,
    runId: row.run_id,
    skillId: row.skill_id,
    skillVersion: row.skill_version,
    skillHash: row.skill_hash,
    status: row.status,
    createdAt: row.created_at
  }
}

function toRunInput(row: RunInputRow): AgentRunInputRecord {
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    text: row.text,
    createdAt: row.created_at
  }
}

function toEvent(row: EventRow): PersistedAgentEvent {
  return {
    schemaVersion: row.schema_version,
    eventId: row.event_id,
    runId: row.run_id,
    parentRunId: row.parent_run_id,
    seq: row.seq,
    emittedAt: row.emitted_at,
    eventHash: row.event_hash,
    kind: row.kind,
    payload: JSON.parse(row.payload_json) as unknown
  }
}

function toApproval(row: ApprovalRow): PendingApproval {
  return {
    id: row.id,
    runId: row.run_id,
    toolCallRecordId: row.tool_call_record_id,
    toolId: row.tool_id,
    toolCallId: row.tool_call_id,
    status: row.status,
    requiresProof: row.requires_proof !== 0,
    inputHash: row.input_hash,
    stateHash: row.state_hash,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  }
}

function toProof(row: ApprovalProofRow): ApprovalProofRecord {
  return {
    id: row.id,
    approvalId: row.approval_id,
    toolCallId: row.tool_call_id,
    stateHash: row.state_hash,
    contentHash: row.content_hash,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at
  }
}

function toToolCall(row: ToolCallRow): ToolCallRecord {
  return {
    id: row.id,
    runId: row.run_id,
    toolId: row.tool_id,
    toolVersion: row.tool_version,
    callId: row.call_id,
    inputHash: row.input_hash,
    outputHash: row.output_hash,
    status: row.status,
    errorCode: row.error_code,
    policyRule: row.policy_rule,
    startedAt: row.started_at,
    finishedAt: row.finished_at
  }
}

function createSubscriberQueue(): SubscriberQueue {
  const items: AgentStreamItem[] = []
  let wake: (() => void) | null = null
  let ended = false

  async function* drain(): AsyncGenerator<AgentStreamItem, void, void> {
    while (true) {
      const next = items.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (ended) return
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  }

  return {
    iterator: drain(),
    push(item) {
      if (ended) return
      items.push(item)
      wake?.()
      wake = null
    },
    end() {
      ended = true
      wake?.()
      wake = null
    }
  }
}

/**
 * Agent 运行、事件、消息、工具调用与审批的 SQLite 存储。
 * 运行状态只有在真正变更时才走 canTransition 校验；重复写入同一状态视为幂等。
 */
export function createAgentStore(input: { db: Database.Database; clock: Clock }): AgentStore {
  const { db, clock } = input
  const subscribers = new Map<string, Set<Subscriber>>()
  // 流式增量只在进程内合并：重启后没有开放轮次，下一条增量自然按新 ordinal 落行。
  const pendingTurns = new Map<string, PendingAssistantTurn>()

  function broadcast(runId: string, item: AgentStreamItem, terminal = false): void {
    const set = subscribers.get(runId)
    if (!set) return
    for (const subscriber of [...set]) {
      subscriber.push(item)
      if (terminal) subscriber.end()
    }
    if (terminal) subscribers.delete(runId)
  }

  /** 增量载荷只认 text；结构不符时退化为纯广播，不让畸形实时帧影响持久事件。 */
  function deltaTextOf(event: LiveAgentEvent): string | null {
    if (event.kind !== 'message.delta') return null
    if (typeof event.payload !== 'object' || event.payload === null) return null
    const text = (event.payload as { text?: unknown }).text
    return typeof text === 'string' ? text : null
  }

  /**
   * 同一轮内的增量合并到一条助手行：首个增量占用下一个 ordinal，
   * 后续增量在同一行上拼接。合并结果只是实时投影，持久 assistant.message 仍是事实来源。
   */
  function mergeMessageDelta(runId: string, text: string): void {
    const open = pendingTurns.get(runId)
    if (open) {
      open.text += text
      db.prepare('update agent_messages set content_json = ? where run_id = ? and ordinal = ?').run(
        toJson({ text: open.text }),
        runId,
        open.ordinal
      )
      return
    }
    const row = db
      .prepare('select coalesce(max(ordinal), 0) + 1 as ordinal from agent_messages where run_id = ?')
      .get(runId) as { ordinal: number }
    db.prepare(
      'insert into agent_messages (run_id, ordinal, role, content_json, created_at) values (?, ?, ?, ?, ?)'
    ).run(runId, row.ordinal, 'assistant', toJson({ text }), clock.now())
    pendingTurns.set(runId, { ordinal: row.ordinal, text })
  }

  function closeAssistantTurn(runId: string): void {
    pendingTurns.delete(runId)
  }

  function requireRunRow(id: string): RunRow {
    const row = db.prepare('select * from agent_runs where id = ?').get(id) as RunRow | undefined
    if (!row) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId: id })
    return row
  }

  async function createRun(record: NewAgentRunRecord): Promise<AgentRunRecord> {
    const insertSession = db.prepare(
      'insert or ignore into agent_sessions (id, created_at, updated_at) values (?, ?, ?)'
    )
    const insertRun = db.prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, parent_session_id, caused_by_run_id, depth, workflow_name,
        definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, null, null, ?, null)`
    )
    const write = db.transaction(() => {
      insertSession.run(record.sessionId, record.createdAt, record.createdAt)
      insertRun.run(
        record.id,
        record.sessionId,
        record.parentRunId,
        record.parentSessionId,
        record.causedByRunId ?? null,
        record.depth,
        record.workflowName ?? null,
        record.definitionId,
        record.definitionVersion,
        record.scope.kind,
        record.scope.id,
        record.inputHash,
        toJson({
          input: record.context,
          baseHashes: record.baseHashes,
          snapshotRef: record.snapshotRef ?? null
        }),
        record.provider?.connectionId ?? null,
        record.provider?.modelId ?? null,
        record.idempotencyKey,
        record.createdAt
      )
      db.prepare('update agent_sessions set updated_at = max(updated_at, ?) where id = ?').run(
        record.createdAt,
        record.sessionId
      )
    })
    write()
    return toRunRecord(requireRunRow(record.id))
  }

  async function getRun(id: string): Promise<AgentRunRecord | null> {
    const row = db.prepare('select * from agent_runs where id = ?').get(id) as RunRow | undefined
    return row ? toRunRecord(row) : null
  }

  async function findByIdempotencyKey(key: string): Promise<AgentRunRecord | null> {
    const row = db.prepare('select * from agent_runs where idempotency_key = ?').get(key) as
      | RunRow
      | undefined
    return row ? toRunRecord(row) : null
  }

  const insertScopedSession = db.prepare(
    `insert or ignore into agent_sessions
     (id, surface, scope_kind, scope_id, state_json, row_version, created_at, updated_at)
     values (?, ?, ?, ?, ?, 1, ?, ?)`
  )

  const readScopedSession = db.prepare(
    `select * from agent_sessions
     where surface = ? and scope_kind = ? and scope_id = ?`
  )

  async function createSession(
    record: NewAgentSessionRecord,
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }> {
    const state = agentSessionStateSchema.parse(record.state)
    const inserted = db
      .prepare(
        `insert or ignore into agent_sessions
         (id, surface, scope_kind, scope_id, title, title_source, state_json, row_version,
          created_at, updated_at, creation_key)
         values (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        record.id,
        record.surface,
        record.scope.kind,
        record.scope.id,
        record.title,
        record.titleSource,
        toJson(state),
        record.createdAt,
        record.createdAt,
        creationKey
      ).changes
    const row = db.prepare('select * from agent_sessions where creation_key = ?').get(creationKey) as
      | SessionRow
      | undefined
    if (!row) throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND')
    if (
      inserted !== 1 &&
      (row.surface !== record.surface ||
        row.scope_kind !== record.scope.kind ||
        row.scope_id !== record.scope.id)
    ) {
      throw new AgentRuntimeError('IDEMPOTENCY_KEY_REUSED')
    }
    return { session: toSession(row), created: inserted === 1 }
  }

  async function listSessions(filter: AgentSessionListFilter): Promise<AgentSessionSummary[]> {
    const cursor = filter.cursor?.split(':')
    const cursorUpdatedAt = cursor === undefined ? null : Number(cursor[0])
    const cursorId = cursor?.[1] ?? null
    const rows = db
      .prepare(
        `select * from agent_sessions s
         where s.surface = ? and s.scope_kind = ? and s.scope_id = ?
           and (? = 1 or s.archived_at is null)
           and exists (
             select 1 from agent_runs r
             join agent_events e on e.run_id = r.id
             where r.session_id = s.id and r.depth = 0
               and e.kind = 'user.message' and e.payload_json like '%"source":"input"%'
           )
           and (? is null or s.updated_at < ? or (s.updated_at = ? and s.id < ?))
         order by s.updated_at desc, s.id desc
         limit ?`
      )
      .all(
        filter.surface,
        filter.scope.kind,
        filter.scope.id,
        filter.includeArchived ? 1 : 0,
        cursorUpdatedAt,
        cursorUpdatedAt,
        cursorUpdatedAt,
        cursorId,
        filter.limit
      ) as SessionRow[]
    return rows.map((row) => {
      if (row.surface === null || row.scope_kind === null || row.scope_id === null) {
        throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'SESSION_SCOPE_MISSING' })
      }
      const latest = db
        .prepare(
          `select id, status from agent_runs
           where session_id = ? and depth = 0
           order by created_at desc, id desc limit 1`
        )
        .get(row.id) as { id: string; status: AgentRunStatus } | undefined
      const active = db
        .prepare(
          `select id from agent_runs
           where session_id = ? and depth = 0
             and status not in ('completed','failed','cancelled','unknown_outcome')
           order by created_at desc, id desc limit 1`
        )
        .get(row.id) as { id: string } | undefined
      return {
        id: row.id,
        surface: row.surface,
        scope: { kind: row.scope_kind, id: row.scope_id },
        title: row.title,
        titleSource: row.title_source,
        hasDraft: parseSessionState(row.state_json).draft.trim().length > 0,
        activeRunId: active?.id ?? null,
        lastRunStatus: latest?.status ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        archivedAt: row.archived_at
      }
    })
  }

  async function ensureSession(
    record: NewAgentSessionRecord
  ): Promise<{ session: AgentSessionRecord; created: boolean }> {
    const state = agentSessionStateSchema.parse(record.state)
    const created = db.transaction(() => {
      const inserted = insertScopedSession.run(
        record.id,
        record.surface,
        record.scope.kind,
        record.scope.id,
        toJson(state),
        record.createdAt,
        record.createdAt
      ).changes
      const row = readScopedSession.get(record.surface, record.scope.kind, record.scope.id) as
        | SessionRow
        | undefined
      if (!row) throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND')
      return { session: toSession(row), created: inserted === 1 }
    })
    return created()
  }

  async function updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord> {
    const parsed = agentSessionStateSchema.parse(state)
    const updated = db
      .prepare(
        `update agent_sessions
         set state_json = ?, title = coalesce(?, title),
             title_source = case when ? is null then title_source else 'manual' end,
             row_version = row_version + 1, updated_at = ?
         where id = ? and row_version = ?`
      )
      .run(toJson(parsed), title ?? null, title ?? null, clock.now(), id, expectedRowVersion).changes
    const row = db.prepare('select * from agent_sessions where id = ?').get(id) as SessionRow | undefined
    if (!row) throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: id })
    if (updated !== 1) {
      throw new AgentRuntimeError('ROW_VERSION_CONFLICT', {
        expected: expectedRowVersion,
        actual: row.row_version
      })
    }
    return toSession(row)
  }

  async function archiveSession(id: string, expectedRowVersion: number): Promise<void> {
    const updated = db
      .prepare(
        `update agent_sessions
         set archived_at = ?, row_version = row_version + 1, updated_at = ?
         where id = ? and row_version = ? and archived_at is null`
      )
      .run(clock.now(), clock.now(), id, expectedRowVersion).changes
    const row = db.prepare('select * from agent_sessions where id = ?').get(id) as SessionRow | undefined
    if (!row) throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: id })
    if (updated !== 1) {
      throw new AgentRuntimeError('ROW_VERSION_CONFLICT', {
        expected: expectedRowVersion,
        actual: row.row_version
      })
    }
  }

  async function getSessionMemory(sessionId: string): Promise<AgentSessionMemory | null> {
    const row = db.prepare('select * from agent_session_memory where session_id = ?').get(sessionId) as
      | SessionMemoryRow
      | undefined
    return row ? toSessionMemory(row) : null
  }

  async function commitSessionMemory(
    memory: AgentSessionMemory,
    expectedSourceHash: string
  ): Promise<AgentSessionMemory> {
    const parsed = agentSessionMemorySchema.parse(memory)
    const write = db.transaction(() => {
      const session = db.prepare('select id from agent_sessions where id = ?').get(parsed.sessionId) as
        | { id: string }
        | undefined
      if (!session) {
        throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: parsed.sessionId })
      }
      const current = db
        .prepare('select source_hash from agent_session_memory where session_id = ?')
        .get(parsed.sessionId) as { source_hash: string } | undefined
      const actualSourceHash = current?.source_hash ?? parsed.sourceHash
      if (actualSourceHash !== expectedSourceHash) {
        throw new AgentRuntimeError('SESSION_MEMORY_SOURCE_CHANGED', { sessionId: parsed.sessionId })
      }
      db.prepare(
        `insert into agent_session_memory
         (session_id, through_run_id, source_hash, summary_json, facts_json,
          summary_run_id, token_count, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(session_id) do update set
           through_run_id = excluded.through_run_id,
           source_hash = excluded.source_hash,
           summary_json = excluded.summary_json,
           facts_json = excluded.facts_json,
           summary_run_id = excluded.summary_run_id,
           token_count = excluded.token_count,
           updated_at = excluded.updated_at`
      ).run(
        parsed.sessionId,
        parsed.throughRunId,
        parsed.sourceHash,
        toJson({
          summary: parsed.summary,
          openQuestions: parsed.openQuestions,
          nextStep: parsed.nextStep
        }),
        toJson(parsed.facts),
        parsed.summaryRunId,
        parsed.tokenCount,
        parsed.createdAt,
        parsed.updatedAt
      )
      db.prepare('update agent_sessions set session_memory_failures = 0 where id = ?').run(parsed.sessionId)
    })
    write()
    return parsed
  }

  async function recordSessionImages(images: readonly AgentSessionImage[]): Promise<void> {
    const parsed = images.map((image) => agentSessionImageSchema.parse(image))
    const unique = [
      ...new Map(parsed.map((image) => [`${image.sessionId}:${image.assetId}`, image])).values()
    ]
    const write = db.transaction(() => {
      for (const image of unique) {
        const session = db.prepare('select id from agent_sessions where id = ?').get(image.sessionId) as
          | { id: string }
          | undefined
        if (!session) {
          throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: image.sessionId })
        }
        db.prepare(
          `insert or ignore into agent_session_images
           (session_id, asset_id, run_id, kind, description, layer_ids_json, created_at)
           values (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          image.sessionId,
          image.assetId,
          image.runId,
          image.kind,
          image.description,
          toJson(image.layerIds),
          image.createdAt
        )
      }
    })
    write()
  }

  async function listSessionImages(sessionId: string): Promise<AgentSessionImage[]> {
    const rows = db
      .prepare(
        `select * from agent_session_images
         where session_id = ?
         order by created_at asc, asset_id asc`
      )
      .all(sessionId) as SessionImageRow[]
    return rows.map(toSessionImage)
  }

  async function getSessionMemoryFailureCount(sessionId: string): Promise<number> {
    const row = db
      .prepare('select session_memory_failures from agent_sessions where id = ?')
      .get(sessionId) as { session_memory_failures: number } | undefined
    if (!row) throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId })
    return row.session_memory_failures
  }

  async function recordSessionMemoryFailure(sessionId: string, failureCount: number): Promise<void> {
    if (!Number.isInteger(failureCount) || failureCount < 0) {
      throw new AgentRuntimeError('REQUEST_INVALID', { field: 'failureCount' })
    }
    const updated = db
      .prepare('update agent_sessions set session_memory_failures = ? where id = ?')
      .run(failureCount, sessionId).changes
    if (updated !== 1) {
      throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId })
    }
  }

  async function getSession(sessionId: string): Promise<AgentSessionRecord | null> {
    const row = db.prepare('select * from agent_sessions where id = ?').get(sessionId) as
      | SessionRow
      | undefined
    return row ? toSession(row) : null
  }

  /** 会话内 run 按创建顺序返回；同刻创建用 id 兜底，多次查询次序保持一致。 */
  async function listSessionRuns(sessionId: string): Promise<AgentRunRecord[]> {
    const rows = db
      .prepare('select * from agent_runs where session_id = ? order by created_at asc, id asc')
      .all(sessionId) as RunRow[]
    return rows.map(toRunRecord)
  }

  /**
   * 会话内根 run 的事件按全局到达顺序返回：rowid 是跨 run 唯一可比的插入序，
   * seq 只在单个 run 内递增，不能当作会话级排序键。深度过滤保证即使子 run
   * 与父 run 共用会话，子级事件也不会混入父级历史。
   */
  async function listSessionEvents(sessionId: string): Promise<PersistedAgentEvent[]> {
    const rows = db
      .prepare(
        `select e.* from agent_events e
         inner join agent_runs r on r.id = e.run_id
         where r.session_id = ? and r.depth = 0
         order by e.rowid asc`
      )
      .all(sessionId) as EventRow[]
    return rows.map(toEvent)
  }

  /** id 作为同刻创建的稳定次序，保证同一批扫描的结果可复现。 */
  async function listNonTerminalRuns(): Promise<AgentRunRecord[]> {
    const placeholders = NON_TERMINAL_RUN_STATUSES.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `select * from agent_runs
         where status in (${placeholders})
         order by created_at asc, id asc`
      )
      .all(...NON_TERMINAL_RUN_STATUSES) as RunRow[]
    return rows.map(toRunRecord)
  }

  /** 直接子 run 按创建顺序返回；同刻创建用 id 兜底，多次查询次序保持一致。 */
  async function listChildRuns(parentRunId: string): Promise<AgentRunRecord[]> {
    const rows = db
      .prepare('select * from agent_runs where parent_run_id = ? order by created_at asc, id asc')
      .all(parentRunId) as RunRow[]
    return rows.map(toRunRecord)
  }

  async function appendChildResult(record: AgentChildResultRecord): Promise<void> {
    db.prepare(
      `insert into agent_child_results
       (id, workflow_run_id, child_run_id, definition_id, result_schema, result_hash, payload_json,
        novelty, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.workflowRunId,
      record.childRunId,
      record.definitionId,
      record.resultSchema,
      record.resultHash,
      toJson(record.payload),
      record.novelty,
      record.createdAt
    )
  }

  /**
   * 子结果表只追加不更新；created_at 由调用方提供且可以并列，
   * 到达次序只能由插入顺序（rowid）决定，证据判定按同一序列重放。
   */
  async function listChildResults(workflowRunId: string): Promise<AgentChildResultRecord[]> {
    const rows = db
      .prepare('select * from agent_child_results where workflow_run_id = ? order by rowid asc')
      .all(workflowRunId) as ChildResultRow[]
    return rows.map(toChildResult)
  }

  async function recordSkillBinding(record: AgentSkillBindingRecord): Promise<void> {
    db.prepare(
      `insert into agent_skill_bindings
       (id, run_id, skill_id, skill_version, skill_hash, status, created_at)
       values (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.runId,
      record.skillId,
      record.skillVersion,
      record.skillHash,
      record.status,
      record.createdAt
    )
  }

  /** created_at 由调用方提供且可能并列，id 作为第二排序键保证顺序稳定。 */
  async function listSkillBindings(runId: string): Promise<AgentSkillBindingRecord[]> {
    const rows = db
      .prepare(
        `select * from agent_skill_bindings
         where run_id = ?
         order by created_at asc, id asc`
      )
      .all(runId) as SkillBindingRow[]
    return rows.map(toSkillBinding)
  }

  /**
   * 转向与补充上下文在 API 成功前先落库。容量检查、终态检查和插入共用事务，
   * 避免并发投递绕过 16 条上限或给已结束 run 留下不可消费输入。
   */
  async function enqueueRunInput(record: AgentRunInputRecord): Promise<void> {
    const write = db.transaction(() => {
      const run = db.prepare('select status from agent_runs where id = ?').get(record.runId) as
        | { status: AgentRunStatus }
        | undefined
      if (!run) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId: record.runId })
      if (isTerminalRunStatus(run.status)) {
        throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
          runId: record.runId,
          status: run.status
        })
      }
      const queued = db
        .prepare("select count(*) as count from agent_run_inputs where run_id = ? and status <> 'consumed'")
        .get(record.runId) as { count: number }
      if (queued.count >= 16) {
        throw new AgentRuntimeError('AGENT_INBOX_FULL', { capacity: 16 })
      }
      db.prepare(
        `insert into agent_run_inputs
         (id, run_id, kind, text, status, created_at, claimed_at)
         values (?, ?, ?, ?, 'queued', ?, null)`
      ).run(record.id, record.runId, record.kind, record.text, record.createdAt)
    })
    write()
  }

  /** 单事务领取全部 queued 输入；仅一个持有 run 租约的循环能够消费。 */
  async function claimRunInputs(runId: string): Promise<AgentRunInputRecord[]> {
    const claim = db.transaction(() => {
      // 崩溃可能落在 user.message 已落库、consume 尚未执行的窗口。
      // 消息事件携带的 inputIds 是提交事实，重放前据此补齐 consumed 状态。
      const messageRows = db
        .prepare("select payload_json from agent_events where run_id = ? and kind = 'user.message'")
        .all(runId) as Array<{ payload_json: string }>
      const committed = new Set<string>()
      for (const row of messageRows) {
        try {
          const payload = JSON.parse(row.payload_json) as { inputIds?: unknown }
          if (Array.isArray(payload.inputIds)) {
            for (const id of payload.inputIds) if (typeof id === 'string') committed.add(id)
          }
        } catch {
          // 损坏 payload 由 replay 校验处理；输入恢复不能把无法核实的 id 当已消费。
        }
      }
      if (committed.size > 0) {
        const markConsumed = db.prepare(
          "update agent_run_inputs set status = 'consumed' where id = ? and run_id = ? and status <> 'consumed'"
        )
        for (const id of committed) markConsumed.run(id, runId)
      }
      const rows = db
        .prepare(
          "select * from agent_run_inputs where run_id = ? and status in ('queued','claimed') order by rowid asc"
        )
        .all(runId) as RunInputRow[]
      if (rows.length === 0) return []
      const update = db.prepare(
        "update agent_run_inputs set status = 'claimed', claimed_at = ? where id = ? and status = 'queued'"
      )
      const now = clock.now()
      for (const row of rows) update.run(now, row.id)
      return rows.map(toRunInput)
    })
    return claim()
  }

  async function consumeRunInputs(runId: string, inputIds: readonly string[]): Promise<void> {
    if (inputIds.length === 0) return
    const update = db.prepare(
      "update agent_run_inputs set status = 'consumed' where run_id = ? and id = ? and status <> 'consumed'"
    )
    const write = db.transaction(() => {
      for (const id of inputIds) update.run(runId, id)
    })
    write()
  }

  async function countQueuedRunInputs(runId: string): Promise<number> {
    const row = db
      .prepare("select count(*) as count from agent_run_inputs where run_id = ? and status <> 'consumed'")
      .get(runId) as { count: number }
    return row.count
  }

  /**
   * 租约获取是单条条件更新：无租约、租约已到期或持有者就是本进程时才命中。
   * 到期判断取存储的当前时钟，调用方传入的 expiresAt 只决定新租约何时失效。
   */
  async function acquireLease(id: string, ownerId: string, expiresAt: number): Promise<boolean> {
    const changes = db
      .prepare(
        `update agent_runs
         set lease_owner = ?, lease_expires_at = ?
         where id = ?
           and (lease_owner is null or lease_expires_at is null or lease_expires_at <= ? or lease_owner = ?)`
      )
      .run(ownerId, expiresAt, id, clock.now(), ownerId).changes
    return changes === 1
  }

  /**
   * 续约同时认 owner 与到期时间：租约转手后旧持有者不能延长自己的窗口，
   * 已经过期的持有者也不能“复活”租约，只能重新获取。
   */
  async function renewLease(id: string, ownerId: string, expiresAt: number): Promise<boolean> {
    const changes = db
      .prepare(
        `update agent_runs
         set lease_expires_at = ?
         where id = ? and lease_owner = ? and lease_expires_at > ?`
      )
      .run(expiresAt, id, ownerId, clock.now()).changes
    return changes === 1
  }

  /** 释放同样只认 owner：迟到的释放不能抹掉已经转交给新持有者的租约。 */
  async function releaseLease(id: string, ownerId: string): Promise<void> {
    db.prepare(
      `update agent_runs
       set lease_owner = null, lease_expires_at = null
       where id = ? and lease_owner = ?`
    ).run(id, ownerId)
  }

  async function updateRun(
    id: string,
    patch: {
      status?: AgentRunStatus
      output?: AgentOutput | null
      errorCode?: string | null
      finishedAt?: number | null
    }
  ): Promise<void> {
    const current = requireRunRow(id)
    if (
      patch.status !== undefined &&
      patch.status !== current.status &&
      !canTransition(current.status, patch.status)
    ) {
      throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', {
        runId: id,
        from: current.status,
        to: patch.status
      })
    }
    const outputJson =
      patch.output === undefined ? current.output_json : patch.output === null ? null : toJson(patch.output)
    db.prepare(
      `update agent_runs
       set status = ?, output_json = ?, error_code = ?, finished_at = ?
       where id = ?`
    ).run(
      patch.status ?? current.status,
      outputJson,
      patch.errorCode === undefined ? current.error_code : patch.errorCode,
      patch.finishedAt === undefined ? current.finished_at : patch.finishedAt,
      id
    )
    if (patch.status !== undefined && isTerminalRunStatus(patch.status)) {
      db.prepare('update agent_sessions set updated_at = max(updated_at, ?) where id = ?').run(
        clock.now(),
        current.session_id
      )
    }
    if (patch.status !== undefined && isTerminalRunStatus(patch.status)) closeAssistantTurn(id)
  }

  /**
   * 中断扫描的审计事件与终态在同一事务提交，并以扫描时的状态、事件尾作为 CAS 前提。
   * 竞争失败返回 false，事务内不留下孤儿事件。
   */
  async function commitInterruption(input: {
    runId: string
    expectedStatus: AgentRunStatus
    expectedLastSeq: number
    expectedLastHash: string | null
    event: PersistedAgentEvent
    status: 'unknown_outcome' | 'failed'
    errorCode: string
    finishedAt: number
  }): Promise<boolean> {
    const write = db.transaction(() => {
      const current = db.prepare('select status from agent_runs where id = ?').get(input.runId) as
        | { status: AgentRunStatus }
        | undefined
      if (
        !current ||
        current.status !== input.expectedStatus ||
        !canTransition(current.status, input.status)
      ) {
        return false
      }
      const last = db
        .prepare('select seq, event_hash from agent_events where run_id = ? order by seq desc limit 1')
        .get(input.runId) as { seq: number; event_hash: string } | undefined
      if (
        (last?.seq ?? 0) !== input.expectedLastSeq ||
        (last?.event_hash ?? null) !== input.expectedLastHash
      ) {
        return false
      }
      db.prepare(
        `insert into agent_events
         (run_id, seq, event_id, parent_run_id, schema_version, event_hash, kind, payload_json, emitted_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.event.runId,
        input.event.seq,
        input.event.eventId,
        input.event.parentRunId,
        input.event.schemaVersion,
        input.event.eventHash,
        input.event.kind,
        toJson(input.event.payload),
        input.event.emittedAt
      )
      const changes = db
        .prepare(
          `update agent_runs
           set status = ?, error_code = ?, finished_at = ?
           where id = ? and status = ?`
        )
        .run(input.status, input.errorCode, input.finishedAt, input.runId, input.expectedStatus).changes
      if (changes !== 1) throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', { runId: input.runId })
      closeAssistantTurn(input.runId)
      return true
    })
    const committed = write()
    if (committed) broadcast(input.runId, { kind: 'durable', event: input.event })
    return committed
  }

  async function appendDurable(event: PersistedAgentEvent): Promise<void> {
    db.prepare(
      `insert into agent_events
       (run_id, seq, event_id, parent_run_id, schema_version, event_hash, kind, payload_json, emitted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      event.runId,
      event.seq,
      event.eventId,
      event.parentRunId,
      event.schemaVersion,
      event.eventHash,
      event.kind,
      toJson(event.payload),
      event.emittedAt
    )
    if (ASSISTANT_TURN_BOUNDARIES.has(event.kind)) closeAssistantTurn(event.runId)
    broadcast(event.runId, { kind: 'durable', event })
  }

  async function readEvents(runId: string, afterSeq: number): Promise<PersistedAgentEvent[]> {
    const rows = db
      .prepare('select * from agent_events where run_id = ? and seq > ? order by seq asc')
      .all(runId, afterSeq) as EventRow[]
    return rows.map(toEvent)
  }

  /**
   * 压缩后的取回只关心一次调用：按 JSON 字段定位避免长 run 每次读取都扫描全部事件。
   * 同一 callId 只会有一个 tool.result，取最早一条。
   */
  async function findToolResult(runId: string, callId: string): Promise<unknown | null> {
    const row = db
      .prepare(
        `select payload_json from agent_events
         where run_id = ? and kind = 'tool.result'
           and json_extract(payload_json, '$.callId') = ?
         order by seq asc
         limit 1`
      )
      .get(runId, callId) as { payload_json: string } | undefined
    if (!row) return null
    try {
      const payload = JSON.parse(row.payload_json) as { result?: unknown }
      return 'result' in payload ? payload.result : null
    } catch {
      return null
    }
  }

  async function appendMessage(
    runId: string,
    message: { role: AgentMessage['role']; content: unknown }
  ): Promise<void> {
    const nextOrdinal = db.prepare(
      'select coalesce(max(ordinal), 0) + 1 as ordinal from agent_messages where run_id = ?'
    )
    const insert = db.prepare(
      'insert into agent_messages (run_id, ordinal, role, content_json, created_at) values (?, ?, ?, ?, ?)'
    )
    const write = db.transaction(() => {
      const row = nextOrdinal.get(runId) as { ordinal: number }
      insert.run(runId, row.ordinal, message.role, toJson(message.content), clock.now())
    })
    write()
  }

  async function listMessages(
    runId: string
  ): Promise<Array<{ role: AgentMessage['role']; content: unknown }>> {
    const rows = db
      .prepare('select role, content_json from agent_messages where run_id = ? order by ordinal asc')
      .all(runId) as MessageRow[]
    return rows.map((row) => ({
      role: row.role,
      content: JSON.parse(row.content_json) as unknown
    }))
  }

  async function recordToolCall(record: ToolCallRecord): Promise<void> {
    db.prepare(
      `insert into agent_tool_invocations
       (id, run_id, tool_id, tool_version, call_id, input_hash, output_hash, status, error_code,
        policy_rule, started_at, finished_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.runId,
      record.toolId,
      record.toolVersion,
      record.callId,
      record.inputHash,
      record.outputHash,
      record.status,
      record.errorCode,
      record.policyRule,
      record.startedAt,
      record.finishedAt
    )
  }

  async function updateToolCallStatus(
    id: string,
    status: ToolCallRecord['status'],
    patch: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number } = {}
  ): Promise<void> {
    const current = db
      .prepare('select status, output_hash, error_code, finished_at from agent_tool_invocations where id = ?')
      .get(id) as ToolInvocationRow | undefined
    if (!current || TERMINAL_TOOL_STATUSES.includes(current.status)) return
    db.prepare(
      `update agent_tool_invocations
       set status = ?, output_hash = ?, error_code = ?, finished_at = ?
       where id = ?`
    ).run(
      status,
      patch.outputHash === undefined ? current.output_hash : patch.outputHash,
      patch.errorCode === undefined ? current.error_code : patch.errorCode,
      patch.finishedAt === undefined ? current.finished_at : patch.finishedAt,
      id
    )
  }

  /** 按开始时间返回 run 的全部调用行；同一时刻开始的调用用 id 兜底，读取次序稳定。 */
  async function listToolCalls(runId: string): Promise<ToolCallRecord[]> {
    const rows = db
      .prepare('select * from agent_tool_invocations where run_id = ? order by started_at asc, id asc')
      .all(runId) as ToolCallRow[]
    return rows.map(toToolCall)
  }

  /** 策略拒绝不经过执行生命周期，落一行带规则与结束时间的终态记录。 */
  async function recordDeniedToolCall(record: ToolCallRecord): Promise<void> {
    db.prepare(
      `insert into agent_tool_invocations
       (id, run_id, tool_id, tool_version, call_id, input_hash, output_hash, status, error_code,
        policy_rule, started_at, finished_at)
       values (?, ?, ?, ?, ?, ?, null, 'denied', ?, ?, ?, ?)`
    ).run(
      record.id,
      record.runId,
      record.toolId,
      record.toolVersion,
      record.callId,
      record.inputHash,
      record.errorCode,
      record.policyRule,
      record.startedAt,
      record.finishedAt
    )
  }

  async function createApproval(record: PendingApproval): Promise<void> {
    db.prepare(
      `insert into agent_approvals
       (id, run_id, tool_call_record_id, tool_id, tool_call_id, status, requires_proof,
        input_hash, state_hash, content_hash, created_at, resolved_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.runId,
      record.toolCallRecordId,
      record.toolId,
      record.toolCallId,
      record.status,
      record.requiresProof ? 1 : 0,
      record.inputHash,
      record.stateHash,
      record.contentHash,
      record.createdAt,
      record.resolvedAt
    )
  }

  async function getApproval(id: string): Promise<PendingApproval | null> {
    const row = db.prepare('select * from agent_approvals where id = ?').get(id) as ApprovalRow | undefined
    return row ? toApproval(row) : null
  }

  /** proof 行插入语句与审批落定共用：事务内失败会连同审批更新一起回滚。 */
  function insertApprovalProof(record: ApprovalProofRecord): void {
    db.prepare(
      `insert into agent_approval_proofs
       (id, approval_id, tool_call_id, state_hash, content_hash, status, created_at, expires_at, consumed_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.approvalId,
      record.toolCallId,
      record.stateHash,
      record.contentHash,
      record.status,
      record.createdAt,
      record.expiresAt,
      record.consumedAt
    )
  }

  /**
   * 审批决定与 proof 铸造在同一事务：条件更新只命中 pending 行，
   * 并发决定、超时过期与中断拒绝最多一方生效，批准行不会留下孤儿 proof。
   */
  async function resolveApprovalWithProof(
    id: string,
    decision: 'approved' | 'denied',
    proof: ApprovalProofRecord | null
  ): Promise<ApprovalResolution> {
    const write = db.transaction((): ApprovalResolution => {
      const changes = db
        .prepare("update agent_approvals set status = ?, resolved_at = ? where id = ? and status = 'pending'")
        .run(decision, clock.now(), id).changes
      if (changes !== 1) {
        const row = db.prepare('select status from agent_approvals where id = ?').get(id) as
          | { status: PendingApproval['status'] }
          | undefined
        return { kind: 'not_pending', status: row?.status ?? null }
      }
      if (decision === 'approved' && proof !== null) insertApprovalProof(proof)
      return { kind: 'resolved' }
    })
    return write()
  }

  /** 兼容入口保持 pending-only：已决行不会被再次覆盖。 */
  async function resolveApproval(id: string, decision: 'approved' | 'denied' | 'expired'): Promise<void> {
    db.prepare(
      "update agent_approvals set status = ?, resolved_at = ? where id = ? and status = 'pending'"
    ).run(decision, clock.now(), id)
  }

  async function expireApproval(id: string): Promise<void> {
    db.prepare(
      "update agent_approvals set status = 'expired', resolved_at = ? where id = ? and status = 'pending'"
    ).run(clock.now(), id)
  }

  async function findPendingApproval(runId: string): Promise<PendingApproval | null> {
    const row = db
      .prepare(
        `select * from agent_approvals
         where run_id = ? and status = 'pending'
         order by created_at asc, id asc
         limit 1`
      )
      .get(runId) as ApprovalRow | undefined
    return row ? toApproval(row) : null
  }

  async function findPendingApprovalInTree(runId: string): Promise<PendingApproval | null> {
    const row = db
      .prepare(
        `with recursive tree(id) as (
           select id from agent_runs where id = ?
           union all
           select r.id from agent_runs r join tree t on r.parent_run_id = t.id
         )
         select a.* from agent_approvals a
         join tree t on a.run_id = t.id
         where a.status = 'pending'
         order by a.created_at asc, a.id asc
         limit 1`
      )
      .get(runId) as ApprovalRow | undefined
    return row ? toApproval(row) : null
  }

  async function createApprovalProof(record: ApprovalProofRecord): Promise<void> {
    insertApprovalProof(record)
  }

  async function findApprovalProof(id: string): Promise<ApprovalProofRecord | null> {
    const row = db.prepare('select * from agent_approval_proofs where id = ?').get(id) as
      | ApprovalProofRow
      | undefined
    return row ? toProof(row) : null
  }

  /** 落定事务保证每个审批最多一条 proof；按创建时间取首行用于对账。 */
  async function findApprovalProofByApproval(approvalId: string): Promise<ApprovalProofRecord | null> {
    const row = db
      .prepare(
        `select * from agent_approval_proofs
         where approval_id = ?
         order by created_at asc, id asc
         limit 1`
      )
      .get(approvalId) as ApprovalProofRow | undefined
    return row ? toProof(row) : null
  }

  /**
   * 消费是单条条件更新：状态、有效期与三项绑定同时满足才置为 consumed，
   * 竞争请求最多一个成功。失败后重读行区分已消费、过期与绑定不符。
   */
  async function consumeApprovalProof(id: string, bindings: ApprovalProofBindings): Promise<void> {
    const now = clock.now()
    const changes = db
      .prepare(
        `update agent_approval_proofs
         set status = 'consumed', consumed_at = ?
         where id = ? and status = 'minted' and expires_at > ?
           and tool_call_id = ? and state_hash = ? and content_hash = ?`
      )
      .run(now, id, now, bindings.toolCallId, bindings.stateHash, bindings.contentHash).changes
    if (changes === 1) return
    const row = db.prepare('select * from agent_approval_proofs where id = ?').get(id) as
      | ApprovalProofRow
      | undefined
    if (!row) throw new AgentRuntimeError('AGENT_APPROVAL_PROOF_INVALID', { proofId: id })
    if (row.status === 'consumed') {
      throw new AgentRuntimeError('AGENT_APPROVAL_PROOF_REUSED', { proofId: id })
    }
    if (row.status === 'expired' || row.expires_at <= now) {
      throw new AgentRuntimeError('AGENT_APPROVAL_EXPIRED', { proofId: id })
    }
    throw new AgentRuntimeError('AGENT_APPROVAL_SCOPE_MISMATCH', { proofId: id })
  }

  function appendLive(event: LiveAgentEvent): void {
    const text = deltaTextOf(event)
    if (text !== null) {
      try {
        mergeMessageDelta(event.runId, text)
      } catch {
        // 实时投影写入失败（未知 run、数据库错误）不能吞掉广播本身；
        // 持久 assistant.message 仍是事实来源，缺失的合并行不影响重放。
      }
    }
    broadcast(event.runId, { kind: 'live', event })
  }

  function publishStatus(runId: string, status: AgentRunStatus): void {
    const terminal = isTerminalRunStatus(status)
    if (terminal) closeAssistantTurn(runId)
    broadcast(runId, { kind: 'status', status }, terminal)
  }

  async function* subscribe(runId: string): AsyncGenerator<AgentStreamItem, void, void> {
    const queue = createSubscriberQueue()
    const existing = subscribers.get(runId)
    const set = existing ?? new Set<Subscriber>()
    if (!existing) subscribers.set(runId, set)
    const subscriber: Subscriber = { push: queue.push, end: queue.end }
    set.add(subscriber)
    try {
      yield* queue.iterator
    } finally {
      set.delete(subscriber)
      if (set.size === 0) subscribers.delete(runId)
      queue.end()
    }
  }

  return {
    ensureSession,
    createSession,
    listSessions,
    updateSession,
    archiveSession,
    getSessionMemory,
    commitSessionMemory,
    recordSessionImages,
    listSessionImages,
    getSessionMemoryFailureCount,
    recordSessionMemoryFailure,
    createRun,
    getRun,
    findByIdempotencyKey,
    getSession,
    listSessionRuns,
    listSessionEvents,
    listNonTerminalRuns,
    listChildRuns,
    appendChildResult,
    listChildResults,
    recordSkillBinding,
    listSkillBindings,
    enqueueRunInput,
    claimRunInputs,
    consumeRunInputs,
    countQueuedRunInputs,
    acquireLease,
    renewLease,
    releaseLease,
    updateRun,
    commitInterruption,
    appendEvent: appendDurable,
    appendDurable,
    readEvents,
    findToolResult,
    appendMessage,
    listMessages,
    recordToolCall,
    updateToolCallStatus,
    listToolCalls,
    recordDeniedToolCall,
    createApproval,
    getApproval,
    resolveApprovalWithProof,
    resolveApproval,
    expireApproval,
    findPendingApproval,
    findPendingApprovalInTree,
    createApprovalProof,
    findApprovalProof,
    findApprovalProofByApproval,
    consumeApprovalProof,
    appendLive,
    publishStatus,
    subscribe
  }
}
