import { staticToolUI } from '../../operations/presentation'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { agentOperationDtoSchema, hashCanonical } from '@agent2live/contracts'
import { AGENT_TOOL_OUTPUT_LIMIT, defineTool } from '../../tools/definition'
import { createRolloutBudget } from '../../budget/rollout-budget'
import {
  AGENT_TOOL_RESULT_MESSAGE_LIMIT,
  MAX_PARALLEL_SAFE_TOOLS,
  createRunBudget,
  createRuntimeMediaTracker,
  runLoop,
  type AgentState
} from '../engine'
import { createToolRegistry } from '../../tools/registry'
import { createToolResultReadTool } from '../../tools/tool-result'
import { assembleContext, DEFAULT_CONTEXT_BUDGET_TOKENS } from '../../context/assembler'
import { AgentRuntimeError } from '../../agent/errors'
import { validateAgentDefinition } from '../../agent/definition-validation'
import type { AgentProviderGateway, ProviderChatInput, ProviderChatResult } from '../../ports/provider'
import type { ContextProjection } from '../../context/types'
import type { NonPipelineAgentDefinition } from '../../agent/definitions'
import type { PersistedAgentEvent } from '../../events/types'
import type { PolicyEngine, ToolScope } from '../../policy/types'
import type { ToolCallRecord, ToolInvocationRecorder } from '../../ports/store'
import { createDefaultPolicyEngine } from '../../policy/engine'
import type { ApprovalGate, ApprovalRequest } from '../../interaction/approval'
import { verifyReplay } from '../../replay/rebuild'
import { compactedAssistantText, compactedToolResultText } from '../../persistence/compaction'

const outputSchema = z.object({ answer: z.number() })

/** 循环测试会按用例切换 kind，覆写用宽松字典，再断言成定义。 */
function definition(overrides: Record<string, unknown> = {}): NonPipelineAgentDefinition {
  return {
    id: 'test.loop',
    version: '1.0.0',
    kind: 'single',
    systemPrompt: 'sys',
    allowedTools: [],
    outputSchema,
    proposalSchema: 'test-proposal/1',
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: {},
    ...overrides
  } as unknown as NonPipelineAgentDefinition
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

function loopToolRegistry() {
  const registry = createToolRegistry()
  registry.register(
    defineTool({
      id: 'test.loop',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: '总是请求工具',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => ({})
    })
  )
  return registry
}

function baseInput(overrides: Partial<AgentState> = {}) {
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
      budget: createRunBudget(effectiveDefinition.limits),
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
        runtimeMedia,
        budgetReminder,
        outputContract
      }: Parameters<AgentState['assemble']>[0]) => {
        const assembled = await assembleContext({
          systemPrompt: active.systemPrompt,
          projection: active.projection,
          snapshot,
          steers,
          injected,
          history,
          budgetTokens: active.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
          media,
          ...(runtimeMedia ? { runtimeMedia } : {}),
          ...(budgetReminder ? { budgetReminder } : {}),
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
  /** 声明产物里的图片，用来验证运行中图片回传通道。 */
  mediaOutputs?: (output: unknown) => Array<{
    assetId: string
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
    label?: string
  }>
}

function fixtureTool(options: FixtureToolOptions, execute: () => Promise<Record<string, unknown>>) {
  return defineTool({
    id: options.id,
    ui: staticToolUI('other', `工具 · ${options.id}`),
    version: '1.0.0',
    description: options.id,
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    sideEffect: options.sideEffect ?? 'read',
    approval: 'never',
    timeoutMs: options.timeoutMs ?? 5000,
    maxOutputBytes: 1024,
    concurrency: options.concurrency,
    ...(options.mediaOutputs ? { mediaOutputs: options.mediaOutputs } : {}),
    execute: execute
  })
}

describe('createRunBudget', () => {
  it('charges the shared rolloutBudget and reports exhausted at the accounting boundary', () => {
    const rolloutBudget = createRolloutBudget({ tokens: 10 })
    const budget = createRunBudget(definition().limits, { rolloutBudget })
    budget.chargeUsage({ inputTokens: 6, outputTokens: 6 })
    expect(rolloutBudget.snapshot().tokens).toBe(12)
    expect(budget.status()).toMatchObject({ stage: 'exhausted', reason: 'rollout_budget' })
  })

  it('warns before the shared rolloutBudget is exhausted', () => {
    const rolloutBudget = createRolloutBudget({ tokens: 100 })
    const budget = createRunBudget(definition().limits, { rolloutBudget })
    budget.chargeUsage({ inputTokens: 80, outputTokens: 0 })
    expect(budget.status()).toMatchObject({ stage: 'warning', reason: 'rollout_budget' })
  })

  it('counts steps and tool calls without ever stopping the run', () => {
    const budget = createRunBudget(definition().limits)
    for (let index = 0; index < 50; index += 1) {
      budget.advanceStep()
      budget.advanceToolCall()
    }
    expect(budget.status()).toMatchObject({ stage: 'ok', reason: null })
    expect(budget.snapshot()).toMatchObject({ steps: 50, toolCalls: 50 })
  })

  it('continues from seeded counters across restore', () => {
    const initial = { steps: 1, toolCalls: 1, inputTokens: 10, outputTokens: 5 }
    const first = createRunBudget(definition().limits, { initial })
    expect(first.snapshot()).toEqual(initial)
    first.advanceStep()
    first.advanceToolCall()
    // 第二次恢复读取第一次恢复后记录的快照：计数继续累加而不是回到零。
    const second = createRunBudget(definition().limits, { initial: first.snapshot() })
    expect(second.snapshot()).toMatchObject({ steps: 2, toolCalls: 2, inputTokens: 10, outputTokens: 5 })
    expect(second.status()).toMatchObject({ stage: 'ok', reason: null })
  })

  it('warns at 80% of the token budget and exhausts at the limit', () => {
    const budget = createRunBudget({ tokenBudget: 10_000 })
    budget.chargeUsage({ inputTokens: 7_999, outputTokens: 0 })
    expect(budget.status()).toMatchObject({ stage: 'ok', reason: null })
    budget.chargeUsage({ inputTokens: 1, outputTokens: 0 })
    expect(budget.status()).toMatchObject({ stage: 'warning', reason: 'tokens' })
    budget.chargeUsage({ inputTokens: 2_000, outputTokens: 0 })
    expect(budget.status()).toMatchObject({ stage: 'exhausted', reason: 'tokens' })
  })

  it('restores consecutive compaction failures from a checkpoint', () => {
    const limits = {}
    const budget = createRunBudget(limits)
    expect(budget.recordCompactionFailure()).toBe(1)
    expect(budget.recordCompactionFailure()).toBe(2)
    const restored = createRunBudget(limits, { initial: budget.snapshot() })
    expect(restored.consecutiveCompactionFailures()).toBe(2)
    restored.resetCompactionFailures()
    expect(restored.snapshot().consecutiveCompactionFailures).toBeUndefined()
  })

  it('emits an error event when the provider call fails', async () => {
    const { input, durable } = baseInput()
    const gateway: AgentProviderGateway = {
      async chat() {
        throw new AgentRuntimeError('PROVIDER_INVALID_RESPONSE', { runId: 'arun_1' })
      }
    }
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome).toEqual({ status: 'failed', code: 'PROVIDER_INVALID_RESPONSE' })
    const error = durable.find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({ code: 'PROVIDER_INVALID_RESPONSE', retryable: false })
  })

  it('emits one canonical operation lifecycle for a tool call', async () => {
    const registry = createToolRegistry()
    registry.register(fixtureTool({ id: 'test.ping', concurrency: 'safe' }, async () => ({ ok: true })))
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'call_1', name: 'test.ping', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] })
    })

    await runLoop({ ...(input as unknown as AgentState), gateway })

    const operations = durable.filter((event) => event.kind.startsWith('operation.'))
    expect(operations.map((event) => event.kind)).toEqual([
      'operation.started',
      'operation.updated',
      'operation.finished'
    ])
    expect(operations.at(-1)?.payload).toMatchObject({
      operation: {
        id: 'call_1',
        stepIndex: 1,
        kind: 'other',
        status: 'completed',
        title: '工具 · test.ping'
      }
    })
    const payload = operations.at(-1)?.payload as { operation: unknown }
    expect(agentOperationDtoSchema.safeParse(payload.operation).success).toBe(true)
  })

  it('emits a readable failed operation when tool preparation is rejected', async () => {
    const registry = createToolRegistry()
    registry.register(fixtureTool({ id: 'test.forbidden', concurrency: 'safe' }, async () => ({})))
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'call_forbidden', name: 'test.forbidden', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({ registry, definition: definition({ allowedTools: [] }) })

    await runLoop({ ...(input as unknown as AgentState), gateway })

    const operations = durable
      .filter((event) => event.kind.startsWith('operation.'))
      .map((event) => event.payload as { operation: { status: string; errorCode: string | null } })
    expect(operations.map((event) => event.operation.status)).toEqual(['pending', 'failed'])
    expect(operations.at(-1)?.operation.errorCode).toBe('AGENT_TOOL_NOT_ALLOWED')
  })

  it('charges a shared rolloutBudget once per provider response and fails the next check at the limit', async () => {
    const registry = createToolRegistry()
    registry.register(fixtureTool({ id: 'test.ping', concurrency: 'safe' }, async () => ({})))
    const rolloutBudget = createRolloutBudget({ tokens: 5 })
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.ping', argumentsJson: '{}' }],
        usage: { inputTokens: 1, outputTokens: 1 },
        providerRequestId: null
      },
      {
        text: '{"answer":1}',
        toolCalls: [],
        usage: { inputTokens: 2, outputTokens: 2 },
        providerRequestId: null
      }
    ])
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] })
    })
    const budget = createRunBudget(definition().limits, { rolloutBudget })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, budget })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_BUDGET_ROLLOUT_BUDGET' })
    expect(calls).toHaveLength(2)
    // 每条 Provider 响应只记一次：1+1 与 2+2，合计 6 而不是 12。
    expect(rolloutBudget.snapshot()).toEqual({ tokens: 6 })
    expect(budget.status()).toMatchObject({ stage: 'exhausted', reason: 'rollout_budget' })
  })
})

