import type { AgentEventSource, AgentRunStatus } from '@agent2live/contracts'
import type { AgentChunkBody } from './chunks'

/**
 * 消息归属标记：写入时固化，读侧据此分派，禁止按内容或位置猜测。
 * `agent-message` 是子级自己说的话，`subagent-settled` 是运行时对子级结算的说明，
 * 两者不得合并，否则会把运行时的话算到子级头上。
 */
export type AgentMessageSource = AgentEventSource

/** 消息在 surface 上的操作：append 追加、replace 原位遮蔽旧节点、none 不产生会话消息。 */
export type AgentSurfaceOp = 'append' | 'replace' | 'none'

/** 事件信封头：序号、链式 hash 与发送方定位，事件载荷由持久事件附加。 */
export interface AgentChunkEnvelope {
  schemaVersion: 'agent-chunk/2'
  eventId: string
  runId: string
  parentRunId: string | null
  seq: number
  emittedAt: number
  eventHash: string
  /** 消息事件声明 append/replace，非消息事件声明 none。 */
  surfaceOp: AgentSurfaceOp
  /** replace 时指向被遮蔽的更早事件 seq。 */
  sourceEventSeqs?: number[]
  /** 产生会话消息的事件必填，稳定身份。 */
  messageId?: string
  /** 消息归属；缺省按 user-input 处理。 */
  source?: AgentMessageSource
}

export interface PersistedAgentEvent extends AgentChunkEnvelope {
  kind: AgentChunkBody['kind']
  payload: unknown
}

export interface LiveAgentEvent {
  runId: string
  kind: AgentChunkBody['kind']
  payload: unknown
  emittedAt: number
}

export type AgentStreamItem =
  | { kind: 'durable'; event: PersistedAgentEvent }
  | { kind: 'live'; event: LiveAgentEvent }
  | { kind: 'status'; status: AgentRunStatus }

export interface EventSink {
  appendDurable(event: PersistedAgentEvent): Promise<void>
  appendLive(event: LiveAgentEvent): void
  publishStatus(runId: string, status: AgentRunStatus): void
}

export interface AgentEventBus {
  subscribe(runId: string): AsyncIterable<AgentStreamItem>
}
