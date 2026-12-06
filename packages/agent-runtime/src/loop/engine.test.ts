import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { hashCanonical } from '@agent2live/contracts'
import { defineTool } from '../tools/definition'
import { createBudgetLedger } from '../budget/ledger'
import {
  AGENT_TOOL_RESULT_MESSAGE_LIMIT,
  MAX_PARALLEL_SAFE_TOOLS,
  createRunBudget,
  runLoop,
  type LoopInput
} from './engine'
import { createToolRegistry } from '../tools/registry'
import { assembleContext, DEFAULT_CONTEXT_BUDGET_TOKENS } from '../context/assembler'
import { AgentRuntimeError, validateAgentDefinition } from '../contracts'
import { compileOutputContract } from '../output/contract'
import type {
  AgentDefinition,
  AgentProviderGateway,
  ApprovalProofBindings,
  ContextProjection,
  PersistedAgentEvent,
  PolicyEngine,
  ProviderChatInput,
  ProviderChatResult,
  ToolCallRecord,
  ToolInvocationRecorder,
  ToolScope
} from '../contracts'
import { createDefaultPolicyEngine } from '../policy/engine'
import type { ApprovalGate, ApprovalRequest } from '../interaction/approval'
import { verifyReplay } from '../replay/rebuild'
import { compactedToolResultText } from '../persistence/compaction'

const outputSchema = z.object({ answer: z.number() })

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: 'test.loop',
    version: '1.0.0',
    executionMode: 'model',
    systemPolicy: 'sys',
    allowedTools: [],
    outputSchema,
    proposalSchema: 'test-proposal/1',
    ambiguityPolicy: 'fail_with_questions',
    projection: null,
    limits: { maxSteps: 4, maxWallTimeMs: 60_000, maxToolCalls: 4 },
    ...overrides
  }
}

function gatewayOf(responses: ProviderChatResult[]): {
  gateway: AgentProviderGateway
  calls: ProviderChatInput[]
} {
  const calls: ProviderChatInput[] = []
  return {
    calls,
    gateway: {
      async chat(input) {
        calls.push(input)
        const next = responses.shift()
        if (!next) throw new Error('no more mock responses')
        return next
      }
    }
  }
}

function emitterOf() {
  const durable: Array<{ kind: string; payload: unknown; seq: number; eventHash: string }> = []
  const live: Array<{ kind: string; payload: unknown }> = []
  return {
    durable,
    live,
    emitter: {
      async emit(body: { kind: string; [key: string]: unknown }) {
        if (body.kind === 'message.delta' || body.kind === 'status') {
          live.push({ kind: body.kind, payload: body })
          return
        }
        const seq = durable.length + 1
        durable.push({ kind: body.kind, payload: body, seq, eventHash: hashCanonical({ seq, body }) })
      },
      state: () => ({
        lastSeq: durable.at(-1)?.seq ?? 0,
        lastHash: durable.at(-1)?.eventHash ?? null
      })
    }
  }
}

const media = {
  resolve: async (assetId: string) => ({
    assetId,
    mimeType: 'image/png' as const,
    data: Buffer.from('x'),
    hash: hashCanonical(assetId)
  })
}

const clock = { now: () => 1000 }
const inbox = { claim: () => ({ steers: [], injected: [] }) }

type InvocationDraft = Omit<ToolCallRecord, 'id' | 'outputHash' | 'status' | 'errorCode' | 'finishedAt'>

const noopInvocations: ToolInvocationRecorder = {
  async begin() {
    return 'atin_noop'
  },
  async mark() {},
  async recordDenied() {}
}

function baseInput(overrides: Partial<LoopInput> = {}) {
  const { emitter, durable, live } = emitterOf()
  const effectiveDefinition = overrides.definition ?? definition()
  return {
    emitter,
    durable,
    live,
    input: {
      runId: 'arun_1',
      scope: { kind: 'artProject', id: 'artProject_1' },
      definition: effectiveDefinition,
      snapshot: {},
      registry: createToolRegistry(),
      emitter,
      inbox,
      clock,
      media,
      provider: { connectionId: 'conn_1', modelId: 'm' },
      budget: createRunBudget(effectiveDefinition.limits, clock),
      signal: new AbortController().signal,
      baseHashes: {},
      invocations: noopInvocations,
      policy: createDefaultPolicyEngine(),
      isChild: false,
      assemble: async ({
        definition: active,
        snapshot,
        steers,
        injected,
        history,
        outputContract
      }: Parameters<LoopInput['assemble']>[0]) => {
        const assembled = await assembleContext({
          systemPolicy: active.systemPolicy,
          projection: active.projection,
          snapshot,
          steers,
          injected,
          history,
          budgetTokens: active.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
          media,
          ...(outputContract ? { outputContract } : {})
        })
        return {
          messages: assembled.messages,
          contextHash: assembled.contextHash,
          estimatedTokens: assembled.estimatedTokens,
          truncations: assembled.truncations
        }
      },
      ...overrides
    }
  }
}

interface FixtureToolOptions {
  id: string
  concurrency: 'safe' | 'exclusive'
  sideEffect?: 'read' | 'workspace-write'
  timeoutMs?: number
}

function fixtureTool(options: FixtureToolOptions, execute: () => Promise<Record<string, unknown>>) {
  return defineTool(
    {
      id: options.id,
      version: '1.0.0',
      description: options.id,
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: options.sideEffect ?? 'read',
      approval: 'never',
      timeoutMs: options.timeoutMs ?? 5000,
      maxOutputBytes: 1024,
      concurrency: options.concurrency
    },
    execute
  )
}

describe('createRunBudget', () => {
  it('charges the shared ledger and stops when the ledger is exhausted', () => {
    const ledger = createBudgetLedger({ tokens: 10 })
    const budget = createRunBudget(definition().limits, clock, { ledger })
    budget.chargeUsage({ inputTokens: 6, outputTokens: 6, costUsd: null })
    expect(ledger.snapshot().tokens).toBe(12)
    expect(budget.check()).toBe('AGENT_BUDGET_LEDGER')
  })

  it('checks only its own counters without a ledger', () => {
    const budget = createRunBudget(definition().limits, clock)
    budget.advanceStep()
    expect(budget.check()).toBeNull()
  })

  it('continues from seeded counters without resetting the wall clock', () => {
    let now = 50_000
    const resumeClock = { now: () => now }
    const initial = { steps: 1, toolCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.5 }
    const first = createRunBudget(definition().limits, resumeClock, { initial, startedAt: 0 })
    expect(first.snapshot()).toEqual(initial)
    first.advanceStep()
    first.advanceToolCall()
    // 第二次恢复读取第一次恢复后记录的快照：计数继续累加而不是回到零。
    const second = createRunBudget(definition().limits, resumeClock, {
      initial: first.snapshot(),
      startedAt: 0
    })
    expect(second.snapshot()).toMatchObject({ steps: 2, toolCalls: 2, inputTokens: 10, outputTokens: 5 })
    now = 60_001
    // 起算点仍是 run 创建时间；若恢复重置墙钟，这里只经过 10 秒，不会耗尽。
    expect(second.check()).toBe('AGENT_BUDGET_WALLTIME')
  })

  it('counts seeded steps and tool calls against the limits', () => {
    const budget = createRunBudget({ ...definition().limits, maxSteps: 1, maxToolCalls: 1 }, clock, {
      initial: { steps: 1, toolCalls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      startedAt: clock.now()
    })
    budget.advanceStep()
    expect(budget.check()).toBe('AGENT_BUDGET_STEPS')
  })

  it('charges a shared ledger once per provider response and fails the next check at the limit', async () => {
    const registry = createToolRegistry()
    registry.register(fixtureTool({ id: 'test.ping', concurrency: 'safe' }, async () => ({})))
    const ledger = createBudgetLedger({ tokens: 5 })
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.ping', argumentsJson: '{}' }],
        usage: { inputTokens: 1, outputTokens: 1, costUsd: null },
        providerRequestId: null
      },
      {
        text: '{"answer":1}',
        toolCalls: [],
        usage: { inputTokens: 2, outputTokens: 2, costUsd: null },
        providerRequestId: null
      }
    ])
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] })
    })
    const budget = createRunBudget(definition().limits, clock, { ledger })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, budget })
    expect(outcome.status).toBe('completed')
    expect(calls).toHaveLength(2)
    // 每条 Provider 响应只记一次：1+1 与 2+2，合计 6 而不是 12。
    expect(ledger.snapshot()).toEqual({ usd: 0, tokens: 6 })
    expect(budget.check()).toBe('AGENT_BUDGET_LEDGER')
  })
})

