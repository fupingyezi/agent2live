import type Database from 'better-sqlite3'
import {
  PET_CHAT_SCOPE_KIND,
  PET_CHAT_ENTRYPOINT,
  petChatUserText,
  readAgentMessageText,
  type StartPetChatInput,
  type StartPetChatResult
} from '@agent2live/contracts'
import type { AgentHarness } from '@agent2live/agent-runtime'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { JobEngine } from '../../platform/jobs/engine'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import type { RequestIds } from '../../platform/services/request-ids'
import type { ProviderConnectionService } from '../provider'
import { PET_AGENT_DEFINITION_VERSION, PET_DIRECT_CHAT_ID } from './agent-definitions'
import { PET_MEMORY_EXTRACT_JOB_TYPE } from './memory-extract'
import type { PetMemoryService } from './memory'
import { buildPersonaPrompt } from './prompt'
import type { PetService } from './pets'

interface ChatBindingRow {
  binding_id: string
  persona_version_id: string
  prompt_hash: string
  persona_json: string
  memory_space_id: string
  provider_connection_id: string | null
}

function modelOfState(state: unknown): { connectionId: string; modelId: string } | null {
  if (typeof state !== 'object' || state === null) return null
  const model = (state as { model?: unknown }).model
  if (typeof model !== 'object' || model === null) return null
  const record = model as { connectionId?: unknown; modelId?: unknown }
  if (typeof record.connectionId !== 'string' || typeof record.modelId !== 'string') return null
  return { connectionId: record.connectionId, modelId: record.modelId }
}

function summaryOfSession(session: unknown): string | null {
  if (typeof session !== 'object' || session === null) return null
  const state = (session as { state?: unknown }).state
  if (typeof state !== 'object' || state === null) return null
  const summary = (state as { summary?: unknown }).summary
  return typeof summary === 'string' && summary.trim().length > 0 ? summary.trim().slice(0, 4000) : null
}

function recentTextOf(message: Record<string, unknown>): string | null {
  const text = message['text']
  if (typeof text !== 'string') return null
  if (message['role'] === 'user') {
    if (message['source'] === 'repair') return null
    return petChatUserText(text)
  }
  if (message['role'] === 'assistant') return readAgentMessageText(text)
  return null
}

function recentOfSession(session: unknown): string[] {
  if (typeof session !== 'object' || session === null) return []
  const messages = (session as { messages?: unknown }).messages
  if (!Array.isArray(messages)) return []
  const lines: string[] = []
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    const record = message as Record<string, unknown>
    const role = record['role']
    if (role !== 'user' && role !== 'assistant') continue
    const text = recentTextOf(record)
    if (text === null || text.trim().length === 0) continue
    lines.push(`${String(role)}: ${text.slice(0, 2000)}`)
  }
  return lines.slice(-6)
}

export interface PetChatServiceDeps {
  db: Database.Database
  clock: Clock
  events: EventStore
  audit: AuditService
  pets: PetService
  memoryEnabled?: () => boolean
  memories: PetMemoryService
  connections: ProviderConnectionService
  agent: Pick<AgentHarness, 'ensureSession' | 'createSession' | 'getSession' | 'createRun' | 'awaitTerminal'>
  jobs: Pick<JobEngine, 'enqueue'>
}

/** Direct Chat 只创建共享 Harness 运行：人格与时间来自服务端绑定快照，会话按 Pet 复用。 */
export class PetChatService {
  constructor(private readonly deps: PetChatServiceDeps) {}

