export { recoverToolExposure } from './tool-exposure'
import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import {
  serializableMessages,
  type AgentImagePart,
  type AgentMessage,
  type ProviderResponseFormat,
  type ProviderToolCall
} from '../loop/messages'
import { type PersistedAgentEvent } from '../events/types'
import { chainEventHash } from '../events/emitter'
import { contextSummaryMessageText, summaryMessageHash } from '../context/summary'
import { applyCompaction, compactedAssistantText } from '../persistence/compaction'

// 媒体类型白名单与 AgentImagePart 的联合类型重复；联合类型在运行时不可枚举，校验集中在此。
const IMAGE_MIME_TYPES: readonly AgentImagePart['mimeType'][] = ['image/png', 'image/jpeg', 'image/webp']

interface ReplayRequest {
  connectionId: string
  modelId: string
  maxTokens: number
  responseFormat: ProviderResponseFormat | null
  systemHash: string
  systemPromptVersion?: string
  contextHash: string
  outputContractHash?: string
  toolNames?: string[]
  toolCatalogHash?: string
}

interface ReplayState {
  messages: AgentMessage[]
  /** 最近一条 assistant 消息尚未收到结果的调用；结果只能消费这里的 callId。 */
  outstandingCalls: Set<string>
  /** 最近一条 user 消息的投影 hash；下一条 assistant 请求必须引用同一份上下文。 */
  lastUserContextHash: string | null
  lastToolNames: string[] | null
  toolCatalogHash: string | null
  /** 会话前缀的条数；压缩只作用于本事件流追加的消息。 */
  prefixLength: number
  /** 本事件流内每条 tool.result 的 seq；压缩事件按它核对被折叠结果的定位。 */
  toolResultSeqs: Map<string, number>
  /** 本事件流内 assistant.message 的 seq → 消息对象；assistant 压缩按它定位。 */
  assistantBySeq: Map<number, AgentMessage>
  /** 与 messages 等长的来源 seq；会话前缀为 null，摘要事件按来源 seq 定位被替换消息。 */
  origins: Array<number | null>
}

function fail(reason: string, seq: number, details: Record<string, unknown> = {}): never {
  throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason, seq, ...details })
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function stringOf(record: Record<string, unknown>, key: string, seq: number): string {
  const value = record[key]
  if (typeof value !== 'string') fail('FIELD_INVALID', seq, { field: key })
  return value
}

/** seq 由存储层单调分配；出现回退说明事件被重排或混入了其他 run 的记录。 */
function orderedEvents(events: PersistedAgentEvent[]): PersistedAgentEvent[] {
  let previous = 0
  for (const event of events) {
    if (!Number.isInteger(event.seq) || event.seq <= previous) fail('SEQ_ORDER_INVALID', event.seq)
    previous = event.seq
  }
  return events
}

/**
 * seq 与链式 hash 共同保证事件流不可裁剪：seq 必须从 1 连续递增，每条 hash 必须等于前一条 hash
 * 与自身信封的复算值。删除、重排或改写任一事件都会留下缺口或不符的 hash；返回首个可疑事件的
 * seq。空流来自尚未产生事件的新 run，视为通过。
 */
export function verifyEventChain(events: PersistedAgentEvent[]): { ok: true } | { ok: false; seq: number } {
  let previousSeq = 0
  let previousHash: string | null = null
  for (const event of events) {
    if (event.seq !== previousSeq + 1) return { ok: false, seq: event.seq }
    const { eventHash, ...draft } = event
    if (chainEventHash(previousHash, draft) !== eventHash) return { ok: false, seq: event.seq }
    previousSeq = event.seq
    previousHash = eventHash
  }
  return { ok: true }
}

function isImageMimeType(value: string): value is AgentImagePart['mimeType'] {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(value)
}

/** 事件只保留资产引用；图片字节在恢复时按 assetId 重新解析，这里用空 Buffer 占位。 */
function imagePartsOf(value: unknown, seq: number): AgentImagePart[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail('IMAGE_REFERENCE_INVALID', seq)
  return value.map((entry) => {
    const image = recordOf(entry)
    if (!image) fail('IMAGE_REFERENCE_INVALID', seq)
    const mimeType = stringOf(image, 'mimeType', seq)
    if (!isImageMimeType(mimeType)) fail('IMAGE_REFERENCE_INVALID', seq, { mimeType })
    return {
      assetId: stringOf(image, 'assetId', seq),
      mimeType,
      hash: stringOf(image, 'hash', seq),
      data: Buffer.alloc(0)
    }
  })
}