describe('runLoop', () => {
  it('completes with a valid structured output in one step', async () => {
    const { gateway, calls } = gatewayOf([
      {
        text: '{"answer":42}',
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 2, costUsd: null },
        providerRequestId: null
      }
    ])
    const { input } = baseInput()
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({
      status: 'completed',
      output: {
        kind: 'proposal',
        proposalSchema: 'test-proposal/1',
        proposalHash: expect.any(String),
        payload: { answer: 42 }
      }
    })
    expect(calls[0]?.definitionId).toBe('test.loop')
  })

  it('uses capability-negotiated structured output and omits contract prose', async () => {
    const { gateway: baseGateway, calls } = gatewayOf([
      { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const gateway: AgentProviderGateway = {
      ...baseGateway,
      async capabilities() {
        return { structuredOutputs: true, promptCache: true, maxOutputTokens: 16_000 }
      }
    }
    const activeDefinition = definition({
      limits: { ...definition().limits, maxOutputTokens: 9_000 }
    })
    const { input, durable } = baseInput({ definition: activeDefinition })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(calls[0]).toMatchObject({
      maxTokens: 9_000,
      promptCacheKey: expect.any(String),
      responseFormat: {
        type: 'json_schema',
        name: 'agent_output',
        strict: true
      }
    })
    expect(calls[0]?.messages.some((message) => message.text.includes('The object must satisfy'))).toBe(false)
    expect(durable.find((event) => event.kind === 'assistant.message')?.payload).toMatchObject({
      request: {
        responseFormat: { type: 'json_schema' },
        maxTokens: 9_000
      }
    })
  })

  it('reports output truncation instead of treating it as a schema mistake', async () => {
    const { input } = baseInput()
    const gateway: AgentProviderGateway = {
      async chat() {
        return {
          text: '{"answer":',
          toolCalls: [],
          usage: null,
          providerRequestId: null,
          finishReason: 'length'
        }
      }
    }
    await expect(runLoop({ ...(input as unknown as LoopInput), gateway })).resolves.toEqual({
      status: 'failed',
      code: 'AGENT_OUTPUT_TRUNCATED'
    })
  })

  it('detects truncation from an unbalanced JSON body when finish_reason is missing', async () => {
    const { input } = baseInput()
    const gateway: AgentProviderGateway = {
      async chat() {
        return {
          text: '{"answer":42',
          toolCalls: [],
          usage: null,
          providerRequestId: null
        }
      }
    }
    await expect(runLoop({ ...(input as unknown as LoopInput), gateway })).resolves.toEqual({
      status: 'failed',
      code: 'AGENT_OUTPUT_TRUNCATED'
    })
  })

  it('keeps json_object on tool steps even when structured outputs are supported', async () => {
    const registry = createToolRegistry()
    registry.register(fixtureTool({ id: 'test.ping', concurrency: 'safe' }, async () => ({})))
    const { gateway: baseGateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.ping', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const gateway: AgentProviderGateway = {
      ...baseGateway,
      async capabilities() {
        return { structuredOutputs: true, promptCache: false }
      }
    }
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] })
    })
    await expect(runLoop({ ...(input as unknown as LoopInput), gateway })).resolves.toMatchObject({
      status: 'completed'
    })
    // 工具步骤必须保持 json_object：strict JSON Schema 约束的是最终 proposal。
    expect(calls.map((call) => call.responseFormat)).toEqual(['json', 'json'])
  })

  it('forwards stream deltas as ephemeral message.delta events', async () => {
    const gateway: AgentProviderGateway = {
      async chat(input) {
        input.onDelta?.('{"ans')
        input.onDelta?.('wer":1}')
        return { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { input, durable, live } = baseInput()
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    const deltas = live.filter((event) => event.kind === 'message.delta')
    expect(deltas.map((event) => (event.payload as { text: string }).text)).toEqual(['{"ans', 'wer":1}'])
    expect(durable.filter((event) => event.kind === 'message.delta')).toHaveLength(0)
    const assistant = durable.filter((event) => event.kind === 'assistant.message')
    expect(assistant).toHaveLength(1)
    expect(assistant[0]?.payload).toMatchObject({ text: '{"answer":1}' })
  })

  it('never executes a tool call from partial streamed arguments', async () => {
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.stream',
          version: '1.0.0',
          description: '流式工具',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({}),
          sideEffect: 'read',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return {}
        }
      )
    )
    const responses: ProviderChatResult[] = [
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.stream', argumentsJson: '{"value":' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ]
    let step = 0
    const gateway: AgentProviderGateway = {
      async chat(input) {
        step += 1
        if (step === 1) input.onDelta?.('{"value":')
        return responses[step - 1]!
      }
    }
    const { input, durable, live } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.stream'] })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(0)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      callId: 'c1',
      result: { ok: false, code: 'TOOL_INPUT_INVALID' }
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    // 流式片段只有文本帧：工具调用只能来自完整结果，不能从增量里出现。
    expect(live.every((event) => event.kind === 'message.delta' || event.kind === 'status')).toBe(true)
    expect(durable.find((event) => event.kind === 'assistant.message')?.payload).toMatchObject({
      text: '',
      toolCalls: [{ id: 'c1', name: 'test.stream', argumentsJson: '{"value":' }]
    })
  })

  it('folds a tool batch whose combined results exceed the message limit', async () => {
    const output = 'x'.repeat(Math.floor(AGENT_TOOL_RESULT_MESSAGE_LIMIT * 0.6))
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.large',
          version: '1.0.0',
          description: 'large',
          inputSchema: z.object({ id: z.string() }),
          outputSchema: z.object({ text: z.string() }),
          sideEffect: 'read',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: AGENT_TOOL_RESULT_MESSAGE_LIMIT,
          concurrency: 'safe'
        },
        async () => ({ text: output })
      )
    )
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'test.large', argumentsJson: '{"id":"a"}' },
          { id: 'c2', name: 'test.large', argumentsJson: '{"id":"b"}' }
        ],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.large'] })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    // 超预算的批次改为折叠最早的结果：run 继续，模型可凭 callId 读回原文。
    const compaction = durable.find((event) => event.kind === 'context.compacted')?.payload as
      | { replacedCallIds: string[] }
      | undefined
    expect(compaction?.replacedCallIds).toEqual(['c1'])
    const toolMessages = calls[1]!.messages.filter((message) => message.role === 'tool')
    expect(toolMessages[0]?.text).toBe(compactedToolResultText('c1'))
    expect(toolMessages[1]?.text).toContain('"ok":true')
    expect(verifyReplay(durable as PersistedAgentEvent[], [])).toEqual({ ok: true })
  })

  it('emits start and completion checkpoints with base hashes', async () => {
    const { gateway } = gatewayOf([
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({ baseHashes: { draft: 'd'.repeat(64) } })
    await runLoop({ ...(input as unknown as LoopInput), gateway })
    const checkpoint = durable.find((event) => event.kind === 'checkpoint') as {
      payload: {
        baseHashes: Record<string, string>
        stepIndex: number
        budget: Record<string, number>
        snapshotRefHash: string | null
      }
    }
    expect(checkpoint.payload.baseHashes).toEqual({ draft: 'd'.repeat(64) })
    expect(checkpoint.payload.stepIndex).toBe(1)
    expect(checkpoint.payload).toMatchObject({ lastSeq: 0, lastHash: null, projection: null })
    expect(checkpoint.payload.budget).toEqual({
      steps: 1,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0
    })
    expect(checkpoint.payload.snapshotRefHash).toBeNull()

    const proposal = durable.find((event) => event.kind === 'proposal')
    const completion = durable.at(-1) as {
      kind: string
      payload: {
        baseHashes: Record<string, string>
        stepIndex: number
        lastSeq: number
        lastHash: string | null
      }
    }
    expect(durable.filter((event) => event.kind === 'checkpoint')).toHaveLength(2)
    expect(completion.kind).toBe('checkpoint')
    expect(completion.payload).toMatchObject({ baseHashes: { draft: 'd'.repeat(64) }, stepIndex: 2 })
    expect(completion.payload.lastSeq).toBe(proposal?.seq)
    expect(completion.payload.lastHash).toBe(proposal?.eventHash)
  })

  it('records cumulative budget counters and the snapshot hash in every checkpoint', async () => {
    const registry = createToolRegistry()
    registry.register(fixtureTool({ id: 'test.ping', concurrency: 'safe' }, async () => ({})))
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.ping', argumentsJson: '{}' }],
        usage: { inputTokens: 1, outputTokens: 2, costUsd: 0.5 },
        providerRequestId: null
      },
      {
        text: '{"answer":1}',
        toolCalls: [],
        usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.25 },
        providerRequestId: null
      }
    ])
    const snapshotRefHash = 'f'.repeat(64)
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] }),
      snapshotRefHash
    })
    await runLoop({ ...(input as unknown as LoopInput), gateway })
    const checkpoints = durable.filter((event) => event.kind === 'checkpoint') as Array<{
      payload: { budget: Record<string, number>; snapshotRefHash: string | null }
    }>
    expect(checkpoints).toHaveLength(3)
    expect(checkpoints.map((event) => event.payload.snapshotRefHash)).toEqual([
      snapshotRefHash,
      snapshotRefHash,
      snapshotRefHash
    ])
    expect(checkpoints[0]!.payload.budget).toEqual({
      steps: 1,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0
    })
    expect(checkpoints[1]!.payload.budget).toEqual({
      steps: 2,
      toolCalls: 1,
      inputTokens: 1,
      outputTokens: 2,
      costUsd: 0.5
    })
    expect(checkpoints[2]!.payload.budget).toEqual({
      steps: 2,
      toolCalls: 1,
      inputTokens: 4,
      outputTokens: 6,
      costUsd: 0.75
    })
  })

  it('accepts JSON wrapped in prose or code fences', async () => {
    const { gateway } = gatewayOf([
      {
        text: '```json\n{"answer":7}\n```',
        toolCalls: [],
        usage: null,
        providerRequestId: null
      }
    ])
    const { input } = baseInput()
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toMatchObject({
      status: 'completed',
      output: { kind: 'proposal', payload: { answer: 7 } }
    })
  })

  it('marks injected context as the inject message source', async () => {
    const { gateway } = gatewayOf([
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      inbox: { claim: () => ({ steers: [], injected: ['locked layer A'] }) }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    const userMessage = durable.find((event) => event.kind === 'user.message')
    expect(userMessage?.payload).toMatchObject({ source: 'inject' })
  })

  it('executes a tool call then produces the final output', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.double',
          version: '1.0.0',
          description: '翻倍',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async (value) => ({ value: value.value * 2 })
      )
    )
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.double', argumentsJson: '{"value":21}' }],
        usage: { inputTokens: 1, outputTokens: 1, costUsd: null },
        providerRequestId: null
      },
      {
        text: '{"answer":42}',
        toolCalls: [],
        usage: { inputTokens: 2, outputTokens: 2, costUsd: null },
        providerRequestId: null
      }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.double'] })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(calls).toHaveLength(2)
    expect(calls[1]!.messages.some((message) => message.role === 'tool' && message.toolCallId === 'c1')).toBe(
      true
    )
    const kinds = durable.map((event) => event.kind)
    expect(kinds).toEqual([
      'checkpoint',
      'user.message',
      'usage',
      'assistant.message',
      'tool.call.requested',
      'tool.call.prepared',
      'tool.call.decided',
      'tool.call.started',
      'tool.call.completed',
      'tool.result',
      'checkpoint',
      'user.message',
      'usage',
      'assistant.message',
      'proposal',
      'checkpoint'
    ])
  })

  it('emits request hashes that replay from the durable message events', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.double',
          version: '1.0.0',
          description: '翻倍',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async (value) => ({ value: value.value * 2 })
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.double', argumentsJson: '{"value":21}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.double'] })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    const events = durable.map((event) => ({
      seq: event.seq,
      kind: event.kind,
      payload: event.payload
    })) as unknown as PersistedAgentEvent[]
    expect(verifyReplay(events)).toEqual({ ok: true })
  })

  it('resends only the current projection after a tool result', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.double',
          version: '1.0.0',
          description: '翻倍',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async (value) => ({ value: value.value * 2 })
      )
    )
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.double', argumentsJson: '{"value":21}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const projection: ContextProjection = {
      id: 'test.projection',
      version: '1',
      project: () => [{ id: 'state', kind: 'summary', text: 'projection-marker-unique' }]
    }
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.double'], projection })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    const secondRequest = calls[1]!
    expect(
      secondRequest.messages.filter((message) => message.text.includes('projection-marker-unique'))
    ).toHaveLength(1)
    expect(secondRequest.messages.map((message) => message.role)).toEqual([
      'system',
      'assistant',
      'tool',
      'user'
    ])
  })

  it('records every tool invocation from prepared through outcome', async () => {
    const begins: InvocationDraft[] = []
    const marks: Array<{ id: string; status: string }> = []
    const recorder = {
      async begin(record: InvocationDraft) {
        begins.push(record)
        return `atin_${begins.length}`
      },
      async mark(id: string, status: string) {
        marks.push({ id, status })
      },
      async recordDenied() {}
    }
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.ok',
          version: '1.0.0',
          description: '成功',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => ({ value: 1 })
      )
    )
    registry.register(
      defineTool(
        {
          id: 'test.bad',
          version: '1.0.0',
          description: '抛错',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          throw new Error('boom')
        }
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'test.ok', argumentsJson: '{}' },
          { id: 'c2', name: 'test.bad', argumentsJson: '{}' }
        ],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ok', 'test.bad'] }),
      invocations: recorder
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(begins).toHaveLength(2)
    expect(begins.map(({ toolId, toolVersion, callId }) => ({ toolId, toolVersion, callId }))).toEqual([
      { toolId: 'test.ok', toolVersion: '1.0.0', callId: 'c1' },
      { toolId: 'test.bad', toolVersion: '1.0.0', callId: 'c2' }
    ])
    for (const begin of begins) {
      expect(begin.inputHash).toMatch(/^[0-9a-f]{64}$/)
      expect(typeof begin.startedAt).toBe('number')
    }
    // 两个调用同属一个 safe 批：started 先按调用顺序全部落库，终态再按调用顺序回填。
    expect(marks).toEqual([
      { id: 'atin_1', status: 'started' },
      { id: 'atin_2', status: 'started' },
      { id: 'atin_1', status: 'succeeded' },
      { id: 'atin_2', status: 'failed' }
    ])
  })

  it('runs consecutive safe tools concurrently but records results in call order', async () => {
    const registry = createToolRegistry()
    const started: string[] = []
    let releaseSlow: () => void = () => undefined
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    registry.register(
      defineTool(
        {
          id: 'test.slow',
          version: '1.0.0',
          description: '慢但安全',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'read',
          approval: 'never',
          timeoutMs: 5000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          started.push('slow-start')
          await slow
          return {}
        }
      )
    )
    registry.register(
      defineTool(
        {
          id: 'test.fast',
          version: '1.0.0',
          description: '快且安全',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'read',
          approval: 'never',
          timeoutMs: 5000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          started.push('fast-start')
          return {}
        }
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'test.slow', argumentsJson: '{}' },
          { id: 'c2', name: 'test.fast', argumentsJson: '{}' }
        ],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.slow', 'test.fast'] })
    })
    const run = runLoop({ ...(input as unknown as LoopInput), gateway })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toEqual(['slow-start', 'fast-start'])
    releaseSlow()
    const outcome = await run
    expect(outcome.status).toBe('completed')
    const resultCalls = durable
      .filter((event) => event.kind === 'tool.result')
      .map((event) => (event.payload as { callId: string }).callId)
    expect(resultCalls).toEqual(['c1', 'c2'])
  })

  it('completes started safe calls and records their results when interrupted mid-batch', async () => {
    const registry = createToolRegistry()
    const controller = new AbortController()
    const started: string[] = []
    const makeTool = (id: string) =>
      defineTool(
        {
          id,
          version: '1.0.0',
          description: id,
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'read',
          approval: 'never',
          timeoutMs: 5000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          started.push(id)
          await new Promise<void>((resolve) => {
            if (controller.signal.aborted) {
              resolve()
              return
            }
            controller.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return {}
        }
      )
    registry.register(makeTool('test.one'))
    registry.register(makeTool('test.two'))
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'test.one', argumentsJson: '{}' },
          { id: 'c2', name: 'test.two', argumentsJson: '{}' }
        ],
        usage: null,
        providerRequestId: null
      }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.one', 'test.two'] }),
      signal: controller.signal
    })
    const run = runLoop({ ...(input as unknown as LoopInput), gateway })
    for (let attempt = 0; attempt < 200 && started.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(started).toEqual(['test.one', 'test.two'])
    controller.abort()
    expect(await run).toEqual({ status: 'cancelled' })
    const completed = durable
      .filter((event) => event.kind === 'tool.call.completed')
      .map((event) => (event.payload as { callId: string }).callId)
    expect(completed).toEqual(['c1', 'c2'])
    const results = durable
      .filter((event) => event.kind === 'tool.result')
      .map((event) => (event.payload as { callId: string }).callId)
    expect(results).toEqual(['c1', 'c2'])
  })

  it('runs an exclusive tool as a barrier between ordered safe batches', async () => {
    const registry = createToolRegistry()
    const log: string[] = []
    let safeActive = 0
    let exclusiveActive = 0
    let overlapped = false
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5))
    registry.register(
      fixtureTool({ id: 'test.safeFirst', concurrency: 'safe' }, async () => {
        if (exclusiveActive > 0) overlapped = true
        safeActive += 1
        log.push('first-start')
        await pause()
        log.push('first-end')
        safeActive -= 1
        return {}
      })
    )
    registry.register(
      fixtureTool({ id: 'test.exclusive', concurrency: 'exclusive' }, async () => {
        if (safeActive > 0) overlapped = true
        exclusiveActive += 1
        log.push('exclusive-start')
        await pause()
        log.push('exclusive-end')
        exclusiveActive -= 1
        return {}
      })
    )
    registry.register(
      fixtureTool({ id: 'test.safeAfter', concurrency: 'safe' }, async () => {
        if (exclusiveActive > 0) overlapped = true
        log.push('after-start')
        log.push('after-end')
        return {}
      })
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'test.safeFirst', argumentsJson: '{}' },
          { id: 'c2', name: 'test.exclusive', argumentsJson: '{}' },
          { id: 'c3', name: 'test.safeAfter', argumentsJson: '{}' }
        ],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({
        allowedTools: ['test.safeFirst', 'test.exclusive', 'test.safeAfter']
      })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(overlapped).toBe(false)
    expect(log).toEqual([
      'first-start',
      'first-end',
      'exclusive-start',
      'exclusive-end',
      'after-start',
      'after-end'
    ])
    const startedCalls = durable
      .filter((event) => event.kind === 'tool.call.started')
      .map((event) => (event.payload as { callId: string }).callId)
    expect(startedCalls).toEqual(['c1', 'c2', 'c3'])
  })

  it('records a denied call inside a safe batch in order without executing it', async () => {
    const registry = createToolRegistry()
    const executions: string[] = []
    registry.register(
      fixtureTool({ id: 'test.first', concurrency: 'safe' }, async () => {
        executions.push('first')
        return {}
      })
    )
    registry.register(
      fixtureTool({ id: 'test.denied', concurrency: 'safe' }, async () => {
        executions.push('denied')
        return {}
      })
    )
    registry.register(
      fixtureTool({ id: 'test.third', concurrency: 'safe' }, async () => {
        executions.push('third')
        return {}
      })
    )
    const policy: PolicyEngine = {
      decide: (context) =>
        context.tool.id === 'test.denied'
          ? { outcome: 'deny', rule: 'SCOPE_KIND', code: 'TOOL_SCOPE_DENIED' }
          : { outcome: 'allow', rule: 'DEFAULT_ALLOW' }
    }
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'test.first', argumentsJson: '{}' },
          { id: 'c2', name: 'test.denied', argumentsJson: '{}' },
          { id: 'c3', name: 'test.third', argumentsJson: '{}' }
        ],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      policy,
      definition: definition({ allowedTools: ['test.first', 'test.denied', 'test.third'] })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toEqual(['first', 'third'])
    const results = durable.filter((event) => event.kind === 'tool.result')
    expect(results.map((event) => (event.payload as { callId: string }).callId)).toEqual(['c1', 'c2', 'c3'])
    expect(results[1]?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_SCOPE_DENIED' }
    })
    const startedCalls = durable
      .filter((event) => event.kind === 'tool.call.started')
      .map((event) => (event.payload as { callId: string }).callId)
    expect(startedCalls).toEqual(['c1', 'c3'])
    const toolMessages = calls[1]?.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.toolCallId)
    expect(toolMessages).toEqual(['c1', 'c2', 'c3'])
  })

  it('stops later batches after an unknown outcome but records the exhausted batch in order', async () => {
    const registry = createToolRegistry()
    const executions: string[] = []
    for (const id of ['test.a', 'test.b', 'test.d', 'test.later']) {
      registry.register(
        fixtureTool({ id, concurrency: 'safe' }, async () => {
          executions.push(id)
          return {}
        })
      )
    }
    registry.register(
      fixtureTool(
        { id: 'test.unknown', concurrency: 'safe', sideEffect: 'workspace-write', timeoutMs: 5 },
        async () => {
          executions.push('unknown')
          return new Promise<Record<string, unknown>>(() => undefined)
        }
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'test.a', argumentsJson: '{}' },
          { id: 'c2', name: 'test.b', argumentsJson: '{}' },
          { id: 'c3', name: 'test.unknown', argumentsJson: '{}' },
          { id: 'c4', name: 'test.d', argumentsJson: '{}' },
          { id: 'c5', name: 'test.later', argumentsJson: '{}' }
        ],
        usage: null,
        providerRequestId: null
      }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({
        allowedTools: ['test.a', 'test.b', 'test.unknown', 'test.d', 'test.later'],
        limits: { maxSteps: 4, maxWallTimeMs: 60_000, maxToolCalls: 10 }
      })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'unknown_outcome', code: 'TOOL_TIMEOUT' })
    expect(executions).toEqual(['test.a', 'test.b', 'unknown', 'test.d'])
    const resultCalls = durable
      .filter((event) => event.kind === 'tool.result')
      .map((event) => (event.payload as { callId: string }).callId)
    expect(resultCalls).toEqual(['c1', 'c2', 'c3', 'c4'])
    expect(durable.find((event) => event.kind === 'error')?.payload).toMatchObject({
      code: 'TOOL_TIMEOUT',
      retryable: false
    })
  })

  it('caps a concurrent safe batch at MAX_PARALLEL_SAFE_TOOLS', async () => {
    expect(MAX_PARALLEL_SAFE_TOOLS).toBe(4)
    const registry = createToolRegistry()
    const started: number[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    registry.register(
      fixtureTool({ id: 'test.safe', concurrency: 'safe' }, async () => {
        started.push(started.length)
        await gate
        return {}
      })
    )
    const toolCalls = Array.from({ length: 5 }, (_, index) => ({
      id: `c${index + 1}`,
      name: 'test.safe',
      argumentsJson: '{}'
    }))
    const { gateway } = gatewayOf([
      { text: '', toolCalls, usage: null, providerRequestId: null },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      registry,
      definition: definition({
        allowedTools: ['test.safe'],
        limits: { maxSteps: 4, maxWallTimeMs: 60_000, maxToolCalls: 10 }
      })
    })
    const run = runLoop({ ...(input as unknown as LoopInput), gateway })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toEqual([0, 1, 2, 3])
    release()
    const outcome = await run
    expect(outcome.status).toBe('completed')
    expect(started).toEqual([0, 1, 2, 3, 4])
  })

  it('records a policy denial without creating an execution lifecycle', async () => {
    const begins: InvocationDraft[] = []
    const marks: string[] = []
    const denied: Array<{ rule: string; errorCode: string; callId: string }> = []
    const recorder: ToolInvocationRecorder = {
      async begin(record) {
        begins.push(record)
        return 'atin_denied'
      },
      async mark(_id, status) {
        marks.push(status)
      },
      async recordDenied(_prepared, input) {
        denied.push(input)
      }
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.denied',
          version: '1.0.0',
          description: '策略拒绝',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'read',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return {}
        }
      )
    )
    const denyPolicy: PolicyEngine = {
      decide: () => ({ outcome: 'deny', rule: 'SCOPE_KIND', code: 'TOOL_SCOPE_DENIED' })
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.denied', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.denied'] }),
      invocations: recorder,
      policy: denyPolicy
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(0)
    expect(begins).toHaveLength(0)
    expect(marks).toEqual([])
    expect(denied).toEqual([{ callId: 'c1', rule: 'SCOPE_KIND', errorCode: 'TOOL_SCOPE_DENIED' }])
    expect(durable.find((event) => event.kind === 'tool.call.decided')?.payload).toMatchObject({
      callId: 'c1',
      outcome: 'deny',
      rule: 'SCOPE_KIND'
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_SCOPE_DENIED', detail: null }
    })
  })

  it('fails closed when approval is required without a gate', async () => {
    let executions = 0
    const marks: Array<{ id: string; status: string }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_gated'
      },
      async mark(id, status) {
        marks.push({ id, status })
      },
      async recordDenied() {}
    }
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.gated',
          version: '1.0.0',
          description: '需要审批',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'workspace-write',
          approval: 'always',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return {}
        }
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.gated', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.gated'] }),
      invocations: recorder
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(0)
    expect(marks).toEqual([{ id: 'atin_gated', status: 'denied' }])
    expect(durable.find((event) => event.kind === 'tool.call.decided')?.payload).toMatchObject({
      callId: 'c1',
      outcome: 'require_approval',
      rule: 'APPROVAL_ALWAYS'
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_APPROVAL_DENIED', detail: null }
    })
  })

  it('executes an approved call after the pending state', async () => {
    const marks: Array<{ id: string; status: string }> = []
    const requests: ApprovalRequest[] = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_gated'
      },
      async mark(id, status) {
        marks.push({ id, status })
      },
      async recordDenied() {}
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.gated',
          version: '1.0.0',
          description: '需要审批',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'always',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request(input) {
        requests.push(input)
        return { decision: 'approved', proofId: null }
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.gated', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.gated'] }),
      invocations: recorder,
      approvalGate: gate
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(1)
    expect(marks.map(({ status }) => status)).toEqual(['pending_approval', 'started', 'succeeded'])
    expect(requests[0]).toMatchObject({
      runId: 'arun_1',
      toolCallRecordId: 'atin_gated',
      toolId: 'test.gated',
      toolCallId: 'c1',
      requiresProof: false,
      stateHash: hashCanonical({})
    })
    expect(requests[0]?.inputHash).toMatch(/^[0-9a-f]{64}$/)
    expect(requests[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('resolves the scope binding before deciding and audits the rule', async () => {
    const resolutions: Array<{ input: unknown; run: { id: string; scope: { kind: string; id: string } } }> =
      []
    const scope: ToolScope = {
      kinds: ['artProject'],
      requiresBase: true,
      async resolveBinding(input, context) {
        resolutions.push({ input, run: context.run })
        return {
          rootScope: { kind: 'artProject', id: 'artProject_1' },
          resource: { kind: 'layer', id: 'L1', baseHash: 'b'.repeat(64) }
        }
      }
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.scoped',
          version: '1.0.0',
          description: '作用域工具',
          inputSchema: z.object({ layerId: z.string() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'read',
          approval: 'never',
          scope,
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.scoped', argumentsJson: '{"layerId":"L1"}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.scoped'] }),
      baseHashes: { artProject: 'b'.repeat(64) }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(1)
    expect(resolutions).toEqual([
      { input: { layerId: 'L1' }, run: { id: 'arun_1', scope: { kind: 'artProject', id: 'artProject_1' } } }
    ])
    expect(durable.find((event) => event.kind === 'tool.call.decided')?.payload).toMatchObject({
      callId: 'c1',
      outcome: 'allow',
      rule: 'DEFAULT_ALLOW'
    })
  })

  it('denies a binding that resolves outside the run scope without executing', async () => {
    const denied: Array<{ rule: string; errorCode: string; callId: string }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_unused'
      },
      async mark() {},
      async recordDenied(_prepared, input) {
        denied.push(input)
      }
    }
    const scope: ToolScope = {
      kinds: ['artProject'],
      requiresBase: false,
      async resolveBinding() {
        return {
          rootScope: { kind: 'artProject', id: 'artProject_2' },
          resource: { kind: 'layer', id: 'L1', baseHash: null }
        }
      }
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.foreign',
          version: '1.0.0',
          description: '越权工具',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'read',
          approval: 'never',
          scope,
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return {}
        }
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.foreign', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.foreign'] }),
      invocations: recorder
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(0)
    expect(denied).toEqual([{ callId: 'c1', rule: 'SCOPE_KIND', errorCode: 'TOOL_SCOPE_DENIED' }])
    expect(durable.find((event) => event.kind === 'tool.call.decided')?.payload).toMatchObject({
      outcome: 'deny',
      rule: 'SCOPE_KIND'
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_SCOPE_DENIED', detail: null }
    })
  })

  it('treats a throwing resolveBinding as a scope denial', async () => {
    const denied: Array<{ rule: string; errorCode: string; callId: string }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_unused'
      },
      async mark() {},
      async recordDenied(_prepared, input) {
        denied.push(input)
      }
    }
    const scope: ToolScope = {
      kinds: ['artProject'],
      requiresBase: false,
      async resolveBinding() {
        throw new AgentRuntimeError('TOOL_SCOPE_DENIED')
      }
    }
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.unresolved',
          version: '1.0.0',
          description: '绑定解析失败',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'read',
          approval: 'never',
          scope,
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => ({})
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.unresolved', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.unresolved'] }),
      invocations: recorder
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(denied).toEqual([{ callId: 'c1', rule: 'SCOPE_KIND', errorCode: 'TOOL_SCOPE_DENIED' }])
  })

  it('revalidates scope and base after approval and denies a changed base', async () => {
    let resolutions = 0
    const scope: ToolScope = {
      kinds: ['artProject'],
      requiresBase: true,
      async resolveBinding() {
        resolutions += 1
        return {
          rootScope: { kind: 'artProject', id: 'artProject_1' },
          resource: {
            kind: 'layer',
            id: 'L1',
            baseHash: resolutions === 1 ? 'b'.repeat(64) : 'c'.repeat(64)
          }
        }
      }
    }
    const marks: Array<{
      id: string
      status: string
      patch: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_gated'
      },
      async mark(id, status, patch) {
        marks.push({ id, status, patch })
      },
      async recordDenied() {}
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.changed',
          version: '1.0.0',
          description: '基底会变化',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'always',
          scope,
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved', proofId: null }
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.changed', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.changed'] }),
      invocations: recorder,
      approvalGate: gate,
      baseHashes: { artProject: 'b'.repeat(64) }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(resolutions).toBe(2)
    expect(executions).toBe(0)
    expect(marks.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'atin_gated', status: 'pending_approval' },
      { id: 'atin_gated', status: 'denied' }
    ])
    expect(marks[1]?.patch).toMatchObject({ errorCode: 'TOOL_BASE_MISMATCH', finishedAt: 1000 })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_BASE_MISMATCH', detail: null }
    })
    expect(
      durable.filter((event) => event.kind === 'tool.call.decided').map((event) => event.payload)
    ).toMatchObject([
      { outcome: 'require_approval', rule: 'APPROVAL_ALWAYS' },
      { outcome: 'deny', rule: 'SCOPE_BASE_MISMATCH' }
    ])
  })

  it('consumes the server proof after re-validation before executing', async () => {
    const consumed: Array<{ proofId: string; bindings: ApprovalProofBindings }> = []
    const marks: Array<{ id: string; status: string }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_proof'
      },
      async mark(id, status) {
        marks.push({ id, status })
      },
      async recordDenied() {}
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.proof',
          version: '1.0.0',
          description: '需要一次性证明',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'never',
          proof: 'required',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved', proofId: 'aprf_1' }
      },
      async consumeProof(proofId, bindings) {
        consumed.push({ proofId, bindings })
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.proof', argumentsJson: '{"value":1}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.proof'] }),
      invocations: recorder,
      approvalGate: gate
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(1)
    expect(consumed).toEqual([
      {
        proofId: 'aprf_1',
        bindings: {
          toolCallId: 'c1',
          stateHash: hashCanonical({}),
          contentHash: hashCanonical({ value: 1 })
        }
      }
    ])
    expect(marks.map(({ status }) => status)).toEqual(['pending_approval', 'started', 'succeeded'])
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(true)
  })

  it('denies a proof-required call when the gate returns no proof', async () => {
    const marks: Array<{
      id: string
      status: string
      patch: { errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_proof'
      },
      async mark(id, status, patch) {
        marks.push({ id, status, patch })
      },
      async recordDenied() {}
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.proof',
          version: '1.0.0',
          description: '需要一次性证明',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'never',
          proof: 'required',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved', proofId: null }
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.proof', argumentsJson: '{"value":1}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.proof'] }),
      invocations: recorder,
      approvalGate: gate
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(0)
    expect(marks.map(({ status }) => status)).toEqual(['pending_approval', 'denied'])
    expect(marks[1]?.patch).toMatchObject({
      errorCode: 'AGENT_APPROVAL_PROOF_INVALID',
      finishedAt: 1000
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'AGENT_APPROVAL_PROOF_INVALID', detail: null }
    })
  })

  it('denies a proof-required call when proof consumption fails', async () => {
    const marks: Array<{
      id: string
      status: string
      patch: { errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_proof'
      },
      async mark(id, status, patch) {
        marks.push({ id, status, patch })
      },
      async recordDenied() {}
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.proof',
          version: '1.0.0',
          description: '需要一次性证明',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'never',
          proof: 'required',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved', proofId: 'aprf_1' }
      },
      async consumeProof() {
        throw new AgentRuntimeError('AGENT_APPROVAL_PROOF_REUSED')
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.proof', argumentsJson: '{"value":1}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.proof'] }),
      invocations: recorder,
      approvalGate: gate
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(0)
    expect(marks.map(({ status }) => status)).toEqual(['pending_approval', 'denied'])
    expect(marks[1]?.patch).toMatchObject({
      errorCode: 'AGENT_APPROVAL_PROOF_REUSED',
      finishedAt: 1000
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'AGENT_APPROVAL_PROOF_REUSED', detail: null }
    })
  })

  it('keeps the proof unconsumed when post-approval revalidation denies', async () => {
    let resolutions = 0
    const scope: ToolScope = {
      kinds: ['artProject'],
      requiresBase: true,
      async resolveBinding() {
        resolutions += 1
        return {
          rootScope: { kind: 'artProject', id: 'artProject_1' },
          resource: {
            kind: 'layer',
            id: 'L1',
            baseHash: resolutions === 1 ? 'b'.repeat(64) : 'c'.repeat(64)
          }
        }
      }
    }
    const marks: Array<{
      id: string
      status: string
      patch: { errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_proof'
      },
      async mark(id, status, patch) {
        marks.push({ id, status, patch })
      },
      async recordDenied() {}
    }
    let executions = 0
    const consumed: string[] = []
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.proofChanged',
          version: '1.0.0',
          description: '需要证明且基底会变化',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'never',
          proof: 'required',
          scope,
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved', proofId: 'aprf_1' }
      },
      async consumeProof(proofId) {
        consumed.push(proofId)
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.proofChanged', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.proofChanged'] }),
      invocations: recorder,
      approvalGate: gate,
      baseHashes: { artProject: 'b'.repeat(64) }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    expect(resolutions).toBe(2)
    expect(executions).toBe(0)
    expect(consumed).toEqual([])
    expect(marks.map(({ status }) => status)).toEqual(['pending_approval', 'denied'])
    expect(marks[1]?.patch).toMatchObject({ errorCode: 'TOOL_BASE_MISMATCH' })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(
      durable.filter((event) => event.kind === 'tool.call.decided').map((event) => event.payload)
    ).toMatchObject([
      { outcome: 'require_approval', rule: 'PROOF_REQUIRED' },
      { outcome: 'deny', rule: 'SCOPE_BASE_MISMATCH' }
    ])
  })

  it('cancels after approval and before revalidation without executing', async () => {
    const controller = new AbortController()
    const marks: Array<{
      id: string
      status: string
      patch: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_gated'
      },
      async mark(id, status, patch) {
        marks.push({ id, status, patch })
      },
      async recordDenied() {}
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.gated',
          version: '1.0.0',
          description: '需要审批',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'always',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request() {
        // 批准返回前中断：run 不能再进入重验、证明消费或执行。
        controller.abort()
        return { decision: 'approved', proofId: null }
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.gated', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.gated'] }),
      invocations: recorder,
      approvalGate: gate,
      signal: controller.signal
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'cancelled' })
    expect(executions).toBe(0)
    expect(marks.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'atin_gated', status: 'pending_approval' },
      { id: 'atin_gated', status: 'denied' }
    ])
    expect(marks[1]?.patch).toMatchObject({
      errorCode: 'AGENT_RUN_CANCELLED',
      finishedAt: 1000
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'AGENT_RUN_CANCELLED', detail: null }
    })
  })

  it('cancels after proof consumption and before start without executing', async () => {
    const controller = new AbortController()
    const marks: Array<{
      id: string
      status: string
      patch: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_proof'
      },
      async mark(id, status, patch) {
        marks.push({ id, status, patch })
      },
      async recordDenied() {}
    }
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.proof',
          version: '1.0.0',
          description: '需要一次性证明',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'never',
          proof: 'required',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved', proofId: 'aprf_1' }
      },
      async consumeProof() {
        controller.abort()
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.proof', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.proof'] }),
      invocations: recorder,
      approvalGate: gate,
      signal: controller.signal
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'cancelled' })
    expect(executions).toBe(0)
    expect(marks.map(({ status }) => status)).toEqual(['pending_approval', 'denied'])
    expect(marks[1]?.patch).toMatchObject({ errorCode: 'AGENT_RUN_CANCELLED' })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'AGENT_RUN_CANCELLED', detail: null }
    })
  })

  it('marks the invocation denied when the approval gate fails', async () => {
    const marks: Array<{
      id: string
      status: string
      patch: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recorder: ToolInvocationRecorder = {
      async begin() {
        return 'atin_gated'
      },
      async mark(id, status, patch) {
        marks.push({ id, status, patch })
      },
      async recordDenied() {}
    }
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.gated',
          version: '1.0.0',
          description: '需要审批',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'always',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => ({ value: 1 })
      )
    )
    const gate: ApprovalGate = {
      async request() {
        throw new AgentRuntimeError('AGENT_APPROVAL_STORE_FAILED')
      }
    }
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.gated', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      }
    ])
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.gated'] }),
      invocations: recorder,
      approvalGate: gate
    })
    await expect(runLoop({ ...(input as unknown as LoopInput), gateway })).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_STORE_FAILED'
    })
    expect(marks.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 'atin_gated', status: 'pending_approval' },
      { id: 'atin_gated', status: 'denied' }
    ])
    expect(marks[1]?.patch).toMatchObject({
      errorCode: 'AGENT_APPROVAL_STORE_FAILED',
      finishedAt: 1000
    })
  })

  it('fails when the final output violates the schema', async () => {
    const { gateway } = gatewayOf([
      { text: '{"nope":true}', toolCalls: [], usage: null, providerRequestId: null },
      { text: '{"nope":true}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput()
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_OUTPUT_SCHEMA_INVALID' })
  })

  it('repairs a schema-invalid output with precise issues', async () => {
    const { gateway, calls } = gatewayOf([
      { text: '{"answer":"wrong"}', toolCalls: [], usage: null, providerRequestId: null },
      { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      definition: definition({ outputRepairAttempts: 1 })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toMatchObject({ status: 'completed', output: { payload: { answer: 42 } } })
    expect(calls).toHaveLength(2)
    expect(
      calls[1]?.messages.some(
        (message) =>
          message.role === 'user' && message.text.includes('answer') && message.text.includes('invalid_type')
      )
    ).toBe(true)
    expect(
      calls[1]?.messages.some(
        (message) =>
          message.role === 'user' &&
          message.text.includes('Field schemas') &&
          message.text.includes('"type":"number"')
      )
    ).toBe(true)
    expect(durable.find((event) => event.kind === 'output.rejected')?.payload).toMatchObject({
      attempt: 1,
      issues: [expect.objectContaining({ path: 'answer', code: 'invalid_type' })]
    })
    expect(verifyReplay(durable as PersistedAgentEvent[], [])).toEqual({ ok: true })
  })

  it('points an array item repair at the item schema, not the whole array', async () => {
    const arrayOutput = z.object({ operations: z.array(z.object({ op: z.number().int() })) })
    const { gateway, calls } = gatewayOf([
      {
        text: '{"operations":[{"op":"bad"}]}',
        toolCalls: [],
        usage: null,
        providerRequestId: null
      },
      { text: '{"operations":[{"op":1}]}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      definition: definition({ outputSchema: arrayOutput, outputRepairAttempts: 1 })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toMatchObject({ status: 'completed' })
    const repair = calls[1]!.messages.find(
      (message) => message.role === 'user' && message.text.includes('Field schemas')
    )!
    // 字段级 schema 只含该 item 的字段定义，不再回退到整个数组 schema。
    expect(repair.text).toContain('"operations.0.op":{"type":"integer"')
    expect(repair.text).not.toContain('"items"')
  })

  it('lets outputGuard reject dynamic invalid output and repair it', async () => {
    const { gateway } = gatewayOf([
      { text: '{"answer":0}', toolCalls: [], usage: null, providerRequestId: null },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      definition: definition({
        outputRepairAttempts: 1,
        outputGuard: async ({ value }) => {
          const answer = (value as { answer: number }).answer
          return answer > 0
            ? { ok: true, issues: [] }
            : {
                ok: false,
                issues: [{ path: 'answer', code: 'MUST_BE_POSITIVE', message: 'answer must be positive' }]
              }
        }
      })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toMatchObject({ status: 'completed', output: { payload: { answer: 1 } } })
  })

  it('records a failed tool result but keeps looping when the tool rejects', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.bad',
          version: '1.0.0',
          description: '总失败',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          throw new Error('boom')
        }
      )
    )
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.bad', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({ registry, definition: definition({ allowedTools: ['test.bad'] }) })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    const toolResult = durable.find((event) => event.kind === 'tool.result')
    expect(JSON.stringify(toolResult?.payload)).toContain('TOOL_EXECUTION_BLOCKED')
  })

  it('stops after exactly maxSteps model calls', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.loop',
          version: '1.0.0',
          description: '总是请求工具',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => ({})
      )
    )
    const response = {
      text: '',
      toolCalls: [{ id: 'c1', name: 'test.loop', argumentsJson: '{}' }],
      usage: null,
      providerRequestId: null
    }
    const { gateway, calls } = gatewayOf([response, response, response, response, response])
    const { input } = baseInput({
      registry,
      definition: definition({
        allowedTools: ['test.loop'],
        limits: { maxSteps: 2, maxWallTimeMs: 60_000, maxToolCalls: 10 }
      })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_BUDGET_STEPS' })
    expect(calls).toHaveLength(2)
  })

  it('maps context assembly failures to a failed outcome with a durable error', async () => {
    const { gateway, calls } = gatewayOf([])
    const { input, durable } = baseInput({
      assemble: async () => {
        throw new AgentRuntimeError('CONTEXT_BUDGET_EXCEEDED')
      }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'CONTEXT_BUDGET_EXCEEDED' })
    expect(calls).toHaveLength(0)
    expect(durable.find((event) => event.kind === 'error')?.payload).toEqual({
      kind: 'error',
      code: 'CONTEXT_BUDGET_EXCEEDED',
      retryable: false
    })
  })

  it('maps unexpected assembly failures to SYS_INTERNAL', async () => {
    const { gateway } = gatewayOf([])
    const { input, durable } = baseInput({
      assemble: async () => {
        throw new Error('boom')
      }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'SYS_INTERNAL' })
    expect(durable.find((event) => event.kind === 'error')?.payload).toMatchObject({
      kind: 'error',
      code: 'SYS_INTERNAL',
      retryable: false
    })
  })

  it('audits context truncation before the assistant message', async () => {
    const mediaProjection: ContextProjection = {
      id: 'test.media',
      version: '1.0.0',
      project: ({ snapshot }) => {
        const value = snapshot as { count: number }
        return [
          {
            id: 'media',
            kind: 'sampled',
            text: `${value.count} media`,
            media: Array.from({ length: value.count }, (_, index) => ({
              assetId: `ast_${index}`,
              mimeType: 'image/png' as const
            }))
          }
        ]
      }
    }
    const { gateway } = gatewayOf([
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      snapshot: { count: 4 },
      definition: definition({
        projection: mediaProjection,
        limits: {
          maxSteps: 4,
          maxWallTimeMs: 60_000,
          maxToolCalls: 4,
          contextBudgetTokens: 2000
        }
      })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome.status).toBe('completed')
    const truncation = durable.find((event) => event.kind === 'context.truncated')
    expect(truncation?.payload).toMatchObject({
      kind: 'context.truncated',
      sections: [
        {
          sectionId: 'media',
          reason: 'sampled_media_dropped',
          dropped: 2,
          beforeBytes: expect.any(Number),
          afterBytes: expect.any(Number)
        }
      ]
    })
    const [section] = (
      truncation?.payload as { sections: Array<{ beforeBytes: number; afterBytes: number }> }
    ).sections
    expect(section!.beforeBytes).toBeGreaterThan(section!.afterBytes)
    const kinds = durable.map((event) => event.kind)
    expect(kinds.indexOf('context.truncated')).toBeLessThan(kinds.indexOf('assistant.message'))
  })

  it('returns cancelled when the signal aborts', async () => {
    const controller = new AbortController()
    controller.abort()
    const { gateway } = gatewayOf([])
    const { input } = baseInput()
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, signal: controller.signal })
    expect(outcome).toEqual({ status: 'cancelled' })
  })

  it('runs tool_workflow without calling the provider', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.step',
          version: '1.0.0',
          description: '步骤',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async (value) => value
      )
    )
    const { gateway, calls } = gatewayOf([])
    const workflowDefinition = definition({
      executionMode: 'tool_workflow',
      allowedTools: ['test.step'],
      toolWorkflow: [{ toolId: 'test.step', input: { value: 1 } }],
      outputSchema: z.object({ value: z.number() })
    })
    const { input } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, provider: null })
    expect(outcome.status).toBe('completed')
    if (outcome.status === 'completed') {
      expect(outcome.output).toMatchObject({
        kind: 'proposal',
        proposalSchema: 'test-proposal/1',
        payload: { value: 1 }
      })
    }
    expect(calls).toHaveLength(0)
  })

  it('resolves tool_workflow input from the frozen snapshot exactly once', async () => {
    const executions: Array<{ value: number }> = []
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.snapshotStep',
          version: '1.0.0',
          description: '快照步骤',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async (input) => {
          executions.push(input)
          return input
        }
      )
    )
    let resolutions = 0
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      executionMode: 'tool_workflow',
      allowedTools: ['test.snapshotStep'],
      toolWorkflow: [
        {
          toolId: 'test.snapshotStep',
          inputFromSnapshot: (snapshot) => {
            resolutions += 1
            return { value: (snapshot as { value: number }).value + 1 }
          }
        }
      ],
      outputSchema: z.object({ value: z.number() })
    })
    const { input, durable } = baseInput({
      registry,
      definition: workflowDefinition,
      snapshot: { value: 41 }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, provider: null })
    expect(outcome).toMatchObject({ status: 'completed', output: { payload: { value: 42 } } })
    expect(resolutions).toBe(1)
    expect(executions).toEqual([{ value: 42 }])
    const requested = durable.find((event) => event.kind === 'tool.call.requested') as
      | { payload: { call: { argumentsJson: string } } }
      | undefined
    expect(requested?.payload.call.argumentsJson).toBe('{"value":42}')
    // 快照函数本身从不进入持久事件；重放只依赖解析后的 JSON。
    expect(JSON.stringify(durable)).not.toContain('inputFromSnapshot')
  })

  it('rejects an invalid snapshot input at the normal tool schema boundary', async () => {
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.snapshotStep',
          version: '1.0.0',
          description: '快照步骤',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 0 }
        }
      )
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      executionMode: 'tool_workflow',
      allowedTools: ['test.snapshotStep'],
      toolWorkflow: [{ toolId: 'test.snapshotStep', inputFromSnapshot: () => ({ value: 'big' }) }],
      outputSchema: z.object({ value: z.number() })
    })
    const { input, durable } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, provider: null })
    expect(outcome).toEqual({ status: 'failed', code: 'TOOL_INPUT_INVALID' })
    expect(executions).toBe(0)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_INPUT_INVALID' }
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
  })

  it('fails tool_workflow when the final step output violates the schema', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.badStep',
          version: '1.0.0',
          description: '步骤',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => ({})
      )
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      executionMode: 'tool_workflow',
      allowedTools: ['test.badStep'],
      toolWorkflow: [{ toolId: 'test.badStep', input: {} }],
      outputSchema: z.object({ answer: z.number() })
    })
    const { input } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, provider: null })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_OUTPUT_SCHEMA_INVALID' })
  })

  it('fails tool_workflow when a step needs an approval gate that is absent', async () => {
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.gatedStep',
          version: '1.0.0',
          description: '需要审批的步骤',
          inputSchema: z.object({}),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'workspace-write',
          approval: 'always',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async () => {
          executions += 1
          return { value: 1 }
        }
      )
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      executionMode: 'tool_workflow',
      allowedTools: ['test.gatedStep'],
      toolWorkflow: [{ toolId: 'test.gatedStep', input: {} }],
      outputSchema: z.object({ value: z.number() })
    })
    const { input, durable } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, provider: null })
    expect(outcome).toEqual({ status: 'failed', code: 'TOOL_APPROVAL_DENIED' })
    expect(executions).toBe(0)
    expect(durable.find((event) => event.kind === 'tool.call.decided')?.payload).toMatchObject({
      outcome: 'require_approval'
    })
    expect(durable.some((event) => event.kind === 'tool.call.started')).toBe(false)
    expect(durable.find((event) => event.kind === 'tool.result')?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_APPROVAL_DENIED', detail: null }
    })
    expect(durable.some((event) => event.kind === 'error')).toBe(true)
  })
})

