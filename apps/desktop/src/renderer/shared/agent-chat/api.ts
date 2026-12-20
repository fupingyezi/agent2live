import {
  AGENT_RUN_STATUSES,
  isTerminalRunStatus,
  type AgentEventSource,
  type AgentRunStatus,
  type AgentSessionDto,
  type AgentSessionState,
  type AgentSessionSummaryDto,
  type LocalServiceInfo,
  type PatchAgentSessionInput,
  type ProviderConnectionDto as ContractProviderConnectionDto,
  type WithIsoTimestamps
} from '@agent2live/contracts'
import { fixedPresetForBaseUrl } from '@agent2live/contracts/provider-catalog'
import { ApiClient, newIdempotencyKey } from '../http/client'
import { SseParser, SSE_BACKOFF_MS, type SseFrame } from '../server-events'
import type { FetchLike } from '../http/client'

export type AgentSessionViewDto = WithIsoTimestamps<AgentSessionDto>
export type AgentRunDto = WithIsoTimestamps<import('@agent2live/contracts').AgentRunDto>
export type ProviderConnectionDto = WithIsoTimestamps<ContractProviderConnectionDto>

export interface ItemsResponse<T> {
  items: T[]
}

export { SSE_BACKOFF_MS }

function localServiceInfo(): Promise<LocalServiceInfo> {
  const bridge = window.agent2live
  if (!bridge) return Promise.reject(new Error('agent2live preload bridge is unavailable'))
  return bridge.getLocalServiceInfo()
}

/** Studio 与 Pet 共用的本地服务请求入口；两个进程各自持有实例。 */
export const api = new ApiClient({ getLocalServiceInfo: localServiceInfo })

export function withSignal(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

export const queryKeys = {
  providers: ['providers'] as const,
  agentRun: (id: string) => ['agent-runs', id] as const,
  agentRunCursor: (id: string) => ['agent-runs', id, 'cursor'] as const
} as const

export const agentChatKeys = {
  sessions: (entrypoint: string, scopeKind: string, scopeId: string) =>
    ['agent-chat', 'sessions', entrypoint, scopeKind, scopeId] as const,
  session: (sessionId: string) => ['agent-chat', 'session', sessionId] as const
} as const

export async function listAgentSessions(
  filter: { entrypoint: string; scopeKind: string; scopeId: string; limit?: number },
  signal?: AbortSignal
): Promise<AgentSessionSummaryDto[]> {
  const query = new URLSearchParams({
    entrypoint: filter.entrypoint,
    scopeKind: filter.scopeKind,
    scopeId: filter.scopeId,
    limit: String(filter.limit ?? 50)
  })
  const body = await api.request<ItemsResponse<AgentSessionSummaryDto>>(
    `/api/v1/agent-sessions?${query.toString()}`,
    withSignal(signal)
  )
  return body.items
}

export function getAgentSession(id: string, signal?: AbortSignal): Promise<AgentSessionViewDto> {
  return api.request<AgentSessionViewDto>(
    `/api/v1/agent-sessions/${encodeURIComponent(id)}`,
    withSignal(signal)
  )
}

export function createAgentSession(
  input: { entrypoint: string; scope: { kind: string; id: string }; title?: string },
  idempotencyKey = newIdempotencyKey()
): Promise<AgentSessionViewDto> {
  return api.request<AgentSessionViewDto>('/api/v1/agent-sessions', {
    method: 'POST',
    body: input,
    idempotencyKey
  })
}

export function patchAgentSession(
  id: string,
  input: PatchAgentSessionInput,
  rowVersion: number
): Promise<AgentSessionViewDto> {
  return api.request<AgentSessionViewDto>(`/api/v1/agent-sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export function archiveAgentSession(id: string, rowVersion: number): Promise<void> {
  return api.request<void>(`/api/v1/agent-sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ifMatch: rowVersion
  })
}

export function sessionDraft(state: AgentSessionState): string {
  return state.draft
}

export async function listProviders(signal?: AbortSignal): Promise<ProviderConnectionDto[]> {
  const response = await api.request<ItemsResponse<ProviderConnectionDto>>(
    '/api/v1/providers',
    withSignal(signal)
  )
  return response.items
}

export function getAgentRun(runId: string, signal?: AbortSignal): Promise<AgentRunDto> {
  return api.request<AgentRunDto>(`/api/v1/agent-runs/${encodeURIComponent(runId)}`, withSignal(signal))
}

/** 运行历史独立于 SSE 先加载；SSE 只从最后一条历史记录之后续流。 */
export async function getAgentRunHistory(
  runId: string,
  after = 0,
  signal?: AbortSignal
): Promise<AgentRunEventEnvelope[]> {
  const response = await api.request<ItemsResponse<AgentRunEventEnvelope>>(
    `/api/v1/agent-runs/${encodeURIComponent(runId)}/events/history?after=${String(after)}`,
    withSignal(signal)
  )
  return response.items
}

export function failureText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 240) : '操作失败'
}