function userMessageOf(payload: unknown, seq: number): { message: AgentMessage; contextHash: string } {
  const body = recordOf(payload)
  if (!body) fail('MESSAGE_INVALID', seq, { kind: 'user.message' })
  const message = recordOf(body.message)
  if (!message) fail('MESSAGE_INVALID', seq, { kind: 'user.message' })
  const contextHash = stringOf(body, 'contextHash', seq)
  const text = stringOf(message, 'text', seq)
  const images = imagePartsOf(message.images, seq)
  const contextOnly = body.contextOnly === true
  const retainedText = body.retainedText === undefined ? undefined : stringOf(body, 'retainedText', seq)
  return {
    message: {
      role: 'user',
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(contextOnly ? { contextOnly: true as const } : {}),
      ...(retainedText === undefined ? {} : { retainedText })
    },
    contextHash
  }
}

function toolCallsOf(value: unknown, seq: number): ProviderToolCall[] {
  if (!Array.isArray(value)) fail('TOOL_CALL_INVALID', seq)
  return value.map((entry) => {
    const call = recordOf(entry)
    if (!call) fail('TOOL_CALL_INVALID', seq)
    return {
      id: stringOf(call, 'id', seq),
      name: stringOf(call, 'name', seq),
      argumentsJson: stringOf(call, 'argumentsJson', seq)
    }
  })
}

function assistantOf(
  payload: unknown,
  seq: number
): { message: AgentMessage; toolCalls: ProviderToolCall[] } {
  const body = recordOf(payload)
  if (!body) fail('MESSAGE_INVALID', seq, { kind: 'assistant.message' })
  const text = stringOf(body, 'text', seq)
  const toolCalls = toolCallsOf(body.toolCalls, seq)
  return {
    message: toolCalls.length > 0 ? { role: 'assistant', text, toolCalls } : { role: 'assistant', text },
    toolCalls
  }
}

/**
 * 工具结果按原样 JSON.stringify；键序依赖事件存储的 JSON 往返保持稳定。引入规范化结果编码前，
 * 重放与实时写入必须使用同一条序列化路径。
 */
function serializeResult(value: unknown, seq: number, callId: string): string {
  try {
    const text = JSON.stringify(value)
    if (typeof text === 'string') return text
  } catch {
    // 非 JSON 的宿主对象与 undefined 一样无法还原成消息文本
  }
  return fail('TOOL_RESULT_INVALID', seq, { callId })
}

function toolResultOf(payload: unknown, seq: number, state: ReplayState): AgentMessage {
  const body = recordOf(payload)
  if (!body) fail('TOOL_RESULT_INVALID', seq)
  const callId = stringOf(body, 'callId', seq)
  if (!('result' in body)) fail('TOOL_RESULT_INVALID', seq, { callId })
  if (!state.outstandingCalls.has(callId)) fail('TOOL_RESULT_UNMATCHED', seq, { callId })
  state.outstandingCalls.delete(callId)
  state.toolResultSeqs.set(callId, seq)
  const text = serializeResult(body.result, seq, callId)
  return { role: 'tool', toolCallId: callId, text }
}

/** 一条新的 user/assistant 消息意味着上一批工具调用已经结束；仍有未回填结果说明事件流被裁剪。 */
function assertNoOutstandingCalls(state: ReplayState, seq: number): void {
  if (state.outstandingCalls.size === 0) return
  fail('TOOL_RESULTS_MISSING', seq, { calls: [...state.outstandingCalls] })
}

/**
 * 压缩事件的可重放性由 replacedCallIds 决定：列出的调用必须是本事件流里见过的工具结果，
 * 且区间要与它们实际落库的 seq 对应。未知 callId 只忽略替换，不推断内容；但只要还有
 * 已知调用，区间就必须等于已知 seq 的最小/最大值——换入未知 id 不能成为放宽定位的手段。
 * 压缩只能引用已经出现的工具结果，指向自身或未来的区间说明事件被改写。
 */