describe('child result output and completion guard', () => {
  function finalGateway(text: string): AgentProviderGateway {
    return {
      async chat() {
        return { text, toolCalls: [], usage: null, providerRequestId: null }
      }
    }
  }

  it('emits child.result and returns a child_result output for child runs', async () => {
    const { input, durable } = baseInput({ isChild: true })
    const outcome = await runLoop({
      ...(input as unknown as LoopInput),
      gateway: finalGateway('{"answer":1}')
    })
    expect(outcome.status).toBe('completed')
    if (outcome.status !== 'completed' || outcome.output?.kind !== 'child_result') {
      throw new Error('expected a child result output')
    }
    expect(outcome.output).toMatchObject({
      resultSchema: 'test-proposal/1',
      resultHash: hashCanonical({ answer: 1 }),
      payload: { answer: 1 }
    })
    expect(durable.some((event) => event.kind === 'proposal')).toBe(false)
    expect(durable.find((event) => event.kind === 'child.result')?.payload).toMatchObject({
      kind: 'child.result',
      resultSchema: 'test-proposal/1',
      resultHash: hashCanonical({ answer: 1 }),
      payload: { answer: 1 }
    })
  })

  it('completes a child run with no output when the final text is empty', async () => {
    const { input, durable } = baseInput({ isChild: true })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway: finalGateway('') })
    expect(outcome).toEqual({ status: 'completed', output: null })
    expect(durable.some((event) => event.kind === 'child.result' || event.kind === 'proposal')).toBe(false)
  })

  it('fails without a proposal when the completion guard rejects', async () => {
    const { input, durable } = baseInput({
      completionGuard: async () => ({ ok: false, code: 'AGENT_CHILD_FAILED', details: { children: [] } })
    })
    const outcome = await runLoop({
      ...(input as unknown as LoopInput),
      gateway: finalGateway('{"answer":1}')
    })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_CHILD_FAILED' })
    expect(durable.some((event) => event.kind === 'proposal')).toBe(false)
    expect(durable.find((event) => event.kind === 'error')?.payload).toMatchObject({
      code: 'AGENT_CHILD_FAILED',
      details: { children: [] }
    })
  })

  it('merges degradedBy into the proposal payload before hashing', async () => {
    const { input, durable } = baseInput({
      completionGuard: async () => ({ ok: true, degradedBy: ['arun_child'] })
    })
    const outcome = await runLoop({
      ...(input as unknown as LoopInput),
      gateway: finalGateway('{"answer":1}')
    })
    expect(outcome.status).toBe('completed')
    if (outcome.status !== 'completed') throw new Error('expected completion')
    const merged = { answer: 1, degradedBy: ['arun_child'] }
    expect(outcome.output).toMatchObject({
      kind: 'proposal',
      proposalHash: hashCanonical(merged),
      payload: merged,
      degradedBy: ['arun_child']
    })
    expect(durable.find((event) => event.kind === 'proposal')?.payload).toMatchObject({
      proposalHash: hashCanonical(merged),
      payload: merged
    })
  })

  it('audits a degraded empty final output without a proposal', async () => {
    const { input, durable } = baseInput({
      completionGuard: async () => ({ ok: true, degradedBy: ['arun_child'] })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway: finalGateway('') })
    expect(outcome).toEqual({ status: 'completed', output: null })
    expect(durable.find((event) => event.kind === 'error')?.payload).toMatchObject({
      code: 'AGENT_CHILD_FAILED',
      details: { degradedBy: ['arun_child'] }
    })
  })

  it('wraps tool_workflow output as a child result', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool(
        {
          id: 'test.childStep',
          version: '1.0.0',
          description: '子步骤',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          sideEffect: 'none',
          approval: 'never',
          timeoutMs: 1000,
          maxOutputBytes: 1024,
          concurrency: 'safe'
        },
        async (value) => value
      )
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      executionMode: 'tool_workflow',
      allowedTools: ['test.childStep'],
      toolWorkflow: [{ toolId: 'test.childStep', input: { value: 2 } }],
      outputSchema: z.object({ value: z.number() })
    })
    const { input, durable } = baseInput({
      registry,
      definition: workflowDefinition,
      isChild: true,
      completionGuard: async () => ({ ok: true, degradedBy: ['arun_child'] })
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway, provider: null })
    expect(outcome.status).toBe('completed')
    if (outcome.status !== 'completed' || outcome.output?.kind !== 'child_result') {
      throw new Error('expected a child result output')
    }
    const payload = { value: 2, degradedBy: ['arun_child'] }
    expect(outcome.output).toMatchObject({ resultHash: hashCanonical(payload), payload })
    expect(durable.find((event) => event.kind === 'child.result')?.payload).toMatchObject({ payload })
    expect(durable.some((event) => event.kind === 'proposal')).toBe(false)
  })
})

