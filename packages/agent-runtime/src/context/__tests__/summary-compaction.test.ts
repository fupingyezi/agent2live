import { describe, expect, it } from 'vitest'
import { hashCanonical } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  serializableMessages,
  type AgentChunkBody,
  type AgentMessage,
  type AgentProviderGateway,
  type PersistedAgentEvent
} from '../../contracts'
import { createRunBudget } from '../../loop/step-budget'
import { rebuildHistory } from '../../replay/rebuild'
import type { ChunkEmitter } from '../../events/emitter'
import { createCompactionStrategy, type CompactionRunInput } from '../compaction-strategy'
import { contextSummaryMessageText } from '../summary'

function fakeEmitter() {
  const bodies: Array<{ seq: number; body: AgentChunkBody }> = []
  const emitter: ChunkEmitter = {
    async emit(body) {
      bodies.push({ seq: bodies.length + 1, body })
    },
    state: () => ({
      lastSeq: bodies.at(-1)?.seq ?? 0,
      lastHash: bodies.at(-1) ? hashCanonical(bodies.at(-1)!.body) : null
    })
  }
  return { emitter, bodies }
}

function sourceHashOf(message: AgentMessage): string {
  return hashCanonical(serializableMessages([message]))
}

function summaryGateway(responseText: string): { gateway: AgentProviderGateway; calls: unknown[] } {
  const calls: unknown[] = []
  return {
    calls,
    gateway: {
      async chat(input) {
        calls.push(input)
        return { text: responseText, toolCalls: [], usage: null, providerRequestId: null }
      }
    }
  }
}

function compactionInput(overrides: Partial<CompactionRunInput> = {}): {
  input: CompactionRunInput
  bodies: Array<{ seq: number; body: AgentChunkBody }>
} {
  const user: AgentMessage = { role: 'user', text: 'find the bug' }
  const assistant: AgentMessage = { role: 'assistant', text: 'looking at the layers' }
  const tool: AgentMessage = { role: 'tool', toolCallId: 'call_1', text: 'layer result' }
  const latest: AgentMessage = { role: 'assistant', text: 'latest answer' }
  const history = [user, assistant, tool, latest]
  const origins = new WeakMap<AgentMessage, number>()
  origins.set(user, 1)
  origins.set(assistant, 2)
  origins.set(tool, 3)
  origins.set(latest, 4)
  const { emitter, bodies } = fakeEmitter()
  const budget = createRunBudget({ maxWallTimeMs: 60_000 }, { now: () => 1000 })
  const { gateway } = summaryGateway(
    JSON.stringify({
      summary: '用户要求定位图层问题',
      messages: [
        { role: 'user', summary: '定位图层问题' },
        { role: 'assistant', summary: '开始检查图层' }
      ]
    })
  )
  return {
    bodies,
    input: {
      history,
      toolResultSeqs: new Map([['call_1', 3]]),
      assistantSeqs: new Map([
        [2, assistant],
        [4, latest]
      ]),
      messageBudgetTokens: 10,
      fromIndex: 0,
      reason: 'threshold',
      emitter,
      budget,
      signal: new AbortController().signal,
      historyOrigins: origins,
      summary: {
        gateway,
        provider: { connectionId: 'conn_1', modelId: 'm' },
        runId: 'arun_1',
        definitionId: 'test.loop',
        capabilities: null,
        stepIndex: 3
      },
      ...overrides
    }
  }
}

