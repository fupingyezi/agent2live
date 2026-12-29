import { staticToolUI } from '../../operations/presentation'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { hashCanonical } from '@agent2live/contracts'
import { assembleContext, DEFAULT_CONTEXT_BUDGET_TOKENS } from '../../context/assembler'
import type { NonPipelineAgentDefinition, SingleAgentDefinition } from '../../agent/definitions'
import type { AgentMessage, ProviderToolCall } from '../../loop/messages'
import type { AgentProviderGateway, ProviderChatInput, ProviderChatResult } from '../../ports/provider'
import type { PersistedAgentEvent } from '../../events/types'
import type { ToolInvocationRecorder } from '../../ports/store'
import { createRunBudget, runLoop, type AgentState } from '../../loop/engine'
import { createDefaultPolicyEngine } from '../../policy/engine'
import { rebuildHistory, verifyReplay } from '../../replay/rebuild'
import { defineTool, type ToolHandle } from '../../tools/definition'
import { createToolRegistry, type ToolRegistry } from '../../tools/registry'
import {
  compactAssistantHistory,
  compactedAssistantText,
  compactedToolResultText,
  compactHistory
} from '../compaction'

const outputSchema = z.object({ answer: z.number() })

const BLOB_SIZE = 400

function definition(overrides: Partial<SingleAgentDefinition> = {}): SingleAgentDefinition {
  return {
    id: 'test.compaction',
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
  }
}

function blobTool(): ToolHandle {
  return defineTool({
    id: 'test.blob',
    ui: staticToolUI('other', '测试工具'),
    version: '1.0.0',
    description: '大结果',
    inputSchema: z.object({}),
    outputSchema: z.object({ blob: z.string() }),
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 1000,
    maxOutputBytes: 20_000,
    concurrency: 'safe',
    execute: async () => ({ blob: 'x'.repeat(BLOB_SIZE) })
  })
}

function toolCalls(first: number, count: number): ProviderToolCall[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `c${first + index}`,
    name: 'test.blob',
    argumentsJson: '{}'
  }))
}

function response(text: string, calls: ProviderToolCall[] = []): ProviderChatResult {
  return { text, toolCalls: calls, usage: null, providerRequestId: null }
}

