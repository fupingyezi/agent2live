import type { AgentRunStatus } from '@agent2live/contracts'
import type { AgentChunkBody } from './chunks'

export interface AgentChunkEnvelope {
  schemaVersion: 'agent-chunk/1'
  eventId: string
  runId: string
  parentRunId: string | null
  seq: number
  emittedAt: number
  eventHash: string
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