function compactionOf(payload: unknown, seq: number, state: ReplayState): string[] {
  const body = recordOf(payload)
  if (!body) fail('COMPACTION_INVALID', seq)
  const fromSeq = body.fromSeq
  const toSeq = body.toSeq
  if (typeof fromSeq !== 'number' || !Number.isInteger(fromSeq) || fromSeq < 1) {
    fail('COMPACTION_INVALID', seq, { field: 'fromSeq' })
  }
  if (typeof toSeq !== 'number' || !Number.isInteger(toSeq) || toSeq < fromSeq) {
    fail('COMPACTION_INVALID', seq, { field: 'toSeq' })
  }
  if (toSeq >= seq) fail('COMPACTION_INVALID', seq, { field: 'toSeq' })
  const replacedCallIds = body.replacedCallIds
  if (!Array.isArray(replacedCallIds) || replacedCallIds.length === 0) {
    fail('COMPACTION_INVALID', seq, { field: 'replacedCallIds' })
  }
  if (replacedCallIds.some((callId) => typeof callId !== 'string' || callId.length === 0)) {
    fail('COMPACTION_INVALID', seq, { field: 'replacedCallIds' })
  }
  const callIds = replacedCallIds as string[]
  if (new Set(callIds).size !== callIds.length) {
    fail('COMPACTION_INVALID', seq, { field: 'replacedCallIds' })
  }
  if (body.replacedToolResults !== callIds.length) {
    fail('COMPACTION_INVALID', seq, { field: 'replacedToolResults' })
  }
  let recordedMin = Number.POSITIVE_INFINITY
  let recordedMax = Number.NEGATIVE_INFINITY
  let recordedCount = 0
  for (const callId of callIds) {
    const value = state.toolResultSeqs.get(callId)
    if (value === undefined) continue
    if (value < fromSeq || value > toSeq) fail('COMPACTION_INVALID', seq, { field: 'fromSeq' })
    recordedMin = Math.min(recordedMin, value)
    recordedMax = Math.max(recordedMax, value)
    recordedCount += 1
  }
  if (recordedCount > 0 && (recordedMin !== fromSeq || recordedMax !== toSeq)) {
    fail('COMPACTION_INVALID', seq, { field: 'toSeq' })
  }
  return callIds
}

function stringArrayOf(value: unknown, seq: number): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    fail('FIELD_INVALID', seq, { field: 'toolNames' })
  return value as string[]
}

function readRequest(value: unknown, seq: number): ReplayRequest {
  const body = recordOf(value)
  if (!body) fail('REQUEST_INVALID', seq)
  const maxTokens = body.maxTokens
  if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens)) {
    fail('REQUEST_INVALID', seq, { field: 'maxTokens' })
  }
  const responseFormat = body.responseFormat
  let parsedResponseFormat: ProviderResponseFormat | null
  if (responseFormat === 'json' || responseFormat === null) {
    parsedResponseFormat = responseFormat
  } else {
    fail('REQUEST_INVALID', seq, { field: 'responseFormat' })
  }
  return {
    ...(body.toolNames === undefined ? {} : { toolNames: stringArrayOf(body.toolNames, seq) }),
    ...(body.toolCatalogHash === undefined
      ? {}
      : { toolCatalogHash: stringOf(body, 'toolCatalogHash', seq) }),
    connectionId: stringOf(body, 'connectionId', seq),
    modelId: stringOf(body, 'modelId', seq),
    maxTokens,
    responseFormat: parsedResponseFormat,
    systemHash: stringOf(body, 'systemHash', seq),
    ...(body.systemPromptVersion === undefined
      ? {}
      : { systemPromptVersion: stringOf(body, 'systemPromptVersion', seq) }),
    contextHash: stringOf(body, 'contextHash', seq),
    ...(body.outputContractHash === undefined
      ? {}
      : { outputContractHash: stringOf(body, 'outputContractHash', seq) })
  }
}

function compactContextOnlyMessages(state: ReplayState): void {
  const messages: AgentMessage[] = []
  const origins: Array<number | null> = []
  for (const [index, message] of state.messages.entries()) {
    const origin = state.origins[index] ?? null
    if (!message.contextOnly) {
      messages.push(message)
      origins.push(origin)
      continue
    }
    if (message.retainedText === undefined) continue
    messages.push({ role: 'user', text: message.retainedText })
    origins.push(origin)
  }
  state.messages = messages
  state.origins = origins
}

const SUMMARY_ROLES: readonly string[] = ['user', 'assistant', 'tool']