describe('validateAgentDefinition tool_workflow steps', () => {
  const workflowBase = { executionMode: 'tool_workflow' as const, allowedTools: ['test.step'] }

  it('accepts static and snapshot-driven step inputs', () => {
    expect(
      validateAgentDefinition(
        definition({ ...workflowBase, toolWorkflow: [{ toolId: 'test.step', input: {} }] })
      )
    ).toEqual([])
    expect(
      validateAgentDefinition(
        definition({
          ...workflowBase,
          toolWorkflow: [{ toolId: 'test.step', inputFromSnapshot: () => ({}) }]
        })
      )
    ).toEqual([])
  })

  it('rejects steps that do not carry exactly one supported input form', () => {
    const missingInput = validateAgentDefinition(
      definition({ ...workflowBase, toolWorkflow: [{ toolId: 'test.step' } as never] })
    )
    expect(missingInput).toContain('WORKFLOW_STEP_INVALID:0')
    const bothInputs = validateAgentDefinition(
      definition({
        ...workflowBase,
        toolWorkflow: [{ toolId: 'test.step', input: {}, inputFromSnapshot: () => ({}) } as never]
      })
    )
    expect(bothInputs).toContain('WORKFLOW_STEP_INVALID:0')
    const notAFunction = validateAgentDefinition(
      definition({
        ...workflowBase,
        toolWorkflow: [{ toolId: 'test.step', inputFromSnapshot: 'x' } as never]
      })
    )
    expect(notAFunction).toContain('WORKFLOW_STEP_INVALID:0')
    // 非对象步骤不能再让白名单比对抛错：校验本身必须能收敛为错误码。
    const notAnObject = validateAgentDefinition(
      definition({ ...workflowBase, toolWorkflow: [null as never] })
    )
    expect(notAnObject).toContain('WORKFLOW_STEP_INVALID:0')
  })
})