/** 两步各四个工具调用，第三步给出最终输出：恰好覆盖折叠发生的边界。 */
function eightResultResponses(): ProviderChatResult[] {
  return [response('', toolCalls(1, 4)), response('', toolCalls(5, 4)), response('{"answer":1}')]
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
  return {
    durable,
    emitter: {
      async emit(body: { kind: string; [key: string]: unknown }) {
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

const noopInvocations: ToolInvocationRecorder = {
  async begin() {
    return 'atin_noop'
  },
  async mark() {},
  async recordDenied() {}
}

function baseInput(
  registry: ToolRegistry,
  active: NonPipelineAgentDefinition,
  gateway: AgentProviderGateway
) {
  const { emitter, durable } = emitterOf()
  const input: AgentState = {
    runId: 'arun_compact',
    scope: { kind: 'artProject', id: 'artProject_1' },
    definition: active,
    snapshot: {},
    registry,
    gateway,
    emitter,
    inbox,
    clock,
    media,
    provider: { connectionId: 'conn_1', modelId: 'm' },
    budget: createRunBudget(active.limits),
    signal: new AbortController().signal,
    baseHashes: {},
    invocations: noopInvocations,
    policy: createDefaultPolicyEngine(),
    isChild: false,
    assemble: async ({ definition: definitionOfRun, snapshot, steers, injected, history }) => {
      const assembled = await assembleContext({
        systemPrompt: definitionOfRun.systemPrompt,
        projection: definitionOfRun.projection,
        snapshot,
        steers,
        injected,
        history,
        budgetTokens: definitionOfRun.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
        media
      })
      return {
        messages: assembled.messages,
        contextHash: assembled.contextHash,
        estimatedTokens: assembled.estimatedTokens,
        truncations: assembled.truncations
      }
    }
  }
  return { emitter, durable, input }
}

async function runCompactionScenario(contextBudgetTokens: number) {
  const registry = createToolRegistry()
  registry.register(blobTool())
  const { gateway, calls } = gatewayOf(eightResultResponses())
  const active = definition({
    allowedTools: ['test.blob'],
    limits: { contextBudgetTokens }
  })
  const { input, durable } = baseInput(registry, active, gateway)
  const outcome = await runLoop({ ...input, gateway })
  return { outcome, calls, durable }
}

function persisted(durable: Array<{ kind: string; payload: unknown; seq: number }>): PersistedAgentEvent[] {
  return durable.map((event) => ({
    seq: event.seq,
    kind: event.kind,
    payload: event.payload
  })) as unknown as PersistedAgentEvent[]
}

function replayError(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected replay to fail')
}

describe('compaction', () => {
  it('compacts old tool results deterministically and keeps the last four verbatim', async () => {
    const { outcome, calls, durable } = await runCompactionScenario(1000)
    expect(outcome.status).toBe('completed')
    expect(durable.filter((event) => event.kind === 'context.compacted')).toHaveLength(1)

    const compaction = durable.find((event) => event.kind === 'context.compacted') as {
      seq: number
      payload: {
        fromSeq: number
        toSeq: number
        replacedToolResults: number
        replacedCallIds: string[]
      }
    }
    const results = durable.filter((event) => event.kind === 'tool.result')
    expect(compaction.payload.replacedToolResults).toBe(4)
    expect(compaction.payload.replacedCallIds).toEqual(['c1', 'c2', 'c3', 'c4'])
    expect(compaction.payload.fromSeq).toBe(results[0]!.seq)
    expect(compaction.payload.toSeq).toBe(results[3]!.seq)

    const toolMessages = calls[2]!.messages.filter((message) => message.role === 'tool')
    // 折叠不删除消息：八条工具结果都仍在请求里，只是前四条换成占位文本。
    expect(toolMessages).toHaveLength(8)
    expect(toolMessages.map((message) => message.toolCallId)).toEqual([
      'c1',
      'c2',
      'c3',
      'c4',
      'c5',
      'c6',
      'c7',
      'c8'
    ])
    expect(toolMessages.slice(0, 4).map((message) => message.text)).toEqual(
      ['c1', 'c2', 'c3', 'c4'].map(compactedToolResultText)
    )
    const verbatim = JSON.stringify({ ok: true, output: { blob: 'x'.repeat(BLOB_SIZE) } })
    expect(toolMessages.slice(4).map((message) => message.text)).toEqual(
      Array.from({ length: 4 }, () => verbatim)
    )
  })

  it('emits the compaction immediately before the checkpoint of that step', async () => {
    const { durable } = await runCompactionScenario(1000)
    const kinds = durable.map((event) => event.kind)
    const index = kinds.indexOf('context.compacted')
    expect(index).toBeGreaterThanOrEqual(0)
    expect(kinds[index + 1]).toBe('checkpoint')
    const checkpoint = durable[index + 1] as { seq: number; payload: { stepIndex: number; lastSeq: number } }
    expect(checkpoint.payload.stepIndex).toBe(3)
    // 边界检查点记录的是压缩事件之后的链尾，恢复时能读到同一份压缩历史。
    expect(checkpoint.payload.lastSeq).toBe(durable[index]!.seq)
  })

  it('applies compaction when rebuilding and when verifying request hashes', async () => {
    const { durable } = await runCompactionScenario(1000)
    const events = persisted(durable)
    expect(verifyReplay(events)).toEqual({ ok: true })

    const history = rebuildHistory(events)
    const tools = history.filter((message) => message.role === 'tool')
    expect(tools).toHaveLength(8)
    expect(tools.slice(0, 4).map((message) => message.text)).toEqual(
      ['c1', 'c2', 'c3', 'c4'].map(compactedToolResultText)
    )
    expect(tools.slice(4).every((message) => !message.text.includes('"compacted"'))).toBe(true)

    // 丢弃压缩事件后同一请求按未折叠历史复算，hash 立即失配：压缩历史才是请求的事实来源。
    const thirdAssistant = durable.find(
      (event) =>
        event.kind === 'assistant.message' && (event.payload as { text: string }).text === '{"answer":1}'
    )
    expect(thirdAssistant).toBeDefined()
    const withoutCompaction = events.filter((event) => event.kind !== 'context.compacted')
    expect(verifyReplay(withoutCompaction)).toEqual({ ok: false, seq: thirdAssistant!.seq })
  })

  it('rejects a compaction tampered with an unknown call id at the compaction event', async () => {
    const { durable } = await runCompactionScenario(1000)
    const events = persisted(durable)
    const compaction = durable.find((event) => event.kind === 'context.compacted')
    expect(compaction).toBeDefined()
    const tampered = events.map((event) =>
      event.kind === 'context.compacted'
        ? {
            ...event,
            payload: {
              ...(event.payload as Record<string, unknown>),
              // 换入一个未知 id：已知 seq 的最大值不再等于记录区间，不能靠未知项放宽定位。
              replacedCallIds: ['c1', 'c2', 'c3', 'c9']
            }
          }
        : event
    )
    expect(replayError(() => verifyReplay(tampered))).toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'COMPACTION_INVALID', seq: compaction!.seq }
    })
  })

  it('rejects a compaction event whose seq range does not match the recorded results', async () => {
    const { durable } = await runCompactionScenario(1000)
    const events = persisted(durable)
    const tampered = events.map((event) =>
      event.kind === 'context.compacted'
        ? {
            ...event,
            payload: {
              ...(event.payload as Record<string, unknown>),
              toSeq: (event.payload as { toSeq: number }).toSeq + 1
            }
          }
        : event
    )
    expect(replayError(() => verifyReplay(tampered))).toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'COMPACTION_INVALID' }
    })
    expect(replayError(() => rebuildHistory(tampered))).toMatchObject({
      code: 'AGENT_REPLAY_INVALID'
    })
  })

  it('is idempotent across repeated checkpoint compaction on the same history', () => {
    const history: AgentMessage[] = []
    const seqs = new Map<string, number>()
    const verbatim = JSON.stringify({ ok: true, output: { blob: 'x'.repeat(BLOB_SIZE) } })
    for (let index = 1; index <= 8; index += 1) {
      history.push({ role: 'tool', toolCallId: `c${index}`, text: verbatim })
      seqs.set(`c${index}`, 100 + index)
    }
    const first = compactHistory({ history, toolResultSeqs: seqs, messageBudgetTokens: 1000 })
    expect(first).toEqual({ fromSeq: 101, toSeq: 104, replacedCallIds: ['c1', 'c2', 'c3', 'c4'] })
    const placeholders = () =>
      history.filter((message) => message.text === compactedToolResultText(message.toolCallId!)).length
    expect(placeholders()).toBe(4)
    // 最近四条没有更早候选，重复边界不得再次替换或发射。
    expect(compactHistory({ history, toolResultSeqs: seqs, messageBudgetTokens: 1000 })).toBeNull()
    expect(placeholders()).toBe(4)
    expect(history).toHaveLength(8)
  })

  it('leaves tool results without a recorded seq untouched', () => {
    const history: AgentMessage[] = [{ role: 'tool', toolCallId: 'prefix_call', text: 'prefix output' }]
    const seqs = new Map<string, number>()
    const verbatim = JSON.stringify({ ok: true, output: { blob: 'x'.repeat(BLOB_SIZE) } })
    for (let index = 1; index <= 8; index += 1) {
      history.push({ role: 'tool', toolCallId: `c${index}`, text: verbatim })
      seqs.set(`c${index}`, 100 + index)
    }
    const plan = compactHistory({
      history,
      toolResultSeqs: seqs,
      messageBudgetTokens: 1000,
      fromIndex: 1
    })
    expect(plan?.replacedCallIds).toEqual(['c1', 'c2', 'c3', 'c4'])
    // 会话前缀来自先前 run，没有本 run 的 seq，不得被折叠。
    expect(history[0]).toEqual({ role: 'tool', toolCallId: 'prefix_call', text: 'prefix output' })
  })

  it('leaves runs below the trigger threshold unchanged', async () => {
    const { outcome, calls, durable } = await runCompactionScenario(32_000)
    expect(outcome.status).toBe('completed')
    expect(durable.some((event) => event.kind === 'context.compacted')).toBe(false)
    const toolMessages = calls[2]!.messages.filter((message) => message.role === 'tool')
    expect(toolMessages).toHaveLength(8)
    expect(toolMessages.every((message) => !message.text.includes('"compacted"'))).toBe(true)
    expect(verifyReplay(persisted(durable))).toEqual({ ok: true })
  })

  it('rejects a malformed compaction payload even without conversation events', () => {
    const events = [
      {
        seq: 1,
        kind: 'context.compacted',
        payload: {
          kind: 'context.compacted',
          fromSeq: 1,
          toSeq: 1,
          replacedToolResults: 1
        }
      }
    ] as unknown as PersistedAgentEvent[]
    expect(replayError(() => verifyReplay(events))).toMatchObject({ code: 'AGENT_REPLAY_INVALID' })
  })

  it('rejects a compaction range that points at or past its own event', () => {
    const events = [
      {
        seq: 1,
        kind: 'context.compacted',
        payload: {
          kind: 'context.compacted',
          fromSeq: 1,
          toSeq: 1,
          replacedToolResults: 1,
          replacedCallIds: ['unknown']
        }
      }
    ] as unknown as PersistedAgentEvent[]
    expect(replayError(() => verifyReplay(events))).toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'COMPACTION_INVALID', field: 'toSeq' }
    })
  })
})