function summaryRoleOf(value: unknown, seq: number): 'user' | 'assistant' | 'tool' {
  if (typeof value !== 'string' || !SUMMARY_ROLES.includes(value)) {
    fail('COMPACTION_INVALID', seq, { field: 'role' })
  }
  return value as 'user' | 'assistant' | 'tool'
}

function summaryMessageSummariesOf(
  value: unknown,
  seq: number
): Array<{ role: 'user' | 'assistant' | 'tool'; summary: string }> {
  if (!Array.isArray(value) || value.length === 0) {
    fail('COMPACTION_INVALID', seq, { field: 'messageSummaries' })
  }
  return value.map((entry) => {
    const body = recordOf(entry)
    if (!body) fail('COMPACTION_INVALID', seq, { field: 'messageSummaries' })
    const summary = stringOf(body, 'summary', seq)
    if (summary.trim().length === 0) fail('COMPACTION_INVALID', seq, { field: 'messageSummaries' })
    return { role: summaryRoleOf(body.role, seq), summary }
  })
}

type SummaryRole = 'user' | 'assistant' | 'tool'

interface ReplacedEntry {
  seq: number
  role: SummaryRole
  hash: string
}

function originIndexesOf(state: ReplayState, seq: number): Map<number, number> {
  if (state.origins.length !== state.messages.length) fail('COMPACTION_INVALID', seq, { field: 'origins' })
  const index = new Map<number, number>()
  for (const [position, origin] of state.origins.entries()) {
    if (origin !== null) index.set(origin, position)
  }
  return index
}

function replacedEntryOf(
  item: unknown,
  seq: number,
  originIndex: ReadonlyMap<number, number>,
  state: ReplayState,
  seen: Set<number>
): ReplacedEntry {
  const record = recordOf(item)
  if (!record) fail('COMPACTION_INVALID', seq, { field: 'replaced' })
  const itemSeq = record.seq
  if (typeof itemSeq !== 'number' || !Number.isInteger(itemSeq) || itemSeq < 1 || itemSeq >= seq) {
    fail('COMPACTION_INVALID', seq, { field: 'replaced' })
  }
  if (seen.has(itemSeq)) fail('COMPACTION_INVALID', seq, { field: 'replaced' })
  seen.add(itemSeq)
  const role = summaryRoleOf(record.role, seq)
  const hash = stringOf(record, 'hash', seq)
  const index = originIndex.get(itemSeq)
  if (index === undefined) fail('COMPACTION_INVALID', seq, { field: 'replaced' })
  const message = state.messages[index]!
  if (message.role !== role || summaryMessageHash(message) !== hash) {
    fail('COMPACTION_INVALID', seq, { field: 'hash' })
  }
  return { seq: itemSeq, role, hash }
}

function replacedEntriesOf(
  raw: unknown,
  seq: number,
  originIndex: ReadonlyMap<number, number>,
  state: ReplayState
): ReplacedEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('COMPACTION_INVALID', seq, { field: 'replaced' })
  }
  const seen = new Set<number>()
  return raw.map((item) => replacedEntryOf(item, seq, originIndex, state, seen))
}

function ensureOrderedIndexes(
  entries: readonly ReplacedEntry[],
  originIndex: ReadonlyMap<number, number>,
  seq: number
): number[] {
  const indexes = entries.map((entry) => originIndex.get(entry.seq)!)
  for (let index = 1; index < indexes.length; index += 1) {
    if (indexes[index]! <= indexes[index - 1]!) fail('COMPACTION_INVALID', seq, { field: 'replaced' })
  }
  return indexes
}

function validateSummaryRange(
  body: Record<string, unknown>,
  entries: readonly ReplacedEntry[],
  seq: number
): void {
  const fromSeq = body.fromSeq
  const toSeq = body.toSeq
  if (typeof fromSeq !== 'number' || !Number.isInteger(fromSeq) || fromSeq < 1) {
    fail('COMPACTION_INVALID', seq, { field: 'fromSeq' })
  }
  if (typeof toSeq !== 'number' || !Number.isInteger(toSeq) || toSeq < fromSeq || toSeq >= seq) {
    fail('COMPACTION_INVALID', seq, { field: 'toSeq' })
  }
  const seqs = entries.map((entry) => entry.seq)
  if (fromSeq !== Math.min(...seqs) || toSeq !== Math.max(...seqs)) {
    fail('COMPACTION_INVALID', seq, { field: 'toSeq' })
  }
}

