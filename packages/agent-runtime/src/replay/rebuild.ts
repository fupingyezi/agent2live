import { hashCanonical } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  serializableMessages,
  type AgentImagePart,
  type AgentMessage,
  type PersistedAgentEvent,
  type ProviderToolCall
} from '../contracts'

const IMAGE_MIME_TYPES: readonly AgentImagePart['mimeType'][] = ['image/png', 'image/jpeg', 'image/webp']

interface ReplayRequest {
  connectionId: string
  modelId: string
  maxTokens: number
  responseFormat: 'json' | null
}

interface ReplayState {
  messages: AgentMessage[]
  /** 最近一条 assistant 消息尚未收到结果的调用；结果只能消费这里的 callId。 */
  outstandingCalls: Set<string>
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

function userMessageOf(payload: unknown, seq: number): AgentMessage {
  const body = recordOf(payload)
  if (!body) fail('MESSAGE_INVALID', seq, { kind: 'user.message' })
  const message = recordOf(body.message)
  if (!message) fail('MESSAGE_INVALID', seq, { kind: 'user.message' })
  const text = stringOf(message, 'text', seq)
  const images = imagePartsOf(message.images, seq)
  return images.length > 0 ? { role: 'user', text, images } : { role: 'user', text }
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
  const text = serializeResult(body.result, seq, callId)
  return { role: 'tool', toolCallId: callId, text }
}

function readRequest(value: unknown, seq: number): ReplayRequest {
  const body = recordOf(value)
  if (!body) fail('REQUEST_INVALID', seq)
  const maxTokens = body.maxTokens
  if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens)) {
    fail('REQUEST_INVALID', seq, { field: 'maxTokens' })
  }
  const responseFormat = body.responseFormat
  if (responseFormat !== 'json' && responseFormat !== null) {
    fail('REQUEST_INVALID', seq, { field: 'responseFormat' })
  }
  return {
    connectionId: stringOf(body, 'connectionId', seq),
    modelId: stringOf(body, 'modelId', seq),
    maxTokens,
    responseFormat
  }
}

function appendEvent(state: ReplayState, event: PersistedAgentEvent): void {
  if (event.kind === 'user.message') {
    state.messages.push(userMessageOf(event.payload, event.seq))
    return
  }
  if (event.kind === 'assistant.message') {
    const assistant = assistantOf(event.payload, event.seq)
    state.messages.push(assistant.message)
    state.outstandingCalls = new Set(assistant.toolCalls.map((call) => call.id))
    return
  }
  if (event.kind === 'tool.result') {
    state.messages.push(toolResultOf(event.payload, event.seq, state))
  }
}

/** 模型可见历史只由三类消息事件构成；审计与控制事件不参与重建。 */
export function rebuildHistory(events: PersistedAgentEvent[]): AgentMessage[] {
  const state: ReplayState = { messages: [], outstandingCalls: new Set() }
  for (const event of orderedEvents(events)) appendEvent(state, event)
  return state.messages
}

/**
 * 每次请求的 hash 覆盖非 system 消息、请求参数与工具 schema hash；system 提示词不进入事件流，
 * 无法从持久记录重建，因此也不在比对范围内。返回第一条 hash 不符的 assistant 事件 seq。
 */
export function verifyReplay(events: PersistedAgentEvent[]): { ok: true } | { ok: false; seq: number } {
  const state: ReplayState = { messages: [], outstandingCalls: new Set() }
  for (const event of orderedEvents(events)) {
    if (event.kind !== 'assistant.message') {
      appendEvent(state, event)
      continue
    }
    const body = recordOf(event.payload)
    if (!body) fail('MESSAGE_INVALID', event.seq, { kind: 'assistant.message' })
    const assistant = assistantOf(event.payload, event.seq)
    const request = readRequest(body.request, event.seq)
    const requestHash = stringOf(body, 'requestHash', event.seq)
    const toolSchemaHash = stringOf(body, 'toolSchemaHash', event.seq)
    const recomputed = hashCanonical({
      ...request,
      messages: serializableMessages(state.messages),
      toolSchemaHash
    })
    if (recomputed !== requestHash) return { ok: false, seq: event.seq }
    state.messages.push(assistant.message)
    state.outstandingCalls = new Set(assistant.toolCalls.map((call) => call.id))
  }
  return { ok: true }
}
