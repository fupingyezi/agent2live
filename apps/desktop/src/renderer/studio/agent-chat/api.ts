import type {
  AgentSessionDto,
  AgentSessionState,
  AgentSessionSummaryDto,
  PatchAgentSessionInput
} from '@agent2live/contracts'
import { live2dApi, withSignal } from '../live2d/api/client'
import type { WithIsoTimestamps } from '@studio/api'
import { newIdempotencyKey } from '@studio/api'

export type AgentSessionViewDto = WithIsoTimestamps<AgentSessionDto>

export const agentChatKeys = {
  sessions: (surface: string, scopeKind: string, scopeId: string) =>
    ['agent-chat', 'sessions', surface, scopeKind, scopeId] as const,
  session: (sessionId: string) => ['agent-chat', 'session', sessionId] as const
} as const

export async function listAgentSessions(
  filter: { surface: string; scopeKind: string; scopeId: string; limit?: number },
  signal?: AbortSignal
): Promise<AgentSessionSummaryDto[]> {
  const query = new URLSearchParams({
    surface: filter.surface,
    scopeKind: filter.scopeKind,
    scopeId: filter.scopeId,
    limit: String(filter.limit ?? 50)
  })
  const body = await live2dApi.request<{ items: AgentSessionSummaryDto[] }>(
    `/api/v1/agent-sessions?${query.toString()}`,
    withSignal(signal)
  )
  return body.items
}

export function getAgentSession(id: string, signal?: AbortSignal): Promise<AgentSessionViewDto> {
  return live2dApi.request<AgentSessionViewDto>(
    `/api/v1/agent-sessions/${encodeURIComponent(id)}`,
    withSignal(signal)
  )
}

export function createAgentSession(
  input: { surface: string; scope: { kind: string; id: string }; title?: string },
  idempotencyKey = newIdempotencyKey()
): Promise<AgentSessionViewDto> {
  return live2dApi.request<AgentSessionViewDto>('/api/v1/agent-sessions', {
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
  return live2dApi.request<AgentSessionViewDto>(`/api/v1/agent-sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export function archiveAgentSession(id: string, rowVersion: number): Promise<void> {
  return live2dApi.request<void>(`/api/v1/agent-sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ifMatch: rowVersion
  })
}

export function sessionDraft(state: AgentSessionState): string {
  return state.draft
}
