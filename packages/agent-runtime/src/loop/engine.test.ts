import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { hashCanonical } from '@agent2live/contracts'
import { defineTool } from '../tools/definition'
import { createRunBudget, runLoop, type LoopInput } from './engine'
import { createToolRegistry } from '../tools/registry'
import { assembleContext } from '../context/assembler'
import { AgentRuntimeError } from '../contracts'
import type {
  AgentDefinition,
  AgentProviderGateway,
  ProviderChatInput,
  ProviderChatResult,
  ToolCallRecord,
  ToolInvocationRecorder
} from '../contracts'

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
  const durable: Array<{ kind: string; payload: unknown }> = []
  const live: Array<{ kind: string; payload: unknown }> = []
  return {
    durable,
    live,
    emitter: {
      async emit(body: { kind: string; [key: string]: unknown }) {
        if (body.kind === 'message.delta' || body.kind === 'status')
          live.push({ kind: body.kind, payload: body })
        else durable.push({ kind: body.kind, payload: body })
      },
      state: () => ({ lastSeq: durable.length, lastHash: null })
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
      invocations: noopInvocations,
      assemble: async ({
        definition: active,
        snapshot,
        steers,
        injected,
        history
      }: Parameters<LoopInput['assemble']>[0]) => {
        const assembled = await assembleContext({
          systemPolicy: active.systemPolicy,
          projection: active.projection,
          snapshot,
          steers,
          injected,
          history,
          budgetTokens: active.limits.contextBudgetTokens ?? 32_000,
          media
        })
        return {
          messages: assembled.messages,
          contextHash: assembled.contextHash,
          estimatedTokens: assembled.estimatedTokens
        }
      },
      ...overrides
    }
  }
}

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
      'user.message',
      'usage',
      'assistant.message',
      'tool.call.requested',
      'tool.call.prepared',
      'tool.call.started',
      'tool.call.completed',
      'tool.result',
      'user.message',
      'usage',
      'assistant.message',
      'proposal'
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
    expect(marks.map((entry) => entry.id)).toEqual(['atin_1', 'atin_1', 'atin_2', 'atin_2'])
    expect(marks.map((entry) => entry.status)).toEqual(['started', 'succeeded', 'started', 'failed'])
  })

  it('fails when the final output violates the schema', async () => {
    const { gateway } = gatewayOf([
      { text: '{"nope":true}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput()
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_OUTPUT_SCHEMA_INVALID' })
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
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_BUDGET_EXHAUSTED' })
    expect(calls).toHaveLength(2)
  })

  it('maps context assembly failures to a failed outcome', async () => {
    const { gateway, calls } = gatewayOf([])
    const { input } = baseInput({
      assemble: async () => {
        throw new AgentRuntimeError('CONTEXT_BUDGET_EXCEEDED')
      }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'CONTEXT_BUDGET_EXCEEDED' })
    expect(calls).toHaveLength(0)
  })

  it('maps unexpected assembly failures to SYS_INTERNAL', async () => {
    const { gateway } = gatewayOf([])
    const { input } = baseInput({
      assemble: async () => {
        throw new Error('boom')
      }
    })
    const outcome = await runLoop({ ...(input as unknown as LoopInput), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'SYS_INTERNAL' })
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
})
