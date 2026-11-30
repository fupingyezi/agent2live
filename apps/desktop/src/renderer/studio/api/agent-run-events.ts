import {
  AGENT_RUN_STATUSES,
  isTerminalRunStatus,
  type AgentRunStatus,
  type LocalServiceInfo
} from '@agent2live/contracts'
import type { FetchLike } from './client'
import { SseParser, type SseFrame } from './sse'

export interface AgentRunEventEnvelope {
  schemaVersion: 'agent-chunk/1'
  eventId: string
  runId: string
  parentRunId: string | null
  seq: number
  kind: string
  emittedAt: number
  eventHash: string
  payload: unknown
}

export interface AgentRunLiveEvent {
  runId: string
  kind: string
  payload: unknown
  emittedAt: number
}

export interface AgentRunTerminal {
  runId: string
  status: AgentRunStatus
}

export type AgentRunStreamItem =
  | { kind: 'durable'; event: AgentRunEventEnvelope }
  | { kind: 'live'; event: AgentRunLiveEvent }
  | ({ kind: 'finished' } & AgentRunTerminal)

export interface StreamAgentRunOptions {
  fetchImpl?: FetchLike
  getLocalServiceInfo?: () => Promise<LocalServiceInfo>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}

function isRunStatus(value: unknown): value is AgentRunStatus {
  return typeof value === 'string' && (AGENT_RUN_STATUSES as readonly string[]).includes(value)
}

function durableEvent(value: unknown, lastSeq: number): AgentRunEventEnvelope | null {
  if (!isRecord(value) || value.schemaVersion !== 'agent-chunk/1') return null
  if (typeof value.eventId !== 'string' || value.eventId.length === 0) return null
  if (typeof value.runId !== 'string' || value.runId.length === 0) return null
  if (typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq <= lastSeq) {
    return null
  }
  if (typeof value.kind !== 'string' || value.kind.length === 0) return null
  if (typeof value.emittedAt !== 'number' || !Number.isFinite(value.emittedAt)) return null
  if (typeof value.eventHash !== 'string' || value.eventHash.length === 0) return null
  if (value.parentRunId !== null && typeof value.parentRunId !== 'string') return null
  return {
    schemaVersion: 'agent-chunk/1',
    eventId: value.eventId,
    runId: value.runId,
    parentRunId: value.parentRunId,
    seq: value.seq,
    kind: value.kind,
    emittedAt: value.emittedAt,
    eventHash: value.eventHash,
    payload: value.payload
  }
}

function liveEvent(value: unknown): AgentRunLiveEvent | null {
  if (!isRecord(value)) return null
  if (typeof value.runId !== 'string' || value.runId.length === 0) return null
  if (typeof value.kind !== 'string' || value.kind.length === 0) return null
  if (typeof value.emittedAt !== 'number' || !Number.isFinite(value.emittedAt)) return null
  return {
    runId: value.runId,
    kind: value.kind,
    payload: value.payload,
    emittedAt: value.emittedAt
  }
}

function terminalEvent(value: unknown): AgentRunTerminal | null {
  if (!isRecord(value)) return null
  if (typeof value.runId !== 'string' || value.runId.length === 0) return null
  if (!isRunStatus(value.status) || !isTerminalRunStatus(value.status)) return null
  return { runId: value.runId, status: value.status }
}

/** durable 帧以 seq 作为游标，重复或乱序回放不会重复产出事件。 */
export class AgentRunEventReader {
  private seq = 0
  private terminal: AgentRunTerminal | null = null

  get lastSeq(): number {
    return this.seq
  }

  get finished(): AgentRunTerminal | null {
    return this.terminal
  }

  push(frame: SseFrame): AgentRunStreamItem[] {
    if (this.terminal !== null) return []

    if (frame.event === 'agent.run.finished') {
      const finished = terminalEvent(parseJson(frame.data))
      if (finished === null) return []
      this.terminal = finished
      return [{ kind: 'finished', ...finished }]
    }

    if (frame.id !== undefined) {
      const event = durableEvent(parseJson(frame.data), this.seq)
      if (event === null) return []
      this.seq = event.seq
      return [{ kind: 'durable', event }]
    }

    const event = liveEvent(parseJson(frame.data))
    return event === null ? [] : [{ kind: 'live', event }]
  }
}

function defaultLocalServiceInfo(): Promise<LocalServiceInfo> {
  const bridge = window.agent2live
  if (!bridge) return Promise.reject(new Error('agent2live preload bridge is unavailable'))
  return bridge.getLocalServiceInfo()
}

/**
 * 单次订阅：调用方负责在断线后以最后消费的 seq 重新调用。
 * 终止帧后主动取消读取，避免服务端尚未关闭连接时继续占用流。
 */
export async function streamAgentRun(
  runId: string,
  after: number,
  onItem: (item: AgentRunStreamItem) => void,
  signal: AbortSignal,
  options: StreamAgentRunOptions = {}
): Promise<void> {
  const info = await (options.getLocalServiceInfo ?? defaultLocalServiceInfo)()
  const url = new URL(`/api/v1/agent-runs/${encodeURIComponent(runId)}/events`, info.baseUrl)
  url.searchParams.set('after', String(Math.max(0, Math.trunc(after))))
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: new Headers({
      authorization: `Bearer ${info.token}`,
      accept: 'text/event-stream'
    }),
    signal,
    cache: 'no-store',
    redirect: 'error'
  })
  if (!response.ok) throw new Error(`AGENT_RUN_STREAM_HTTP_${response.status}`)
  if (!response.body) throw new Error('AGENT_RUN_STREAM_BODY_MISSING')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const parser = new SseParser()
  const events = new AgentRunEventReader()

  const emit = (frames: SseFrame[]): boolean => {
    for (const frame of frames) {
      for (const item of events.push(frame)) {
        onItem(item)
        if (item.kind === 'finished') return true
      }
    }
    return false
  }

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) {
        if (emit(parser.push(decoder.decode())) || emit(parser.flush())) {
          await reader.cancel().catch(() => undefined)
        }
        return
      }
      if (!value) continue
      if (emit(parser.push(decoder.decode(value, { stream: true })))) {
        await reader.cancel().catch(() => undefined)
        return
      }
    }
  } finally {
    reader.releaseLock()
  }
}