describe('createRuntimeMediaTracker', () => {
  it('keeps only the newest step images and forgets older steps', () => {
    const mediaTracker = createRuntimeMediaTracker(2, 2)
    mediaTracker.push([
      { assetId: 'a1', mimeType: 'image/png' },
      { assetId: 'a2', mimeType: 'image/png' },
      { assetId: 'a3', mimeType: 'image/png' }
    ])
    expect(mediaTracker.latest().map((item) => item.assetId)).toEqual(['a1', 'a2'])
    mediaTracker.push([{ assetId: 'b1', mimeType: 'image/png' }])
    mediaTracker.push([{ assetId: 'c1', mimeType: 'image/png' }])
    // 只保留最近两步：第一步的 a1、a2 已随时间窗滑出。
    expect(mediaTracker.latest().map((item) => item.assetId)).toEqual(['b1', 'c1'])
  })

  it('dedupes by assetId and keeps the newest label', () => {
    const mediaTracker = createRuntimeMediaTracker()
    mediaTracker.push([{ assetId: 'a1', mimeType: 'image/png', label: '旧' }])
    mediaTracker.push([{ assetId: 'a1', mimeType: 'image/png', label: '新' }])
    expect(mediaTracker.latest()).toEqual([{ assetId: 'a1', mimeType: 'image/png', label: '新' }])
  })
})