describe('compactAssistantHistory', () => {
  function assistant(text: string, toolCalls?: AgentMessage['toolCalls']): AgentMessage {
    return toolCalls ? { role: 'assistant', text, toolCalls } : { role: 'assistant', text }
  }

  it('folds the oldest plain assistant messages and keeps the most recent ones', () => {
    const first = assistant('x'.repeat(200))
    const second = assistant('second')
    const latest = assistant('latest')
    const history = [first, second, latest]

    const plan = compactAssistantHistory({
      history,
      assistantSeqs: new Map([
        [1, first],
        [2, second],
        [3, latest]
      ]),
      force: true
    })

    expect(plan.replacedSeqs).toEqual([1])
    expect(history.map((message) => message.text)).toEqual([compactedAssistantText(), 'second', 'latest'])
    expect(plan.freedTokens).toBeGreaterThan(0)
  })

  it('never folds an assistant message that still owns tool calls', () => {
    const withCalls = assistant('calls', [{ id: 'c1', name: 't', argumentsJson: '{}' }])
    const plain = assistant('plain')
    const history = [withCalls, plain]

    const plan = compactAssistantHistory({
      history,
      assistantSeqs: new Map([
        [1, withCalls],
        [2, plain]
      ]),
      force: true,
      keepRecent: 0
    })

    expect(plan.replacedSeqs).toEqual([2])
    expect(history[0]!.text).toBe('calls')
  })

  it('is idempotent once the placeholder is in place', () => {
    const first = assistant('first')
    const second = assistant('second')
    const history = [first, second]
    const assistantSeqs = new Map([
      [1, first],
      [2, second]
    ])

    compactAssistantHistory({ history, assistantSeqs, force: true, keepRecent: 0 })
    const again = compactAssistantHistory({ history, assistantSeqs, force: true, keepRecent: 0 })

    expect(again.replacedSeqs).toEqual([])
    expect(again.freedTokens).toBe(0)
  })
})
