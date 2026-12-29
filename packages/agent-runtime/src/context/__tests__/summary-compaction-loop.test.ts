import { staticToolUI } from '../../operations/presentation'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../../agent/errors'
import { type AgentChunkBody } from '../../events/chunks'
import { type AgentMessage } from '../../loop/messages'
import {
  type AgentProviderGateway,
  type AgentProviderCapabilities,
  type ProviderChatInput,
  type ProviderChatResult
} from '../../ports/provider'
import { type PersistedAgentEvent } from '../../events/types'
import { createRunBudget } from '../../loop/step-budget'
import { runLoop, type AgentState } from '../../loop/engine'
import { createToolRegistry } from '../../tools/registry'
import { defineTool } from '../../tools/definition'
import { createDefaultPolicyEngine } from '../../policy/engine'
import { verifyReplay } from '../../replay/rebuild'
import type { ChunkEmitter } from '../../events/emitter'
import { createCompactionStrategy } from '../compaction-strategy'
import { createContextManager } from '../manager'

function fakeEmitter() {
  const durable: Array<PersistedAgentEvent & { body?: AgentChunkBody }> = []
  const emitter: ChunkEmitter = {
    async emit(body) {
      const seq = durable.length + 1
      const event = {
        runId: 'arun_1',
        seq,
        eventId: `evt_${seq}`,
        parentRunId: null,
        schemaVersion: 'agent-chunk/2' as const,
        surfaceOp: 'none' as const,
        eventHash: hashCanonical({ seq, body }),
        kind: body.kind,
        payload: body,
        emittedAt: 1000,
        body
      }
      durable.push(event)
    },
    state: () => ({
      lastSeq: durable.at(-1)?.seq ?? 0,
      lastHash: durable.at(-1)?.eventHash ?? null
    })
  }
  return { emitter, durable }
}

function summaryResponse() {
  return {
    text: JSON.stringify({
      summary: '已检查图层结果',
      messages: [
        { role: 'assistant', summary: '调用工具读取图层' },
        { role: 'tool', summary: '返回大段图层结果' }
      ]
    }),
    toolCalls: [],
    usage: null,
    providerRequestId: null
  }
}

function sequenceGateway(responses: ProviderChatResult[]) {
  const calls: ProviderChatInput[] = []
  const gateway: AgentProviderGateway = {
    async chat(input) {
      calls.push(input)
      const next = responses.shift()
      if (!next) throw new Error('no more mock responses')
      return next
    }
  }
  return { gateway, calls }
}

const blobTool = defineTool({
  id: 'test.blob',
  ui: staticToolUI('other', '测试工具'),
  version: '1.0.0',
  description: 'returns a large blob',
  inputSchema: z.object({}),
  outputSchema: z.object({ text: z.string() }),
  sideEffect: 'read',
  approval: 'never',
  timeoutMs: 1000,
  maxOutputBytes: 4096,
  concurrency: 'safe',
  execute: async () => ({ text: 'x'.repeat(800) })
})

function loopInput(overrides: Partial<AgentState> = {}) {
  const { emitter, durable } = fakeEmitter()
  const registry = createToolRegistry()
  registry.register(blobTool)
  const definition = {
    id: 'test.summary.loop',
    version: '1.0.0',
    kind: 'single' as const,
    systemPrompt: 'sys',
    allowedTools: ['test.blob'],
    outputSchema: z.object({ answer: z.number() }),
    proposalSchema: 'test-proposal/1',
    ambiguityHandling: 'fail_with_questions' as const,
    projection: null,
    limits: { contextBudgetTokens: 400, compactionStrategy: 'summary' as const }
  }
  const input: AgentState = {
    runId: 'arun_1',
    scope: { kind: 'artProject', id: 'artProject_1' },
    definition,
    snapshot: {},
    registry,
    gateway: {
      async chat() {
        throw new Error('gateway not set')
      }
    },
    provider: { connectionId: 'conn_1', modelId: 'm' },
    emitter,
    inbox: { claim: () => ({ steers: [], injected: [] }) },
    clock: { now: () => 1000 },
    media: {
      async resolve(assetId) {
        return {
          assetId,
          mimeType: 'image/png' as const,
          data: Buffer.from('x'),
          hash: hashCanonical(assetId)
        }
      }
    },
    budget: createRunBudget({ contextBudgetTokens: 400 }),
    signal: new AbortController().signal,
    baseHashes: {},
    invocations: {
      async begin() {
        return 'atin_1'
      },
      async mark() {},
      async recordDenied() {}
    },
    policy: createDefaultPolicyEngine(),
    isChild: false,
    assemble: async ({ history }) => ({
      messages: [{ role: 'system', text: 'sys' }, { role: 'user', text: 'go' }, ...history],
      contextHash: 'ctx',
      estimatedTokens: 1,
      truncations: []
    }),
    ...overrides
  }
  return { input, durable }
}