function summaryCompactionOf(
  payload: unknown,
  seq: number,
  state: ReplayState
): {
  summary: string
  messageSummaries: Array<{ role: 'user' | 'assistant' | 'tool'; summary: string }>
  start: number
  end: number
  removedOrigins: Array<number | null>
} {
  const body = recordOf(payload)
  if (!body) fail('COMPACTION_INVALID', seq)
  const summary = stringOf(body, 'summary', seq)
  if (summary.trim().length === 0) fail('COMPACTION_INVALID', seq, { field: 'summary' })
  const messageSummaries = summaryMessageSummariesOf(body.messageSummaries, seq)
  const sourceHash = stringOf(body, 'sourceHash', seq)
  const originIndex = originIndexesOf(state, seq)
  const entries = replacedEntriesOf(body.replaced, seq, originIndex, state)
  if (hashCanonical(entries) !== sourceHash) fail('COMPACTION_INVALID', seq, { field: 'sourceHash' })
  const indexes = ensureOrderedIndexes(entries, originIndex, seq)
  validateSummaryRange(body, entries, seq)
  const start = indexes[0]!
  const end = indexes.at(-1)!
  return {
    summary,
    messageSummaries,
    start,
    end,
    removedOrigins: state.origins.slice(start, end + 1)
  }
}

function applySummaryCompaction(payload: unknown, seq: number, state: ReplayState): void {
  const plan = summaryCompactionOf(payload, seq, state)
  const removedAssistant = new Set<number>()
  for (const origin of plan.removedOrigins) {
    if (origin !== null && state.assistantBySeq.has(origin)) removedAssistant.add(origin)
  }
  for (const origin of removedAssistant) state.assistantBySeq.delete(origin)
  const summaryMessage: AgentMessage = {
    role: 'user',
    text: contextSummaryMessageText(plan.summary, plan.messageSummaries)
  }
  state.messages = [
    ...state.messages.slice(0, plan.start),
    summaryMessage,
    ...state.messages.slice(plan.end + 1)
  ]
  state.origins = [...state.origins.slice(0, plan.start), seq, ...state.origins.slice(plan.end + 1)]
}

function appendEvent(state: ReplayState, event: PersistedAgentEvent): void {
  if (event.kind === 'user.message') {
    assertNoOutstandingCalls(state, event.seq)
    compactContextOnlyMessages(state)
    const user = userMessageOf(event.payload, event.seq)
    state.messages.push(user.message)
    state.origins.push(event.seq)
    state.lastUserContextHash = user.contextHash
    const payload = recordOf(event.payload)
    if (payload?.toolCatalog !== undefined) state.toolCatalogHash = hashCanonical(payload.toolCatalog)
    state.lastToolNames =
      payload?.toolNames === undefined ? null : stringArrayOf(payload.toolNames, event.seq)
    return
  }
  if (event.kind === 'assistant.message') {
    assertNoOutstandingCalls(state, event.seq)
    const assistant = assistantOf(event.payload, event.seq)
    state.messages.push(assistant.message)
    state.origins.push(event.seq)
    state.assistantBySeq.set(event.seq, assistant.message)
    state.outstandingCalls = new Set(assistant.toolCalls.map((call) => call.id))
    return
  }
  if (event.kind === 'tool.result') {
    state.messages.push(toolResultOf(event.payload, event.seq, state))
    state.origins.push(event.seq)
    return
  }
  if (event.kind === 'context.compacted') {
    // 在事件出现的位置折叠，后续 assistant 请求 hash 才能按同一份压缩历史复算。
    const callIds = compactionOf(event.payload, event.seq, state)
    applyCompaction(state.messages, callIds, state.prefixLength)
    return
  }
  if (event.kind === 'context.assistant_compacted') {
    for (const seq of assistantCompactionOf(event.payload, event.seq, state)) {
      const message = state.assistantBySeq.get(seq)
      if (message) message.text = compactedAssistantText()
    }
    return
  }
  if (event.kind === 'context.summarized') {
    applySummaryCompaction(event.payload, event.seq, state)
  }
}