describe('runLoop', () => {
  it('feeds images declared by a tool into the next request', async () => {
    const registry = createToolRegistry()
    registry.register(
      fixtureTool(
        {
          id: 'layer.preview',
          concurrency: 'safe',
          mediaOutputs: () => [
            { assetId: 'asset_before', mimeType: 'image/png', label: '修改前' },
            { assetId: 'asset_after', mimeType: 'image/png', label: '修改后' }
          ]
        },
        async () => ({})
      )
    )
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'call_1', name: 'layer.preview', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      definition: definition({ allowedTools: ['layer.preview'] }),
      registry
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    // 投影按启动快照求值，工具新产出的图只能经运行期媒体节进入下一次请求。
    const images = calls[1]?.messages.flatMap((message) => message.images ?? []) ?? []
    expect(images.map((image) => image.assetId)).toEqual(['asset_before', 'asset_after'])
  })

  it('completes with a valid structured output in one step', async () => {
    const { gateway, calls } = gatewayOf([
      {
        text: '{"answer":42}',
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 2 },
        providerRequestId: null
      }
    ])
    const { input } = baseInput()
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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

  it('always uses json response format with output contract prose', async () => {
    const { gateway: baseGateway, calls } = gatewayOf([
      { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const gateway: AgentProviderGateway = {
      ...baseGateway,
      async capabilities() {
        return { maxOutputTokens: 16_000 }
      }
    }
    const activeDefinition = definition({
      limits: { ...definition().limits, maxOutputTokens: 9_000 }
    })
    const { input, durable } = baseInput({ definition: activeDefinition })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    expect(calls[0]).toMatchObject({ maxTokens: 9_000, responseFormat: 'json' })
    expect('promptCacheKey' in calls[0]!).toBe(false)
    expect(calls[0]?.messages.some((message) => message.text.includes('The object must satisfy'))).toBe(true)
    expect(durable.find((event) => event.kind === 'assistant.message')?.payload).toMatchObject({
      request: { responseFormat: 'json', maxTokens: 9_000 }
    })
  })

  it('uses the provider output ceiling for an agent without an explicit budget', async () => {
    const { gateway: baseGateway, calls } = gatewayOf([
      { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const gateway: AgentProviderGateway = {
      ...baseGateway,
      async capabilities() {
        return { maxOutputTokens: 393_216 }
      }
    }
    const { input } = baseInput()

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome.status).toBe('completed')
    expect(calls[0]?.maxTokens).toBe(65_536)
  })

  it('lets a layer script definition request more than the normal agent default', async () => {
    const { gateway: baseGateway, calls } = gatewayOf([
      { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const gateway: AgentProviderGateway = {
      ...baseGateway,
      async capabilities() {
        return { maxOutputTokens: 393_216 }
      }
    }
    const activeDefinition = definition({
      limits: { ...definition().limits, maxOutputTokens: 131_072 }
    })
    const { input } = baseInput({ definition: activeDefinition })

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome.status).toBe('completed')
    expect(calls[0]?.maxTokens).toBe(131_072)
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
    await expect(runLoop({ ...(input as unknown as AgentState), gateway })).resolves.toEqual({
      status: 'failed',
      code: 'AGENT_OUTPUT_TRUNCATED'
    })
  })

  it('continues a truncated final output across bounded model turns', async () => {
    const { gateway, calls } = gatewayOf([
      {
        text: '{"answer":',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'length'
      },
      {
        text: '4',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'length'
      },
      {
        text: '2}',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'stop'
      }
    ])
    const { input } = baseInput()

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toMatchObject({
      status: 'completed',
      output: { payload: { answer: 42 } }
    })
    expect(calls).toHaveLength(3)
    expect(
      calls[1]?.messages.some(
        (message) => message.role === 'user' && message.text.includes('Continue the same JSON')
      )
    ).toBe(true)
  })

  it('accepts a continuation that repeats the partial prefix without duplicating it', async () => {
    const { gateway, calls } = gatewayOf([
      {
        text: '{"answer":',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'length'
      },
      {
        text: '{"answer":42}',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'stop'
      }
    ])
    const { input } = baseInput()

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toMatchObject({
      status: 'completed',
      output: { payload: { answer: 42 } }
    })
    expect(calls).toHaveLength(2)
  })

  it('starts a fresh value when output repair follows a continuation', async () => {
    const { gateway, calls } = gatewayOf([
      {
        text: '{"answer":',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'length'
      },
      {
        text: '"invalid"}',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'stop'
      },
      {
        text: '{"answer":7}',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'stop'
      }
    ])
    const { input } = baseInput()

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toMatchObject({
      status: 'completed',
      output: { payload: { answer: 7 } }
    })
    expect(calls).toHaveLength(3)
  })

  it('does not execute a tool call after a text continuation', async () => {
    const registry = createToolRegistry()
    registry.register(fixtureTool({ id: 'test.ping', concurrency: 'safe' }, async () => ({})))
    const { gateway } = gatewayOf([
      {
        text: '{"answer":',
        toolCalls: [],
        usage: null,
        providerRequestId: null,
        finishReason: 'length'
      },
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.ping', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null,
        finishReason: 'stop'
      }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] })
    })

    await expect(runLoop({ ...(input as unknown as AgentState), gateway })).resolves.toEqual({
      status: 'failed',
      code: 'AGENT_OUTPUT_TRUNCATED'
    })
    const assistantEvents = durable.filter((event) => event.kind === 'assistant.message')
    expect(
      assistantEvents.some((event) => {
        const payload = event.payload as { toolCalls?: unknown[] }
        return Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0
      })
    ).toBe(false)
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
    await expect(runLoop({ ...(input as unknown as AgentState), gateway })).resolves.toEqual({
      status: 'failed',
      code: 'AGENT_OUTPUT_TRUNCATED'
    })
  })

  it('keeps json_object on tool steps and final steps', async () => {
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
        return { maxOutputTokens: 65_536 }
      }
    }
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] })
    })
    await expect(runLoop({ ...(input as unknown as AgentState), gateway })).resolves.toMatchObject({
      status: 'completed'
    })
    // 所有步骤统一走 json_object，输出契约由 system 文本约束。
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.stream',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '流式工具',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({}),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return {}
        }
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
    const output = 'x'.repeat(35_000)
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.large',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: 'large',
        inputSchema: z.object({ id: z.string() }),
        outputSchema: z.object({ text: z.string() }),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: AGENT_TOOL_RESULT_MESSAGE_LIMIT,
        concurrency: 'safe',
        execute: async () => ({ ok: true, text: output })
      })
    )
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: ['a', 'b', 'c', 'd', 'e', 'f'].map((id, index) => ({
          id: `c${index + 1}`,
          name: 'test.large',
          argumentsJson: JSON.stringify({ id })
        })),
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.large'] })
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    // 超预算的批次改为折叠最早的结果：run 继续，模型可凭 callId 读回原文。
    const compaction = durable.find((event) => event.kind === 'context.compacted')?.payload as
      | { replacedCallIds: string[] }
      | undefined
    expect(compaction?.replacedCallIds[0]).toBe('c1')
    const toolMessages = calls[1]!.messages.filter((message) => message.role === 'tool')
    expect(toolMessages[0]?.text).toBe(compactedToolResultText('c1'))
    expect(toolMessages).toHaveLength(6)
    expect(verifyReplay(durable as PersistedAgentEvent[], [])).toEqual({ ok: true })
  })

  it('emits start and completion checkpoints with base hashes', async () => {
    const { gateway } = gatewayOf([
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({ baseHashes: { draft: 'd'.repeat(64) } })
    await runLoop({ ...(input as unknown as AgentState), gateway })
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
      outputTokens: 0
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
        usage: { inputTokens: 1, outputTokens: 2 },
        providerRequestId: null
      },
      {
        text: '{"answer":1}',
        toolCalls: [],
        usage: { inputTokens: 3, outputTokens: 4 },
        providerRequestId: null
      }
    ])
    const snapshotRefHash = 'f'.repeat(64)
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.ping'] }),
      snapshotRefHash
    })
    await runLoop({ ...(input as unknown as AgentState), gateway })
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
      outputTokens: 0
    })
    expect(checkpoints[1]!.payload.budget).toEqual({
      steps: 2,
      toolCalls: 1,
      inputTokens: 1,
      outputTokens: 2
    })
    expect(checkpoints[2]!.payload.budget).toEqual({
      steps: 2,
      toolCalls: 1,
      inputTokens: 4,
      outputTokens: 6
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    const userMessage = durable.find((event) => event.kind === 'user.message')
    expect(userMessage?.payload).toMatchObject({
      source: 'inject',
      injected: ['locked layer A']
    })
  })

  it('executes a tool call then produces the final output', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.double',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '翻倍',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async (value) => ({ value: value.value * 2 })
      })
    )
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.double', argumentsJson: '{"value":21}' }],
        usage: { inputTokens: 1, outputTokens: 1 },
        providerRequestId: null
      },
      {
        text: '{"answer":42}',
        toolCalls: [],
        usage: { inputTokens: 2, outputTokens: 2 },
        providerRequestId: null
      }
    ])
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.double'] })
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      'operation.started',
      'tool.call.prepared',
      'tool.call.decided',
      'operation.updated',
      'tool.call.started',
      'operation.finished',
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
      defineTool({
        id: 'test.double',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '翻倍',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async (value) => ({ value: value.value * 2 })
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.double',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '翻倍',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async (value) => ({ value: value.value * 2 })
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.ok',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '成功',
        inputSchema: z.object({}),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => ({ value: 1 })
      })
    )
    registry.register(
      defineTool({
        id: 'test.bad',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '抛错',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          throw new Error('boom')
        }
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.slow',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '慢但安全',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 5000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          started.push('slow-start')
          await slow
          return {}
        }
      })
    )
    registry.register(
      defineTool({
        id: 'test.fast',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '快且安全',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 5000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          started.push('fast-start')
          return {}
        }
      })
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
    const run = runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id,
        ui: staticToolUI('other', `工具 · ${id}`),
        version: '1.0.0',
        description: id,
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 5000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          started.push(id)
          await waitForCancellation(controller.signal)
          return {}
        }
      })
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
    const run = runLoop({ ...(input as unknown as AgentState), gateway })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
        limits: {}
      })
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
        limits: {}
      })
    })
    const run = runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.denied',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '策略拒绝',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return {}
        }
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.gated',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '需要审批',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'workspace-write',
        approval: 'always',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return {}
        }
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.gated',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '需要审批',
        inputSchema: z.object({}),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'workspace-write',
        approval: 'always',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return { value: 1 }
        }
      })
    )
    const gate: ApprovalGate = {
      async request(input) {
        requests.push(input)
        return { decision: 'approved' }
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
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.gated'] }),
      invocations: recorder,
      approvalGate: gate
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    expect(executions).toBe(1)
    expect(
      durable
        .filter((event) => event.kind.startsWith('operation.'))
        .map((event) => (event.payload as { operation: { status: string } }).operation.status)
    ).toEqual(['pending', 'waiting-approval', 'running', 'completed'])
    expect(marks.map(({ status }) => status)).toEqual(['pending_approval', 'started', 'succeeded'])
    expect(requests[0]).toMatchObject({
      runId: 'arun_1',
      toolCallRecordId: 'atin_gated',
      toolId: 'test.gated',
      toolCallId: 'c1'
    })
    expect(requests[0]?.inputHash).toMatch(/^[0-9a-f]{64}$/)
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
      defineTool({
        id: 'test.scoped',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '作用域工具',
        inputSchema: z.object({ layerId: z.string() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'read',
        approval: 'never',
        scope,
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return { value: 1 }
        }
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.foreign',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '越权工具',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'read',
        approval: 'never',
        scope,
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return {}
        }
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.unresolved',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '绑定解析失败',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'read',
        approval: 'never',
        scope,
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => ({})
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.changed',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '基底会变化',
        inputSchema: z.object({}),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'workspace-write',
        approval: 'always',
        scope,
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return { value: 1 }
        }
      })
    )
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved' }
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.gated',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '需要审批',
        inputSchema: z.object({}),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'workspace-write',
        approval: 'always',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return { value: 1 }
        }
      })
    )
    const gate: ApprovalGate = {
      async request() {
        // 批准返回前中断：run 不能再进入重验、证明消费或执行。
        controller.abort()
        return { decision: 'approved' }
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
      defineTool({
        id: 'test.gated',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '需要审批',
        inputSchema: z.object({}),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'workspace-write',
        approval: 'always',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => ({ value: 1 })
      })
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
    await expect(runLoop({ ...(input as unknown as AgentState), gateway })).rejects.toMatchObject({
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
        outputGuard: async ({ value }: { value: unknown }) => {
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome).toMatchObject({ status: 'completed', output: { payload: { answer: 1 } } })
  })

  it('records a failed tool result but keeps looping when the tool rejects', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.bad',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '总失败',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          throw new Error('boom')
        }
      })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    const toolResult = durable.find((event) => event.kind === 'tool.result')
    expect(JSON.stringify(toolResult?.payload)).toContain('TOOL_EXECUTION_BLOCKED')
  })

  function loopToolRegistry() {
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.loop',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '总是请求工具',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => ({})
      })
    )
    return registry
  }

  it('keeps running past any number of tool rounds until the model answers', async () => {
    const response = {
      text: '',
      toolCalls: [{ id: 'c1', name: 'test.loop', argumentsJson: '{}' }],
      usage: null,
      providerRequestId: null
    }
    const { gateway, calls } = gatewayOf([
      response,
      response,
      response,
      response,
      response,
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input } = baseInput({
      registry: loopToolRegistry(),
      definition: definition({ allowedTools: ['test.loop'] })
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    expect(calls).toHaveLength(6)
  })

  it('warns once near the token budget and injects the remaining budget into the next request', async () => {
    const { gateway, calls } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.loop', argumentsJson: '{}' }],
        usage: { inputTokens: 850, outputTokens: 0 },
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const limits = { tokenBudget: 1_000 }
    const budget = createRunBudget(limits)
    const { input, durable } = baseInput({
      registry: loopToolRegistry(),
      definition: definition({ allowedTools: ['test.loop'], limits })
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, budget })
    expect(outcome.status).toBe('completed')
    expect(durable.filter((event) => event.kind === 'budget.warning')).toHaveLength(1)
    const serialized = JSON.stringify(calls[1]?.messages)
    expect(serialized).toContain('预算接近上限')
  })

  it('completes a long-running task regardless of elapsed wall time', async () => {
    let now = 0
    const testClock = { now: () => now }
    const gateway: AgentProviderGateway = {
      async chat() {
        now = 24 * 60 * 60 * 1000
        return { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const budget = createRunBudget({})
    const { input, durable } = baseInput()
    const outcome = await runLoop({
      ...(input as unknown as AgentState),
      gateway,
      clock: testClock,
      budget
    })
    expect(outcome.status).toBe('completed')
    expect(durable.some((event) => event.kind === 'budget.warning')).toBe(false)
    expect(durable.some((event) => event.kind === 'budget.exhausted')).toBe(false)
    expect(durable.some((event) => event.kind === 'error')).toBe(false)
  })

  it('maps context assembly failures to a failed outcome with a durable error', async () => {
    const { gateway, calls } = gatewayOf([])
    const { input, durable } = baseInput({
      assemble: async () => {
        throw new AgentRuntimeError('CONTEXT_BUDGET_EXCEEDED')
      }
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
          contextBudgetTokens: 2000
        }
      })
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, signal: controller.signal })
    expect(outcome).toEqual({ status: 'cancelled' })
  })

  it('runs tool_workflow without calling the provider', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.step',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '步骤',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async (value) => value
      })
    )
    const { gateway, calls } = gatewayOf([])
    const workflowDefinition = definition({
      kind: 'workflow',
      allowedTools: ['test.step'],
      toolWorkflow: [{ toolId: 'test.step', input: { value: 1 } }],
      outputSchema: z.object({ value: z.number() })
    })
    const { input } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, provider: null })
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
      defineTool({
        id: 'test.snapshotStep',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '快照步骤',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async (input) => {
          executions.push(input)
          return input
        }
      })
    )
    let resolutions = 0
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      kind: 'workflow',
      allowedTools: ['test.snapshotStep'],
      toolWorkflow: [
        {
          toolId: 'test.snapshotStep',
          inputFromSnapshot: (snapshot: unknown) => {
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, provider: null })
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
      defineTool({
        id: 'test.snapshotStep',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '快照步骤',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return { value: 0 }
        }
      })
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      kind: 'workflow',
      allowedTools: ['test.snapshotStep'],
      toolWorkflow: [{ toolId: 'test.snapshotStep', inputFromSnapshot: () => ({ value: 'big' }) }],
      outputSchema: z.object({ value: z.number() })
    })
    const { input, durable } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, provider: null })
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
      defineTool({
        id: 'test.badStep',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '步骤',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => ({})
      })
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      kind: 'workflow',
      allowedTools: ['test.badStep'],
      toolWorkflow: [{ toolId: 'test.badStep', input: {} }],
      outputSchema: z.object({ answer: z.number() })
    })
    const { input } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, provider: null })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_OUTPUT_SCHEMA_INVALID' })
  })

  it('fails tool_workflow when a step needs an approval gate that is absent', async () => {
    let executions = 0
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.gatedStep',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '需要审批的步骤',
        inputSchema: z.object({}),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'workspace-write',
        approval: 'always',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions += 1
          return { value: 1 }
        }
      })
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      kind: 'workflow',
      allowedTools: ['test.gatedStep'],
      toolWorkflow: [{ toolId: 'test.gatedStep', input: {} }],
      outputSchema: z.object({ value: z.number() })
    })
    const { input, durable } = baseInput({ registry, definition: workflowDefinition })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, provider: null })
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

  it('tags live deltas and the assistant message with the same step index', async () => {
    const { input, live, durable } = baseInput()
    const gateway: AgentProviderGateway = {
      async chat(request) {
        request.onDelta?.('{"ans')
        request.onDelta?.('wer":42}')
        return { text: '{"answer":42}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(live.filter((item) => item.kind === 'message.delta').map((item) => item.payload)).toEqual([
      { kind: 'message.delta', text: '{"ans', stepIndex: 1 },
      { kind: 'message.delta', text: 'wer":42}', stepIndex: 1 }
    ])
    expect(live.find((item) => item.kind === 'status')?.payload).toEqual({
      kind: 'status',
      phase: 'thinking',
      stepIndex: 1
    })
    expect(durable.find((event) => event.kind === 'assistant.message')?.payload).toMatchObject({
      stepIndex: 1
    })
  })

  it('records consumed steers on the step user message', async () => {
    const { gateway } = gatewayOf([
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const { input, durable } = baseInput({
      inbox: { claim: () => ({ steers: ['保留选区边界'], injected: [] }) }
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    const userMessage = durable.find((event) => event.kind === 'user.message')
    expect(userMessage?.payload).toMatchObject({
      source: 'steer',
      steers: ['保留选区边界']
    })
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
      ...(input as unknown as AgentState),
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway: finalGateway('') })
    expect(outcome).toEqual({ status: 'completed', output: null })
    expect(durable.some((event) => event.kind === 'child.result' || event.kind === 'proposal')).toBe(false)
  })

  it('fails without a proposal when the completion guard rejects', async () => {
    const { input, durable } = baseInput({
      completionGuard: async () => ({ ok: false, code: 'AGENT_PIPELINE_FAILED', details: { children: [] } })
    })
    const outcome = await runLoop({
      ...(input as unknown as AgentState),
      gateway: finalGateway('{"answer":1}')
    })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_PIPELINE_FAILED' })
    expect(durable.some((event) => event.kind === 'proposal')).toBe(false)
    expect(durable.find((event) => event.kind === 'error')?.payload).toMatchObject({
      code: 'AGENT_PIPELINE_FAILED',
      details: { children: [] }
    })
  })

  it('merges degradedBy into the proposal payload before hashing', async () => {
    const { input, durable } = baseInput({
      completionGuard: async () => ({ ok: true, degradedBy: ['arun_child'] })
    })
    const outcome = await runLoop({
      ...(input as unknown as AgentState),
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway: finalGateway('') })
    expect(outcome).toEqual({ status: 'completed', output: null })
    expect(durable.find((event) => event.kind === 'error')?.payload).toMatchObject({
      code: 'AGENT_OUTPUT_SCHEMA_INVALID',
      details: { degradedBy: ['arun_child'] }
    })
  })

  it('wraps tool_workflow output as a child result', async () => {
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.childStep',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: '子步骤',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async (value) => value
      })
    )
    const { gateway } = gatewayOf([])
    const workflowDefinition = definition({
      kind: 'workflow',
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
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway, provider: null })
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
  const workflowBase = { kind: 'workflow' as const, allowedTools: ['test.step'] }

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

type GatewayStep = ProviderChatResult | AgentRuntimeError

function gatewayOfSteps(steps: GatewayStep[]): {
  gateway: AgentProviderGateway
  calls: ProviderChatInput[]
} {
  const calls: ProviderChatInput[] = []
  return {
    calls,
    gateway: {
      async chat(input) {
        calls.push(input)
        const next = steps.shift()
        if (!next) throw new Error('no more mock responses')
        if (next instanceof AgentRuntimeError) throw next
        return next
      }
    }
  }
}

const retryOk: ProviderChatResult = {
  text: '{"answer":1}',
  toolCalls: [],
  usage: null,
  providerRequestId: null
}

function retryDefinition() {
  return definition({ limits: {} })
}

describe('provider api retry', () => {
  it('retries a retryable provider failure and keeps the request bytes identical', async () => {
    const { gateway, calls } = gatewayOfSteps([
      new AgentRuntimeError('PROVIDER_RATE_LIMITED', { runId: 'arun_1', retryable: true, retryAfterMs: 10 }),
      retryOk
    ])
    const { input, durable } = baseInput({ definition: retryDefinition() })

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toMatchObject({ status: 'completed' })
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual(calls[1])
    const retries = durable.filter((event) => event.kind === 'api.retry')
    expect(retries).toHaveLength(1)
    expect(retries[0]?.payload).toMatchObject({ attempt: 1, maxRetries: 2, delayMs: 500 })
  })

  it('does not retry when the provider error has no retry metadata', async () => {
    const { gateway, calls } = gatewayOfSteps([
      new AgentRuntimeError('PROVIDER_RATE_LIMITED', { runId: 'arun_1' }),
      retryOk
    ])
    const { input, durable } = baseInput({ definition: retryDefinition() })

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toEqual({ status: 'failed', code: 'PROVIDER_RATE_LIMITED' })
    expect(calls).toHaveLength(1)
    expect(durable.some((event) => event.kind === 'api.retry')).toBe(false)
  })

  it('keeps non-retryable provider failures single-shot', async () => {
    const { gateway, calls } = gatewayOfSteps([
      new AgentRuntimeError('PROVIDER_AUTH_FAILED', { runId: 'arun_1', retryable: false }),
      retryOk
    ])
    const { input, durable } = baseInput({ definition: retryDefinition() })

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toEqual({ status: 'failed', code: 'PROVIDER_AUTH_FAILED' })
    expect(calls).toHaveLength(1)
    const error = durable.find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({ retryable: false })
  })
})

describe('provider api retry limits', () => {
  it('uses the default of two retries when the definition does not configure one', async () => {
    const { gateway, calls } = gatewayOfSteps([
      new AgentRuntimeError('PROVIDER_RATE_LIMITED', { runId: 'arun_1', retryable: true }),
      new AgentRuntimeError('PROVIDER_TIMEOUT', { runId: 'arun_1', retryable: true }),
      new AgentRuntimeError('PROVIDER_UNAVAILABLE', { runId: 'arun_1', retryable: true }),
      retryOk
    ])
    const { input, durable } = baseInput({ definition: retryDefinition() })

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toEqual({ status: 'failed', code: 'PROVIDER_UNAVAILABLE' })
    expect(calls).toHaveLength(3)
    expect(durable.filter((event) => event.kind === 'api.retry')).toHaveLength(2)
  })

  it('cancels during the retry backoff without issuing another request', async () => {
    const { gateway, calls } = gatewayOfSteps([
      new AgentRuntimeError('PROVIDER_RATE_LIMITED', { runId: 'arun_1', retryable: true, retryAfterMs: 500 })
    ])
    const { input } = baseInput({ definition: retryDefinition() })
    const controller = new AbortController()
    const wrappedEmitter = {
      async emit(body: Parameters<AgentState['emitter']['emit']>[0]) {
        if (body.kind === 'api.retry') controller.abort()
        await input.emitter.emit(body)
      },
      state: () => input.emitter.state()
    }

    const outcome = await runLoop({
      ...(input as unknown as AgentState),
      gateway,
      signal: controller.signal,
      emitter: wrappedEmitter
    })

    expect(outcome).toEqual({ status: 'cancelled' })
    expect(calls).toHaveLength(1)
  })
})

describe('provider finish reason failure', () => {
  it('fails with PROVIDER_CONTENT_FILTERED when the gateway reports the reason without throwing', async () => {
    const { input, durable } = baseInput()
    const gateway: AgentProviderGateway = {
      async chat() {
        return {
          text: 'partial',
          toolCalls: [],
          usage: null,
          providerRequestId: null,
          finishReason: 'content_filter'
        }
      }
    }

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome).toEqual({ status: 'failed', code: 'PROVIDER_CONTENT_FILTERED' })
    expect(
      durable.some(
        (event) =>
          event.kind === 'error' && (event.payload as { code?: string }).code === 'PROVIDER_CONTENT_FILTERED'
      )
    ).toBe(true)
  })
})

describe('budget warning reminder', () => {
  it('does not freeze high-cost tools while the budget is in warning', async () => {
    const execute = vi.fn(async () => ({}))
    const costly = defineTool({
      id: 'test.costly',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'costly',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'workspace-write',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: execute
    })
    const registry = createToolRegistry()
    registry.register(costly)
    let turn = 0
    const gateway: AgentProviderGateway = {
      async chat() {
        turn += 1
        return turn === 1
          ? {
              text: '',
              toolCalls: [{ id: 'call_costly', name: 'test.costly', argumentsJson: '{}' }],
              usage: { inputTokens: 90, outputTokens: 0 },
              providerRequestId: null
            }
          : { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const activeDefinition = definition({
      allowedTools: ['test.costly'],
      limits: { tokenBudget: 100 }
    })
    const { input } = baseInput({ registry, definition: activeDefinition })

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome.status).toBe('completed')
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('tool result model visibility', () => {
  it('truncates the model-visible tool message to head/tail within the global limit and keeps the persisted result full', async () => {
    const large = `${'汉'.repeat(10_000)}${'😀'.repeat(10_000)}${'x'.repeat(30_000)}`
    const blob = defineTool({
      id: 'test.blob',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'blob',
      inputSchema: z.object({}),
      outputSchema: z.object({ blob: z.string() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 200_000,
      concurrency: 'safe',
      execute: async () => ({ blob: large })
    })
    const registry = createToolRegistry()
    registry.register(blob)
    const calls: ProviderChatInput[] = []
    let turn = 0
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        turn += 1
        return turn === 1
          ? {
              text: '',
              toolCalls: [{ id: 'call_blob', name: 'test.blob', argumentsJson: '{}' }],
              usage: null,
              providerRequestId: null
            }
          : { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { input, durable } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.blob'] })
    })

    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })

    expect(outcome.status).toBe('completed')
    const toolMessage = calls[1]?.messages.find((message) => message.role === 'tool')
    expect(Buffer.byteLength(toolMessage!.text, 'utf8')).toBeLessThanOrEqual(AGENT_TOOL_OUTPUT_LIMIT)
    const visible = JSON.parse(toolMessage!.text) as Record<string, unknown>
    expect(visible).toMatchObject({
      truncated: true,
      callId: 'call_blob',
      readWith: 'agent.tool_result.read'
    })
    expect(typeof visible['head']).toBe('string')
    expect(typeof visible['tail']).toBe('string')
    expect(visible['head']).not.toHaveLength(0)
    expect(visible['tail']).not.toHaveLength(0)
    expect(String(visible['head'])).not.toContain('\ufffd')
    expect(String(visible['tail'])).not.toContain('\ufffd')
    expect(Number(visible['bytes'])).toBeGreaterThan(AGENT_TOOL_OUTPUT_LIMIT)
    const persisted = durable.find((event) => event.kind === 'tool.result')
    expect((persisted?.payload as { result?: { output?: { blob?: string } } }).result?.output?.blob).toBe(
      large
    )
  })
})

describe('budget ledger warnings', () => {
  it('reports the shared ledger remaining tokens and ledger snapshot in warnings', () => {
    const rolloutBudget = createRolloutBudget({ tokens: 500_000 }, { tokens: 458_346 })
    const budget = createRunBudget({}, { rolloutBudget })
    expect(budget.status()).toMatchObject({
      stage: 'warning',
      reason: 'rollout_budget',
      remainingTokens: 41_654,
      scope: 'rollout',
      ledger: { usedTokens: 458_346, limitTokens: 500_000 }
    })
    const laterRollout = createRolloutBudget({ tokens: 500_000 }, { tokens: 401_463 })
    const later = createRunBudget({}, { rolloutBudget: laterRollout })
    expect(later.status()).toMatchObject({
      stage: 'warning',
      reason: 'rollout_budget',
      remainingTokens: 98_537,
      scope: 'rollout',
      ledger: { usedTokens: 401_463, limitTokens: 500_000 }
    })
  })
})

describe('tool result read-back', () => {
  it('lets agent.tool_result.read return the durable result beyond the visible limit', async () => {
    const large = 'y'.repeat(45_000)
    const registry = createToolRegistry()
    registry.register(
      defineTool({
        id: 'test.blob',
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: 'blob',
        inputSchema: z.object({}),
        outputSchema: z.object({ text: z.string() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 200_000,
        concurrency: 'safe',
        execute: async () => ({ text: large })
      })
    )
    registry.register(
      createToolResultReadTool({
        async read(runId, callId) {
          expect([runId, callId]).toEqual(['arun_1', 'call_blob'])
          return { ok: true, output: { text: large } }
        }
      })
    )
    const calls: ProviderChatInput[] = []
    let turn = 0
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        turn += 1
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'call_blob', name: 'test.blob', argumentsJson: '{}' }],
            usage: null,
            providerRequestId: null
          }
        }
        if (turn === 2) {
          return {
            text: '',
            toolCalls: [
              { id: 'call_read', name: 'agent.tool_result.read', argumentsJson: '{"callId":"call_blob"}' }
            ],
            usage: null,
            providerRequestId: null
          }
        }
        return { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.blob', 'agent.tool_result.read'] })
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    const readMessage = calls[2]?.messages.filter((message) => message.role === 'tool').at(-1)
    const parsed = JSON.parse(readMessage!.text) as {
      ok: boolean
      output: { callId: string; result: { output: { text: string } } }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.output.callId).toBe('call_blob')
    expect(parsed.output.result.output.text).toBe(large)
  })
})

describe('loop tool context snapshot', () => {
  it('forwards the run snapshot into tool execution', async () => {
    const seen: unknown[] = []
    const snapshotTool = defineTool({
      id: 'test.snapshot',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'snapshot reader',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ ok: z.boolean() }).strict(),
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async (_input, context) => {
        seen.push(context.snapshot)
        return { ok: true }
      }
    })
    const registry = createToolRegistry()
    registry.register(snapshotTool)
    const { gateway } = gatewayOf([
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.snapshot', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      },
      { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
    ])
    const snapshot = { marker: 'frozen' }
    const { input } = baseInput({
      registry,
      definition: definition({ allowedTools: ['test.snapshot'] }),
      snapshot
    })
    const outcome = await runLoop({ ...(input as unknown as AgentState), gateway })
    expect(outcome.status).toBe('completed')
    expect(seen).toEqual([snapshot])
  })
})

it('loads only searched extensions on the next turn and denies guessed calls in the search turn', async () => {
  const registry = createToolRegistry()
  const ids = Array.from({ length: 100 }, (_, index) => `mcp.test.lookup_${index}@1`)
  let executions = 0
  for (const id of ids) {
    registry.register(
      defineTool({
        id,
        ui: staticToolUI('other', `工具 · ${id}`),
        version: '1',
        description: `Look up ${id}`,
        exposure: 'deferred',
        inputSchema: z.object({ query: z.string().describe('x'.repeat(600)) }),
        outputSchema: z.object({ ok: z.boolean() }),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          executions++
          return { ok: true }
        }
      })
    )
  }
  const reply = (toolCalls: ProviderChatResult['toolCalls'] = []): ProviderChatResult => ({
    text: toolCalls.length ? '' : '{"answer":42}',
    toolCalls,
    usage: null,
    providerRequestId: null
  })
  const target = ids[73]!
  const { gateway, calls } = gatewayOf([
    reply([
      { id: 'search', name: 'agent.tool_search', argumentsJson: JSON.stringify({ query: target }) },
      { id: 'guess', name: target, argumentsJson: '{"query":"not yet exposed"}' }
    ]),
    reply([{ id: 'use', name: target, argumentsJson: '{"query":"allowed"}' }]),
    reply()
  ])
  const { input, durable } = baseInput({
    registry,
    gateway,
    definition: definition({ allowedTools: ids, limits: { contextBudgetTokens: 4000 } })
  })
  expect(await runLoop({ ...input, gateway })).toMatchObject({ status: 'completed' })
  expect(calls[0]?.tools.map((tool) => tool.name)).toEqual(['agent.tool_search'])
  expect(calls[1]?.tools.map((tool) => tool.name)).toContain(target)
  expect(calls[1]?.tools.map((tool) => tool.name)).not.toContain(ids[0])
  expect(executions).toBe(1)
  expect(
    durable.find(
      (event) => event.kind === 'tool.result' && (event.payload as { callId: string }).callId === 'guess'
    )?.payload
  ).toMatchObject({ result: { ok: false, code: 'AGENT_TOOL_NOT_ALLOWED' } })
})

it('keeps a small extension catalog eagerly visible', async () => {
  const registry = createToolRegistry()
  registry.register(
    defineTool({
      id: 'custom.small',
      ui: staticToolUI('other', '测试工具'),
      version: '1',
      description: 'Small',
      exposure: 'deferred',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => ({})
    })
  )
  const { gateway, calls } = gatewayOf([
    { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
  ])
  const { input } = baseInput({
    registry,
    gateway,
    definition: definition({ allowedTools: ['custom.small'] })
  })
  expect(await runLoop({ ...input, gateway })).toMatchObject({ status: 'completed' })
  expect(calls[0]?.tools.map((tool) => tool.name)).toEqual(['custom.small'])
})

it('does not echo a guessed command into operation UI without a validated tool declaration', async () => {
  const { gateway } = gatewayOf([
    {
      text: '',
      toolCalls: [{ id: 'bad', name: 'bash.exec', argumentsJson: '{"command":"secret-command-token"}' }],
      usage: null,
      providerRequestId: null
    },
    { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
  ])
  const { input, durable } = baseInput({ gateway })
  expect(await runLoop({ ...input, gateway })).toMatchObject({ status: 'completed' })
  const operation = durable.find((event) => event.kind === 'operation.started')
  expect(JSON.stringify(operation)).not.toContain('secret-command-token')
})

it('keeps a registered but unexposed tool input out of operation previews', async () => {
  const registry = createToolRegistry()
  registry.register(
    defineTool({
      id: 'test.hidden',
      version: '1',
      description: 'hidden',
      inputSchema: z.object({ value: z.string() }),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      ui: { pending: ({ value }) => ({ kind: 'other', title: value, subtitle: null, content: [] }) },
      execute: async () => ({})
    })
  )
  const { gateway } = gatewayOf([
    {
      text: '',
      toolCalls: [{ id: 'hidden', name: 'test.hidden', argumentsJson: '{"value":"not-visible-token"}' }],
      usage: null,
      providerRequestId: null
    },
    { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
  ])
  const { input, durable } = baseInput({ registry, definition: definition({ allowedTools: [] }) })
  await runLoop({ ...input, gateway })
  expect(JSON.stringify(durable.filter((event) => event.kind.startsWith('operation.')))).not.toContain(
    'not-visible-token'
  )
})

it('records bounded structured workflow progress and ignores late reports after the terminal snapshot', async () => {
  const registry = createToolRegistry()
  let lateReport: (() => Promise<void>) | undefined
  registry.register(
    defineTool({
      id: 'test.progress',
      version: '1',
      description: 'progress',
      inputSchema: z.object({}),
      outputSchema: z.object({ value: z.number() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      ui: {
        pending: () => ({ kind: 'read', title: '进度测试', subtitle: null, content: [] }),
        progress: (_input, progress) => ({
          kind: 'read',
          title: '进度测试',
          subtitle: progress.message,
          content: []
        })
      },
      execute: async (_input, ctx) => {
        await ctx.reportProgress?.({ message: '第一个进度', fraction: 0.5 })
        await ctx.reportProgress?.({ message: 'x'.repeat(5000), fraction: 0.9 })
        lateReport = async () => {
          await ctx.reportProgress?.({ message: 'late-unwanted', fraction: 1 })
        }
        return { value: 1 }
      }
    })
  )
  const { input, durable } = baseInput({
    registry,
    definition: definition({
      kind: 'workflow',
      allowedTools: ['test.progress'],
      toolWorkflow: [{ toolId: 'test.progress', input: {} }],
      outputSchema: z.object({ value: z.number() })
    })
  })
  const { gateway } = gatewayOf([])
  expect(await runLoop({ ...input, gateway, provider: null })).toMatchObject({ status: 'completed' })
  await lateReport?.()
  const snapshots = durable
    .filter((event) => event.kind.startsWith('operation.'))
    .map(
      (event) =>
        (event.payload as { operation: { status: string; subtitle: string | null; revision: number } })
          .operation
    )
  expect(snapshots.map((snapshot) => snapshot.status)).toEqual(['pending', 'running', 'running', 'completed'])
  expect(snapshots[2]?.subtitle).toBe('第一个进度')
  expect(snapshots.at(-1)?.subtitle).toBeNull()
  expect(snapshots.map((snapshot) => snapshot.revision)).toEqual([0, 1, 2, 3])
  expect(JSON.stringify(snapshots)).not.toContain('late-unwanted')
})

it('uses the selected model tool estimator for exposure and mandatory tool budget', async () => {
  const registry = createToolRegistry()
  registry.register(
    defineTool({
      id: 'custom.model_cost',
      version: '1',
      description: 'Small generic description',
      exposure: 'deferred',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      ui: staticToolUI('other', 'Model cost'),
      execute: async () => ({})
    })
  )
  const { gateway, calls } = gatewayOf([
    { text: '{"answer":1}', toolCalls: [], usage: null, providerRequestId: null }
  ])
  const { input } = baseInput({
    registry,
    gateway,
    definition: definition({ allowedTools: ['custom.model_cost'], limits: { contextBudgetTokens: 4000 } })
  })
  const capabilities = {
    estimateToolTokens: (tools: readonly { name: string }[]) =>
      tools.some((tool) => tool.name === 'custom.model_cost') ? 5000 : 50
  }
  expect(await runLoop({ ...input, gateway, capabilities })).toMatchObject({ status: 'completed' })
  expect(calls[0]?.tools.map((tool) => tool.name)).toEqual(['agent.tool_search'])
})

function waitForCancellation(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}