  async start(petId: string, input: StartPetChatInput, ids: RequestIds): Promise<StartPetChatResult> {
    const pet = this.deps.pets.get(petId)
    if (!pet.enabled) throw new AppError('PET_NOT_ACTIVE', { petId })
    const binding = this.chatBinding(petId)
    if (binding === null) throw new AppError('PET_MODEL_NOT_READY', { reason: 'pet has no runtime binding' })

    const requestedSession = input.sessionId ?? null
    const session = requestedSession
      ? await this.deps.agent.getSession(requestedSession)
      : (
          await this.deps.agent.ensureSession({
            entrypoint: PET_CHAT_ENTRYPOINT,
            scope: { kind: PET_CHAT_SCOPE_KIND, id: petId }
          })
        ).session
    if (requestedSession !== null && session === null) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'agentSession' })
    }
    if (
      session !== null &&
      (session.entrypoint !== PET_CHAT_ENTRYPOINT ||
        session.scope?.kind !== PET_CHAT_SCOPE_KIND ||
        session.scope.id !== petId)
    ) {
      throw new AppError('REQUEST_INVALID', { reason: 'session does not belong to this pet' })
    }

    const model = this.resolveModel(input, session === null ? null : session.state, binding)
    const fullSession = session === null ? null : await this.deps.agent.getSession(session.id)
    const now = this.deps.clock.now()
    const retrievedMemories = this.retrieveMemories(petId, binding.memory_space_id, input.message, ids)
    const context: Record<string, unknown> = {
      petId,
      runtimeBindingId: binding.binding_id,
      personaVersionId: binding.persona_version_id,
      personaPromptHash: binding.prompt_hash,
      memorySpaceId: binding.memory_space_id,
      time: new Date(now).toISOString(),
      timezone: input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
      retrievedMemories,
      personaPrompt: buildPersonaPrompt(binding.persona_json),
      sessionSummary: summaryOfSession(fullSession),
      recentMessages: recentOfSession(fullSession),
      message: input.message
    }
    const run = await this.deps.agent.createRun({
      definitionId: PET_DIRECT_CHAT_ID,
      definitionVersion: PET_AGENT_DEFINITION_VERSION,
      scope: { kind: PET_CHAT_SCOPE_KIND, id: petId },
      context,
      provider: { connectionId: model.connectionId, modelId: model.modelId },
      ...(session === null ? {} : { sessionId: session.id }),
      idempotencyKey: `pet.chat:${ids.requestId}`
    })
    void this.enqueueMemoryExtraction(run.id, run.sessionId, petId).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : 'memory extraction enqueue failed'
      this.deps.events.append({
        type: 'pet.memory.extract.enqueue.failed',
        scopeKind: 'pet',
        scopeId: petId,
        payload: { runId: run.id, reason: reason.slice(0, 200) },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
    })
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'pet.chat.run.created',
      targetType: 'pet',
      targetId: petId,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      metadata: { runId: run.id, sessionId: run.sessionId, definitionId: PET_DIRECT_CHAT_ID }
    })
    return {
      sessionId: run.sessionId,
      runId: run.id,
      model: { connectionId: model.connectionId, modelId: model.modelId }
    }
  }

  private async enqueueMemoryExtraction(runId: string, sessionId: string, petId: string): Promise<void> {
    const settled = await this.deps.agent.awaitTerminal(runId)
    if (settled.status !== 'completed' || this.deps.memoryEnabled?.() === false) return
    this.deps.jobs.enqueue({
      type: PET_MEMORY_EXTRACT_JOB_TYPE,
      payload: { petId, sessionId, runId },
      idempotencyKey: `pet.memory.extract:${runId}`
    })
  }

  private retrieveMemories(petId: string, spaceId: string, message: string, ids: RequestIds): string[] {
    if (this.deps.memoryEnabled?.() === false) return []
    try {
      return this.deps.memories.search(spaceId, message, { fixed: 2, total: 6 }).map((item) => {
        const source = item.sourceRef === null ? item.sourceKind : `${item.sourceKind}:${item.sourceRef}`
        return `${item.content}（来源：${source}）`
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown memory search failure'
      this.deps.events.append({
        type: 'pet.memory.search.degraded',
        scopeKind: 'pet',
        scopeId: petId,
        payload: { reason: reason.slice(0, 200) },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return []
    }
  }

  private chatBinding(petId: string): ChatBindingRow | null {
    const row = this.deps.db
      .prepare(
        `select b.id as binding_id, b.persona_version_id as persona_version_id,
                p.prompt_hash as prompt_hash, p.persona_json as persona_json,
                b.memory_space_id as memory_space_id,
                b.provider_connection_id as provider_connection_id
         from runtime_bindings b
         join persona_versions p on p.id = b.persona_version_id
         join pets pet
           on pet.id = b.pet_id and pet.model_type = b.model_type and pet.model_id = b.model_id
         join memory_spaces ms on ms.id = b.memory_space_id and ms.pet_id = b.pet_id
           and ms.model_id = b.model_id and ms.model_type = b.model_type
         where b.pet_id = ?
         order by b.updated_at desc, b.id desc
         limit 1`
      )
      .get(petId) as ChatBindingRow | undefined
    return row ?? null
  }

  private resolveModel(
    input: StartPetChatInput,
    state: unknown,
    binding: ChatBindingRow
  ): { connectionId: string; modelId: string } {
    const explicit = input.provider
    if (explicit !== undefined) {
      this.deps.connections.resolveModel(explicit.connectionId, 'chat', explicit.modelId)
      return { connectionId: explicit.connectionId, modelId: explicit.modelId }
    }
    const persisted = modelOfState(state)
    if (persisted !== null) {
      try {
        this.deps.connections.resolveModel(persisted.connectionId, 'chat', persisted.modelId)
        return persisted
      } catch {
        // 会话里保存的模型已不可用，继续回退到绑定连接。
      }
    }
    if (binding.provider_connection_id !== null) {
      const selection = this.deps.connections.resolveModel(binding.provider_connection_id, 'chat')
      return { connectionId: selection.providerConnectionId, modelId: selection.modelId }
    }
    throw new AppError('PET_CHAT_MODEL_REQUIRED', { petId: binding.binding_id })
  }
}
