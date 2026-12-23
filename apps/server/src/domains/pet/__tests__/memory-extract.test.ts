import { describe, expect, it, vi } from 'vitest'
import { hashCanonical, newId } from '@agent2live/contracts'
import type { AgentHarness } from '@agent2live/agent-runtime'
import { PET_DIRECT_CHAT_ID, PET_MEMORY_EXTRACT_ID } from '../agent-definitions'
import { PET_MEMORY_EXTRACT_JOB_TYPE, PetMemoryExtractService } from '../memory-extract'
import type { PetMemoryService } from '../memory'
import type { EventStore } from '../../../platform/events/store'

function directChatOutput(text: string): unknown {
  return {
    kind: 'proposal',
    proposalSchema: 'pet-direct-chat/1',
    proposalHash: hashCanonical({ kind: 'message', text }),
    payload: { kind: 'message', text }
  }
}

function fixture(sourceSessionId = newId('agentSession')) {
  const petId = newId('pet')
  const runId = newId('agentRun')
  const messageId = newId('agentEvent')
  const extractionRunId = newId('agentRun')
  const source = {
    id: runId,
    sessionId: sourceSessionId,
    definitionId: PET_DIRECT_CHAT_ID,
    scope: { kind: 'pet', id: petId },
    status: 'completed',
    provider: { connectionId: newId('providerConnection'), modelId: 'deepseek-chat' },
    context: {
      petId,
      runtimeBindingId: newId('runtimeBinding'),
      personaVersionId: newId('personaVersion'),
      personaPromptHash: '0'.repeat(64),
      memorySpaceId: newId('memorySpace'),
      time: '2026-12-14T12:00:00.000Z',
      timezone: 'Asia/Shanghai',
      personaPrompt: '你是紫苑。',
      retrievedMemories: [],
      message: '我喜欢简洁'
    },
    output: directChatOutput('记住了。')
  }
  const session = {
    id: sourceSessionId,
    scope: { kind: 'pet', id: petId },
    messages: [
      {
        id: messageId,
        role: 'user',
        source: 'input',
        text: '我喜欢简洁',
        runId,
        at: 1
      }
    ]
  }
  const harness = {
    getRun: vi.fn().mockResolvedValue(source),
    getSession: vi.fn().mockResolvedValue(session),
    ensureSession: vi.fn().mockResolvedValue({ session: { id: newId('agentSession') } }),
    createRun: vi.fn().mockResolvedValue({ id: extractionRunId }),
    awaitTerminal: vi.fn().mockResolvedValue({
      id: extractionRunId,
      status: 'completed',
      output: {
        kind: 'proposal',
        proposalSchema: 'pet.memory.extract/1',
        payload: {
          candidates: [{ kind: 'preference', content: '用户喜欢简洁', importance: 4 }]
        }
      }
    })
  }
  const memories = { createCandidate: vi.fn() }
  const events = { append: vi.fn() }
  const service = new PetMemoryExtractService({
    agent: harness as unknown as AgentHarness,
    memories: memories as unknown as PetMemoryService,
    events: events as unknown as EventStore
  })
  return {
    petId,
    runId,
    sourceSessionId,
    messageId,
    source,
    session,
    harness,
    memories,
    events,
    service
  }
}

describe('PetMemoryExtractService', () => {
  it('writes verified candidates from a finished chat run as pending memories', async () => {
    const fixtureValue = fixture()
    const result = await fixtureValue.service.extract(
      {
        petId: fixtureValue.petId,
        sessionId: fixtureValue.sourceSessionId,
        runId: fixtureValue.runId
      },
      new AbortController().signal
    )

    expect(result).toEqual({ created: 1 })
    expect(fixtureValue.harness.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        definitionId: PET_MEMORY_EXTRACT_ID,
        causedByRunId: fixtureValue.runId,
        idempotencyKey: `pet.memory.extract.run:${fixtureValue.runId}`
      })
    )
    expect(fixtureValue.memories.createCandidate).toHaveBeenCalledWith(
      fixtureValue.petId,
      expect.objectContaining({
        kind: 'preference',
        content: '用户喜欢简洁',
        sourceKind: 'chat',
        sourceRef: fixtureValue.messageId,
        importance: 4
      }),
      expect.any(Object)
    )
  })

  it('rejects a run from another session and records a failure event', async () => {
    const fixtureValue = fixture(newId('agentSession'))
    await expect(
      fixtureValue.service.extract(
        {
          petId: fixtureValue.petId,
          sessionId: newId('agentSession'),
          runId: fixtureValue.runId
        },
        new AbortController().signal
      )
    ).rejects.toThrow('source run does not belong to the pet chat session')
    expect(fixtureValue.events.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'pet.memory.extract.failed' })
    )
    expect(PET_MEMORY_EXTRACT_JOB_TYPE).toBe('pet.memory.extract')
  })
})

describe('PetMemoryExtractService source projection', () => {
  it('reads proposal-wrapped output and the user-message section from session projection', async () => {
    const fixtureValue = fixture()
    fixtureValue.source.output = {
      kind: 'proposal',
      proposalSchema: 'pet-direct-chat/1',
      proposalHash: 'a'.repeat(64),
      payload: { kind: 'message', text: '记住了。' }
    }
    fixtureValue.session.messages[0]!.text =
      '## persona\n你是紫苑。\n\n## user-message\n我喜欢简洁\n\n## output-contract\njson'
    fixtureValue.harness.getRun.mockResolvedValue(fixtureValue.source)
    fixtureValue.harness.getSession.mockResolvedValue(fixtureValue.session)

    await fixtureValue.service.extract(
      {
        petId: fixtureValue.petId,
        sessionId: fixtureValue.sourceSessionId,
        runId: fixtureValue.runId
      },
      new AbortController().signal
    )

    expect(fixtureValue.harness.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          userMessage: '我喜欢简洁',
          assistantMessage: '记住了。'
        })
      })
    )
    expect(fixtureValue.memories.createCandidate).toHaveBeenCalledWith(
      fixtureValue.petId,
      expect.objectContaining({ sourceRef: fixtureValue.messageId }),
      expect.any(Object)
    )
  })
})
