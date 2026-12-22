import type { AgentHarness } from '@agent2live/agent-runtime'
import {
  isId,
  newId,
  petChatUserText,
  readAgentMessageOutput,
  type AgentSessionMessage
} from '@agent2live/contracts'
import { z } from 'zod'
import type { JobDefinition } from '../../platform/jobs/types'
import type { EventStore } from '../../platform/events/store'
import type { RequestIds } from '../../platform/services/request-ids'
import {
  PET_AGENT_DEFINITION_VERSION,
  PET_DIRECT_CHAT_ID,
  PET_MEMORY_EXTRACT_ID,
  petDirectChatContextSchema,
  petMemoryExtractOutputSchema
} from './agent-definitions'
import type { PetMemoryService } from './memory'

export const PET_MEMORY_EXTRACT_JOB_TYPE = 'pet.memory.extract'

export const petMemoryExtractPayloadSchema = z
  .object({
    petId: z.string().refine((value) => isId('pet', value)),
    sessionId: z.string().refine((value) => isId('agentSession', value)),
    runId: z.string().refine((value) => isId('agentRun', value))
  })
  .strict()

export type PetMemoryExtractPayload = z.infer<typeof petMemoryExtractPayloadSchema>

export interface PetMemoryExtractResult {
  created: number
}

export interface PetMemoryExtractServiceDeps {
  agent: Pick<AgentHarness, 'getRun' | 'getSession' | 'ensureSession' | 'createRun' | 'awaitTerminal'>
  memoryEnabled?: () => boolean
  memories: PetMemoryService
  events: EventStore
}

interface PetChatExchange {
  messageId: string
  userText: string
  assistantText: string
}

/** 从会话投影与运行输出里取出本轮用户输入和助手正文。 */
function chatExchangeOf(
  messages: readonly AgentSessionMessage[],
  runId: string,
  output: unknown
): PetChatExchange {
  let messageId: string | null = null
  let userText: string | null = null
  for (const message of messages) {
    if (message.role !== 'user' || message.source !== 'input' || message.runId !== runId) continue
    const text = petChatUserText(message.text)
    if (text === null || text.length === 0) continue
    messageId = message.id
    userText = text
  }
  if (messageId === null || userText === null) throw new Error('source user message is missing')
  const assistantText = readAgentMessageOutput(output)
  if (assistantText === null || assistantText.trim().length === 0) {
    throw new Error('source assistant message is missing')
  }
  return { messageId, userText, assistantText }
}

function assertSource(
  payload: PetMemoryExtractPayload,
  source: Awaited<ReturnType<AgentHarness['getRun']>>
): asserts source is NonNullable<typeof source> {
  if (
    source === null ||
    source.sessionId !== payload.sessionId ||
    source.definitionId !== PET_DIRECT_CHAT_ID ||
    source.scope.kind !== 'pet' ||
    source.scope.id !== payload.petId ||
    source.status !== 'completed'
  ) {
    throw new Error('source run does not belong to the pet chat session')
  }
}

/** 抽取任务只消费已完成的 Direct Chat run；模型抽取失败不会回写聊天结果。 */
export class PetMemoryExtractService {
  constructor(private readonly deps: PetMemoryExtractServiceDeps) {}

  async extract(payload: PetMemoryExtractPayload, signal: AbortSignal): Promise<PetMemoryExtractResult> {
    if (this.deps.memoryEnabled?.() === false) return { created: 0 }
    const ids: RequestIds = { requestId: newId('request'), traceId: newId('trace') }
    try {
      const source = await this.deps.agent.getRun(payload.runId)
      assertSource(payload, source)
      const session = await this.deps.agent.getSession(payload.sessionId)
      if (session === null || session.scope?.kind !== 'pet' || session.scope.id !== payload.petId) {
        throw new Error('source session does not belong to the pet')
      }
      const {
        messageId: userMessageId,
        userText,
        assistantText
      } = chatExchangeOf(session.messages, source.id, source.output)
      const sourceContext = petDirectChatContextSchema.parse(source.context)
      if (source.provider === null) throw new Error('source chat provider is unavailable')

      const { session: extractionSession } = await this.deps.agent.ensureSession({
        entrypoint: 'pet.memory.extract',
        scope: { kind: 'pet', id: payload.petId }
      })
      const extractionRun = await this.deps.agent.createRun({
        definitionId: PET_MEMORY_EXTRACT_ID,
        definitionVersion: PET_AGENT_DEFINITION_VERSION,
        scope: { kind: 'pet', id: payload.petId },
        context: {
          petId: payload.petId,
          runtimeBindingId: sourceContext.runtimeBindingId,
          personaVersionId: sourceContext.personaVersionId,
          personaPromptHash: sourceContext.personaPromptHash,
          memorySpaceId: sourceContext.memorySpaceId,
          personaPrompt: sourceContext.personaPrompt,
          userMessage: userText,
          assistantMessage: assistantText
        },
        provider: source.provider,
        sessionId: extractionSession.id,
        causedByRunId: source.id,
        idempotencyKey: `pet.memory.extract.run:${source.id}`
      })
      const settled = await this.deps.agent.awaitTerminal(extractionRun.id, signal)
      if (
        settled.status !== 'completed' ||
        settled.output === null ||
        settled.output.kind !== 'proposal' ||
        settled.output.proposalSchema !== 'pet.memory.extract/1'
      ) {
        throw new Error('memory extraction run did not return a proposal')
      }
      const output = petMemoryExtractOutputSchema.parse(settled.output.payload)
      if (this.deps.memoryEnabled?.() === false) return { created: 0 }
      let created = 0
      for (const candidate of output.candidates) {
        this.deps.memories.createCandidate(
          payload.petId,
          {
            expectedSpaceId: sourceContext.memorySpaceId,
            kind: candidate.kind,
            content: candidate.content,
            sourceKind: 'chat',
            sourceRef: userMessageId,
            importance: candidate.importance
          },
          ids
        )
        created += 1
      }
      return { created }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'memory extraction failed'
      this.deps.events.append({
        type: 'pet.memory.extract.failed',
        scopeKind: 'pet',
        scopeId: payload.petId,
        payload: { runId: payload.runId, reason: reason.slice(0, 200) },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      throw error
    }
  }
}

export function createPetMemoryExtractJob(
  service: PetMemoryExtractService
): JobDefinition<PetMemoryExtractPayload> {
  return {
    type: PET_MEMORY_EXTRACT_JOB_TYPE,
    payloadSchema: petMemoryExtractPayloadSchema,
    sideEffect: 'non_idempotent',
    maxAttempts: 2,
    timeoutMs: 120_000,
    retryDelayMs: (attempt) => Math.min(30_000, 1000 * 2 ** attempt),
    run: ({ payload, signal }) => service.extract(payload, signal)
  }
}