describe('summary compaction strategy', () => {
  it('summarizes the oldest segment and replaces it with a durable summary message', async () => {
    const { input, bodies } = compactionInput()
    const strategy = createCompactionStrategy('summary')
    const changed = await strategy.compact(input, 'summary')

    expect(changed).toBe(true)
    expect(input.history).toHaveLength(3)
    const summaryMessage = input.history[0]!
    expect(summaryMessage.role).toBe('user')
    expect(summaryMessage.text).toBe(
      contextSummaryMessageText('用户要求定位图层问题', [
        { role: 'user', summary: '定位图层问题' },
        { role: 'assistant', summary: '开始检查图层' }
      ])
    )
    expect(input.history.slice(1).map((message) => message.text)).toEqual(['layer result', 'latest answer'])
    expect(input.assistantSeqs.has(2)).toBe(false)
    const emitted = bodies.find((entry) => entry.body.kind === 'context.summarized')!
    expect(emitted.body).toMatchObject({
      kind: 'context.summarized',
      fromSeq: 1,
      toSeq: 2,
      summary: '用户要求定位图层问题',
      messageSummaries: [
        { role: 'user', summary: '定位图层问题' },
        { role: 'assistant', summary: '开始检查图层' }
      ],
      replaced: [
        { seq: 1, role: 'user', hash: sourceHashOf({ role: 'user', text: 'find the bug' }) },
        {
          seq: 2,
          role: 'assistant',
          hash: sourceHashOf({ role: 'assistant', text: 'looking at the layers' })
        }
      ]
    })
  })

  it('skips compaction below the auto compact threshold', async () => {
    const { input } = compactionInput({ messageBudgetTokens: 1_000_000 })
    const strategy = createCompactionStrategy('summary')
    expect(await strategy.compact(input, 'summary')).toBe(false)
    expect(input.history).toHaveLength(4)
  })
})

function persisted(seq: number, kind: AgentChunkBody['kind'], payload: unknown): PersistedAgentEvent {
  return {
    runId: 'arun_1',
    seq,
    eventId: `evt_${seq}`,
    parentRunId: null,
    schemaVersion: 'agent-chunk/1',
    eventHash: hashCanonical({ seq, kind, payload }),
    kind,
    payload,
    emittedAt: 1000
  }
}

describe('context.summarized replay', () => {
  it('replays the summary event into the same model-visible history', () => {
    const user: AgentMessage = { role: 'user', text: 'find the bug' }
    const assistant: AgentMessage = { role: 'assistant', text: 'looking at the layers' }
    const replaced = [
      { seq: 1, role: 'user', hash: sourceHashOf(user) },
      { seq: 2, role: 'assistant', hash: sourceHashOf(assistant) }
    ]
    const events: PersistedAgentEvent[] = [
      persisted(1, 'user.message', {
        message: { text: 'find the bug', images: [] },
        contextHash: 'ctx',
        contextOnly: false
      }),
      persisted(2, 'assistant.message', {
        text: 'looking at the layers',
        toolCalls: [],
        requestHash: 'request',
        toolSchemaHash: 'schema',
        request: {},
        stepIndex: 1
      }),
      persisted(3, 'context.summarized', {
        fromSeq: 1,
        toSeq: 2,
        sourceHash: hashCanonical(replaced),
        summary: '用户要求定位图层问题',
        messageSummaries: [{ role: 'user', summary: '定位图层问题' }],
        replaced
      })
    ]
    const history = rebuildHistory(events, [])
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      role: 'user',
      text: contextSummaryMessageText('用户要求定位图层问题', [{ role: 'user', summary: '定位图层问题' }])
    })
  })

  it('rejects a tampered summary source hash', () => {
    const user: AgentMessage = { role: 'user', text: 'find the bug' }
    const events: PersistedAgentEvent[] = [
      persisted(1, 'user.message', {
        message: { text: 'find the bug', images: [] },
        contextHash: 'ctx'
      }),
      persisted(2, 'context.summarized', {
        fromSeq: 1,
        toSeq: 1,
        sourceHash: 'tampered',
        summary: '摘要',
        messageSummaries: [{ role: 'user', summary: '摘要' }],
        replaced: [{ seq: 1, role: 'user', hash: sourceHashOf(user) }]
      })
    ]
    expect(() => rebuildHistory(events, [])).toThrow(AgentRuntimeError)
  })
})