/** assistant 压缩事件只接受已知、唯一且早于自身的 assistant.message seq。 */
function assistantCompactionOf(payload: unknown, seq: number, state: ReplayState): number[] {
  const body = recordOf(payload)
  if (!body) fail('COMPACTION_INVALID', seq)
  const raw = body.replacedAssistantSeqs
  if (!Array.isArray(raw) || raw.length === 0) {
    fail('COMPACTION_INVALID', seq, { field: 'replacedAssistantSeqs' })
  }
  const seen = new Set<number>()
  const seqs: number[] = []
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value >= seq) {
      fail('COMPACTION_INVALID', seq, { field: 'replacedAssistantSeqs' })
    }
    if (seen.has(value) || !state.assistantBySeq.has(value)) {
      fail('COMPACTION_INVALID', seq, { field: 'replacedAssistantSeqs' })
    }
    seen.add(value)
    seqs.push(value)
  }
  return seqs
}

function replayStateOf(initialHistory: AgentMessage[]): ReplayState {
  return {
    messages: [...initialHistory],
    outstandingCalls: new Set(),
    lastUserContextHash: null,
    lastToolNames: null,
    toolCatalogHash: null,
    prefixLength: initialHistory.length,
    toolResultSeqs: new Map(),
    assistantBySeq: new Map(),
    origins: initialHistory.map(() => null)
  }
}

/**
 * 模型可见历史只由三类消息事件构成；审计与控制事件不参与重建。
 * initialHistory 是来自同一会话先前 run 的前缀：它先于本 run 的事件出现在消息序列里，
 * 但不参与本 run 的 seq 排序与未闭合调用检查——那些约束只约束单一事件流。
 */
export function rebuildHistory(
  events: PersistedAgentEvent[],
  initialHistory: AgentMessage[] = []
): AgentMessage[] {
  const state = replayStateOf(initialHistory)
  const ordered = orderedEvents(events)
  for (const event of ordered) appendEvent(state, event)
  if (state.outstandingCalls.size > 0) {
    fail('TOOL_RESULTS_MISSING', ordered.at(-1)?.seq ?? 0, { calls: [...state.outstandingCalls] })
  }
  return state.messages
}

/** 跨 run 保留的装配内容上限：足够承载任务意图，远小于投影与输出契约的完整体积。 */
const RETAINED_CONTEXT_CHARS = 1_000

/**
 * 装配消息里输出契约之后的内容属于产生它的 run，不跨 run 复用；契约文本按固定节头剥离。
 * 投影可能自带上限内的实际内容，因此只截断而不整条丢弃。
 */
function retainedContextOf(message: AgentMessage): string {
  const withoutContract = message.text.split('\n## output-contract')[0] ?? ''
  const trimmed = withoutContract.trim()
  return trimmed.length > RETAINED_CONTEXT_CHARS ? trimmed.slice(0, RETAINED_CONTEXT_CHARS) : trimmed
}

/**
 * 跨 run 的 Session 历史只保留一次有界上下文：装配全文（投影、Skill 清单与输出契约）
 * 属于产生它的 run，不能固化进下一 run 的历史。最后一条装配消息降级为用户转向、
 * 补充上下文或投影的有界摘录，图片只保留可检索的引用，其余装配消息整条丢弃；
 * 非装配消息按原样保留。引用在下游会话投影中会转换成 imageRef 文本。
 */
export function materializeSessionHistory(messages: readonly AgentMessage[]): AgentMessage[] {
  let lastContextOnly = -1
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.contextOnly) lastContextOnly = index
  }
  return messages.flatMap((message, index) => {
    if (!message.contextOnly) return [message]
    if (index !== lastContextOnly) return []
    const retainedText = message.retainedText?.trim() ?? retainedContextOf(message)
    if (retainedText.length === 0) return []
    return [
      {
        role: 'user' as const,
        text: retainedText,
        ...(message.images && message.images.length > 0 ? { images: message.images } : {})
      }
    ]
  })
}

/**
 * 每次请求的 hash 覆盖非 system 消息、请求参数（含 system 与投影承诺）与工具 schema hash；
 * system 提示词本身不进入事件流，恢复时由 `verifySystemPrompt` 用当前定义复算比对。返回第一条
 * hash 不符的 assistant 事件 seq。没有任何对话事件的事件流（tool_workflow）没有可重放的请求。
 * initialHistory 是会话前缀：记录请求时它同样在模型可见历史里，复算必须带上，
 * 否则跨 run 会话的每条 assistant 事件都会被误判为篡改。
 */