describe('run loop summary compaction', () => {
  it('summarizes old history and keeps the recent messages for the next model step', async () => {
    const toolCall = (id: string): ProviderChatResult => ({
      text: '',
      toolCalls: [{ id, name: 'test.blob', argumentsJson: '{}' }],
      usage: null,
      providerRequestId: null
    })
    const { gateway, calls } = sequenceGateway([
      toolCall('c1'),
      toolCall('c2'),
      summaryResponse(),
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = loopInput({ gateway })
    const outcome = await runLoop(input)
    expect(outcome.status).toBe('completed')
    expect(calls).toHaveLength(4)

    const summaryEvent = durable.find((event) => event.kind === 'context.summarized')
    expect(summaryEvent?.payload).toMatchObject({
      kind: 'context.summarized',
      summary: '已检查图层结果',
      messageSummaries: expect.arrayContaining([{ role: 'assistant', summary: '调用工具读取图层' }])
    })
    const nextMessages = calls[3]!.messages
    expect(nextMessages.some((message) => message.text.includes('## Context summary'))).toBe(true)
    const toolMessages = nextMessages.filter((message) => message.role === 'tool')
    expect(toolMessages).toHaveLength(1)
    expect(verifyReplay(durable, [])).toEqual({ ok: true })
  })
})

function managerInput(
  gateway: AgentProviderGateway,
  assemble: NonNullable<Parameters<typeof createContextManager>[0]['assemble']> = async () => ({
    messages: [],
    contextHash: 'ctx',
    estimatedTokens: 1,
    truncations: []
  }),
  capabilities: AgentProviderCapabilities | null = null
) {
  const { emitter } = fakeEmitter()
  const assistant: AgentMessage = { role: 'assistant', text: 'old answer' }
  const tool: AgentMessage = { role: 'tool', toolCallId: 'c1', text: 'old tool result' }
  const latest: AgentMessage = { role: 'assistant', text: 'latest' }
  const latestTool: AgentMessage = { role: 'tool', toolCallId: 'c2', text: 'latest tool' }
  const history = [assistant, tool, latest, latestTool]
  const origins = new WeakMap<AgentMessage, number>([
    [assistant, 1],
    [tool, 2],
    [latest, 3],
    [latestTool, 4]
  ])
  const budget = createRunBudget({})
  return createContextManager({
    definition: {
      id: 'test.manager',
      version: '1.0.0',
      kind: 'single',
      limits: {}
    } as never,
    capabilities,
    messageBudgetTokens: 10,
    snapshot: {},
    assemble,
    emitter,
    budget,
    strategy: createCompactionStrategy('summary'),
    history,
    toolResultSeqs: new Map([
      ['c1', 2],
      ['c2', 4]
    ]),
    assistantSeqs: new Map([
      [1, assistant],
      [3, latest]
    ]),
    messageEventSeq: origins,
    fromIndex: 0,
    signal: new AbortController().signal,
    summary: {
      gateway,
      provider: { connectionId: 'conn_1', modelId: 'm' },
      runId: 'arun_1',
      definitionId: 'test.manager',
      capabilities: null
    }
  })
}

describe('summary compaction circuit breaker', () => {
  it('fails with CONTEXT_BUDGET_EXCEEDED after three consecutive summary failures', async () => {
    const failing: AgentProviderGateway = {
      async chat() {
        throw new AgentRuntimeError('AGENT_OUTPUT_SCHEMA_INVALID')
      }
    }
    const manager = managerInput(failing)
    expect(await manager.compactAtStep()).toEqual({ ok: true })
    expect(await manager.compactAtStep()).toEqual({ ok: true })
    expect(await manager.compactAtStep()).toEqual({ ok: false, code: 'CONTEXT_BUDGET_EXCEEDED' })
  })

  it('calibrates thresholds with provider usage tokens', async () => {
    const ok: AgentProviderGateway = {
      async chat() {
        return summaryResponse()
      }
    }
    const manager = managerInput(ok)
    expect(manager.calibrationRatio()).toBe(1)
    manager.observeUsage({ inputTokens: 200, outputTokens: 10 }, 100)
    expect(manager.calibrationRatio()).toBe(2)
  })

  it('passes the calibrated budget to context assembly', async () => {
    const budgetTokens: number[] = []
    const ok: AgentProviderGateway = {
      async chat() {
        return summaryResponse()
      }
    }
    const manager = managerInput(ok, async (request) => {
      budgetTokens.push(request.budgetTokens)
      return { messages: [], contextHash: 'ctx', estimatedTokens: 1, truncations: [] }
    })
    manager.observeUsage({ inputTokens: 200, outputTokens: 10 }, 100)
    expect(manager.calibrationRatio()).toBe(2)
    await manager.assembleStep({ steers: [], injected: [] })
    expect(budgetTokens).toEqual([5])
  })
})

it('seeds and reports calibration through the context manager for the selected model', async () => {
  const ratios: number[] = []
  const budgetTokens: number[] = []
  const manager = managerInput(
    {
      async chat() {
        return summaryResponse()
      }
    },
    async (request) => {
      budgetTokens.push(request.budgetTokens)
      return { messages: [], contextHash: 'ctx', estimatedTokens: 1, truncations: [] }
    },
    { inputTokenEstimateRatio: 2, recordInputTokenEstimateRatio: (ratio) => ratios.push(ratio) }
  )
  await manager.assembleStep({ steers: [], injected: [] })
  expect(budgetTokens).toEqual([5])
  manager.observeUsage({ inputTokens: 600, outputTokens: 10 }, 200)
  expect(ratios).toEqual([3])
  expect(manager.calibrationRatio()).toBe(3)
})