/** 连接展示名只从契约 preset 与 baseUrl 派生，不依赖 Studio 侧供应商页面。 */
export function connectionDisplayName(connection: ProviderConnectionDto): string {
  if (connection.adapter === 'mock') return 'Mock（旧连接）'
  const preset = fixedPresetForBaseUrl(connection.baseUrl)
  if (preset) return preset.name
  try {
    const host = new URL(connection.baseUrl ?? '').host
    return host ? `自定义 · ${host}` : '自定义'
  } catch {
    return '自定义'
  }
}

export function connectionModels(
  connection: ProviderConnectionDto,
  kind?: 'chat' | 'image'
): NonNullable<ProviderConnectionDto['models']> {
  return kind ? connection.models.filter((model) => model.kind === kind) : connection.models
}

export function findDefaultVisionSelection(
  connections: ProviderConnectionDto[]
): { connection: ProviderConnectionDto; model: ProviderConnectionDto['models'][number] } | null {
  const candidates = connections
    .filter((connection) => connection.enabled)
    .flatMap((connection) =>
      connection.models
        .filter((model) => model.kind === 'chat' && model.capabilities.chat?.supportsVision === true)
        .map((model) => ({ connection, model }))
    )
  const selected = candidates.find(({ connection, model }) => connection.model === model.id)
  return (
    selected ??
    candidates.find(({ connection }) => connection.baseUrl?.includes('open.bigmodel.cn')) ??
    candidates[0] ??
    null
  )
}

export interface AgentRunEventEnvelope {
  schemaVersion: 'agent-chunk/2'
  eventId: string
  runId: string
  parentRunId: string | null
  seq: number
  kind: string
  emittedAt: number
  eventHash: string
  payload: unknown
  surfaceOp: 'append' | 'replace' | 'none'
  sourceEventSeqs?: number[]
  messageId?: string
  source?: AgentEventSource
}

/** 持久化运行事件消费水位：lastSeq 与 lastHash 已确认写入 query cache 的投影快照。 */
export interface AgentRunEventCursor {
  runId: string
  lastSeq: number
  lastHash: string | null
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

function surfaceOpOf(value: unknown): AgentRunEventEnvelope['surfaceOp'] | null {
  return value === 'append' || value === 'replace' || value === 'none' ? value : null
}

function messageIdOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function optionalSurfaceMetaOf(
  value: Record<string, unknown>
): Pick<AgentRunEventEnvelope, 'sourceEventSeqs' | 'source'> {
  const sourceEventSeqs =
    Array.isArray(value.sourceEventSeqs) &&
    value.sourceEventSeqs.every((seq) => typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0)
      ? (value.sourceEventSeqs as number[])
      : undefined
  const sourceKind = isRecord(value.source) ? value.source.kind : null
  const source =
    sourceKind === 'user-input' || sourceKind === 'agent-message' || sourceKind === 'subagent-settled'
      ? (value.source as AgentEventSource)
      : undefined
  return {
    ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
    ...(source === undefined ? {} : { source })
  }
}

function durableEvent(value: unknown, lastSeq: number): AgentRunEventEnvelope | null {
  if (!isRecord(value) || value.schemaVersion !== 'agent-chunk/2') return null
  if (typeof value.eventId !== 'string' || value.eventId.length === 0) return null
  if (typeof value.runId !== 'string' || value.runId.length === 0) return null
  if (typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq <= lastSeq) return null
  if (typeof value.kind !== 'string' || value.kind.length === 0) return null
  if (typeof value.emittedAt !== 'number' || !Number.isFinite(value.emittedAt)) return null
  if (typeof value.eventHash !== 'string' || value.eventHash.length === 0) return null
  if (value.parentRunId !== null && typeof value.parentRunId !== 'string') return null
  const surfaceOp = surfaceOpOf(value.surfaceOp)
  if (surfaceOp === null) return null
  const messageId = messageIdOf(value.messageId)
  if (surfaceOp !== 'none' && messageId === null) return null
  return {
    schemaVersion: 'agent-chunk/2',
    eventId: value.eventId,
    runId: value.runId,
    parentRunId: value.parentRunId,
    seq: value.seq,
    kind: value.kind,
    emittedAt: value.emittedAt,
    eventHash: value.eventHash,
    payload: value.payload,
    surfaceOp,
    ...(messageId === null ? {} : { messageId }),
    ...optionalSurfaceMetaOf(value)
  }
}

function liveEvent(value: unknown): AgentRunLiveEvent | null {
  if (!isRecord(value)) return null
  if (typeof value.runId !== 'string' || value.runId.length === 0) return null
  if (typeof value.kind !== 'string' || value.kind.length === 0) return null
  if (typeof value.emittedAt !== 'number' || !Number.isFinite(value.emittedAt)) return null
  return { runId: value.runId, kind: value.kind, payload: value.payload, emittedAt: value.emittedAt }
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

/** 单次订阅；终止帧后主动取消读取，避免服务端尚未关闭连接时继续占用流。 */
export async function streamAgentRun(
  runId: string,
  after: number,
  onItem: (item: AgentRunStreamItem) => void,
  signal: AbortSignal,
  options: StreamAgentRunOptions = {}
): Promise<void> {
  const info = await (options.getLocalServiceInfo ?? localServiceInfo)()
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