/** 没有对话事件时仍拒绝损坏的压缩载荷；审计与恢复不能静默接受被改写的事件。 */
function validateCompactionEvents(events: PersistedAgentEvent[], initialHistory: AgentMessage[]): void {
  const state = replayStateOf(initialHistory)
  for (const event of orderedEvents(events)) {
    if (event.kind === 'context.compacted') compactionOf(event.payload, event.seq, state)
    if (event.kind === 'context.summarized') summaryCompactionOf(event.payload, event.seq, state)
  }
}

function requestMatchesContext(state: ReplayState, request: ReplayRequest): boolean {
  return (
    state.lastUserContextHash !== null &&
    request.contextHash === state.lastUserContextHash &&
    (request.toolNames === undefined ||
      hashCanonical(request.toolNames) === hashCanonical(state.lastToolNames)) &&
    (request.toolCatalogHash === undefined || request.toolCatalogHash === state.toolCatalogHash)
  )
}

export function verifyReplay(
  events: PersistedAgentEvent[],
  initialHistory: AgentMessage[] = []
): { ok: true } | { ok: false; seq: number } {
  const carriesConversation = events.some(
    (event) => event.kind === 'user.message' || event.kind === 'assistant.message'
  )
  if (!carriesConversation) {
    validateCompactionEvents(events, initialHistory)
    return { ok: true }
  }
  const state = replayStateOf(initialHistory)
  for (const event of orderedEvents(events)) {
    if (event.kind !== 'assistant.message') {
      appendEvent(state, event)
      continue
    }
    assertNoOutstandingCalls(state, event.seq)
    const body = recordOf(event.payload)
    if (!body) fail('MESSAGE_INVALID', event.seq, { kind: 'assistant.message' })
    const assistant = assistantOf(event.payload, event.seq)
    const request = readRequest(body.request, event.seq)
    // 投影承诺必须与紧邻的 user 事件一致：两者是同一份装配结果的两种持久记录。
    if (!requestMatchesContext(state, request)) return { ok: false, seq: event.seq }
    const requestHash = stringOf(body, 'requestHash', event.seq)
    const toolSchemaHash = stringOf(body, 'toolSchemaHash', event.seq)
    const recomputed = hashCanonical({
      ...request,
      messages: serializableMessages(state.messages),
      toolSchemaHash
    })
    if (recomputed !== requestHash) return { ok: false, seq: event.seq }
    state.messages.push(assistant.message)
    state.origins.push(event.seq)
    state.outstandingCalls = new Set(assistant.toolCalls.map((call) => call.id))
  }
  return { ok: true }
}

/**
 * 系统提示词恢复校验：显式版本变更声明变更为兼容改动，恢复继续；同版本或未携带版本的旧事件
 * 按 hash 核对，hash 不符说明定义被静默改写，按事件损坏判定。没有 assistant 请求记录视为通过。
 */
export function verifySystemPrompt(
  events: PersistedAgentEvent[],
  systemPrompt: string,
  systemPromptVersion?: string
): 'ok' | 'version_changed' | 'system_changed' {
  let recordedVersion: string | undefined
  let recordedHash: string | null = null
  for (const event of events) {
    if (event.kind !== 'assistant.message') continue
    const body = recordOf(event.payload)
    if (!body) fail('MESSAGE_INVALID', event.seq, { kind: 'assistant.message' })
    const request = recordOf(body.request)
    if (!request) fail('REQUEST_INVALID', event.seq)
    recordedHash = stringOf(request, 'systemHash', event.seq)
    recordedVersion =
      request.systemPromptVersion === undefined
        ? undefined
        : stringOf(request, 'systemPromptVersion', event.seq)
  }
  if (recordedHash === null) return 'ok'
  if (recordedVersion !== undefined && systemPromptVersion !== undefined) {
    return recordedVersion === systemPromptVersion
      ? hashMatches(recordedHash, systemPrompt)
      : 'version_changed'
  }
  // 未携带版本的旧事件与未声明版本的当前定义没有可比较的版本，只能按 hash 判定。
  return hashMatches(recordedHash, systemPrompt)
}

function hashMatches(recordedHash: string, systemPrompt: string): 'ok' | 'system_changed' {
  return recordedHash === hashCanonical(systemPrompt) ? 'ok' : 'system_changed'
}
