import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type Database from 'better-sqlite3'
import { hashCanonical, isTerminalRunStatus, newId, type AgentRunStatus } from '@agent2live/contracts'
import {
  staticToolUI,
  LEASE_TTL_MS,
  chainEventHash,
  createAgentHarness,
  createChunkEmitter,
  defineTool,
  serializableMessages,
  toolSideEffects,
  verifyEventChain,
  verifyReplay,
  type AgentChunkBody,
  type AgentDefinition,
  type AgentHarness,
  type AgentProviderGateway,
  type AgentStreamItem,
  type ChildAgentDefinition,
  type EnvelopeDraft,
  type PersistedAgentEvent,
  type PipelineAgentDefinition,
  type SingleAgentDefinition,
  type ProviderChatInput,
  type ToolHandle,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { createAgentStore, type AgentStore } from '../store'
import { sweepInterruptedRuns } from '../sweep'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface Runtime {
  db: Database.Database
  store: AgentStore
  clock: { now(): number; advance(ms: number): void }
  startHarness(input: {
    definitions: AgentDefinition[]
    tools?: readonly ToolHandle[]
    providerGateways?: AgentProviderGateway
    ownerId: string
  }): AgentHarness
}

/** 真实 SQLite 存储与可推进时钟：重启测试必须落在同一份数据库上，租约过期由测试显式推进。 */
function setup(): Runtime {
  const dir = mkdtempSync(join(tmpdir(), 'agent-restart-'))
  const db = openDatabase(join(dir, 'agent.sqlite'))
  migrate(db, migrations)
  let now = 1_000
  const clock = {
    now: () => now,
    advance: (ms: number) => {
      now += ms
    }
  }
  const store = createAgentStore({ db, clock })
  const harnesses: AgentHarness[] = []
  cleanups.push(async () => {
    for (const harness of harnesses) await harness.close().catch(() => undefined)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    db,
    store,
    clock,
    startHarness(input) {
      const harness = createAgentHarness({
        definitions: input.definitions,
        toolGateway: { list: () => input.tools ?? [] },
        providerGateways: input.providerGateways ?? {
          async chat() {
            throw new Error('provider is not used by these definitions')
          }
        },
        runStore: store,
        eventSink: store,
        eventBus: store,
        clock,
        ids: { next: (kind) => newId(kind) },
        ownerId: input.ownerId,
        media: {
          async resolve() {
            throw new Error('media is not used by these definitions')
          }
        }
      })
      harnesses.push(harness)
      return harness
    }
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`condition was not met: ${label}`)
}

async function waitForStatus(harness: AgentHarness, runId: string, status: AgentRunStatus): Promise<void> {
  await waitFor(async () => (await harness.getRun(runId))?.status === status, `${runId} -> ${status}`)
}

function payloadOf(event: { payload: unknown }): Record<string, unknown> {
  return event.payload as Record<string, unknown>
}

/** 直接落一个等待中的 run 与事件链：用于构造真实网关不会产生的损坏或半截记录。 */
async function seedWaitingRun(
  runtime: Runtime,
  runId: string,
  definitionId: string,
  bodies: AgentChunkBody[]
): Promise<void> {
  await runtime.store.createRun({
    id: runId,
    sessionId: newId('agentSession'),
    parentRunId: null,
    parentSessionId: null,
    depth: 0,
    definitionId,
    definitionVersion: '1.0.0',
    scope: { kind: 'testProject', id: 'project-1' },
    inputHash: 'a'.repeat(64),
    context: {},
    baseHashes: {},
    provider: { connectionId: 'conn_1', modelId: 'm' },
    idempotencyKey: `k-${runId}`,
    createdAt: runtime.clock.now()
  })
  await runtime.store.updateRun(runId, { status: 'running' })
  await runtime.store.updateRun(runId, { status: 'waiting_user' })
  const emitter = createChunkEmitter({
    runId,
    parentRunId: null,
    clock: runtime.clock,
    ids: { next: (kind) => newId(kind) },
    sink: runtime.store
  })
  for (const body of bodies) await emitter.emit(body)
}

/** 提问调用的事件前缀；argumentsJson 由调用方决定，便于构造损坏与已完成的边界。 */
function askEventBodies(argumentsJson: string, completed = false): AgentChunkBody[] {
  const bodies: AgentChunkBody[] = [
    {
      kind: 'tool.call.requested',
      call: { id: 'call_ask', name: 'agent.ask_user', argumentsJson }
    },
    {
      kind: 'tool.call.prepared',
      callId: 'call_ask',
      inputHash: 'a'.repeat(64),
      schemaHash: 'b'.repeat(64)
    },
    { kind: 'tool.call.started', callId: 'call_ask' }
  ]
  if (completed) bodies.push({ kind: 'tool.call.completed', callId: 'call_ask' })
  return bodies
}

function runInput(
  definitionId: string,
  idempotencyKey: string,
  provider: { connectionId: string; modelId: string } | null
) {
  return {
    definitionId,
    definitionVersion: '1.0.0',
    scope: { kind: 'testProject', id: 'project-1' },
    context: {},
    provider,
    idempotencyKey
  }
}

const askDefinition: AgentDefinition = {
  id: 'test.restart.ask',
  version: '1.0.0',
  kind: 'single',
  systemPrompt: 'ask the operator, then answer',
  allowedTools: ['agent.ask_user'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart/1',
  ambiguityHandling: 'ask',
  projection: null,
  limits: {}
}

const steerDefinition: AgentDefinition = {
  id: 'test.restart.steer',
  version: '1.0.0',
  kind: 'single',
  systemPrompt: 'follow the latest operator direction',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart-steer/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {}
}

const budgetChildDefinition: ChildAgentDefinition = {
  id: 'test.restart.child',
  version: '1.0.0',
  kind: 'child',
  systemPrompt: 'return a fixed child result',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart-child/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {}
}

const budgetPipelineDefinition: PipelineAgentDefinition = {
  id: 'test.restart.budget',
  version: '1.0.0',
  kind: 'pipeline',
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart-budget/1',
  limits: {
    tokenBudget: 5
  },
  allowedChildren: [
    { definitionId: budgetChildDefinition.id, definitionVersion: budgetChildDefinition.version }
  ],
  pipeline: async (ctx) => {
    await ctx.stage('run', () =>
      ctx.runAgent('slot.child', {
        definitionId: budgetChildDefinition.id,
        definitionVersion: budgetChildDefinition.version,
        task: 'child',
        context: {}
      })
    )
    return { ok: true }
  }
}

const askArgumentsJson = JSON.stringify({
  questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
  timeoutMs: 600_000
})

/**
 * 第一次模型调用提出一个问题，之后的调用给出结构化最终输出。
 * 计数保存在闭包里并跨 harness 重建共享，重启后的下一段循环仍拿到同一条脚本。
 */
function askGatewayOf(calls: ProviderChatInput[], argumentsJson = askArgumentsJson): AgentProviderGateway {
  return {
    async chat(input) {
      calls.push(input)
      if (calls.length === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'call_ask', name: 'agent.ask_user', argumentsJson }],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

describe('durable operator input restart recovery', () => {
  it('delivers a persisted steer accepted before a harness restart', async () => {
    const runtime = setup()
    const runId = 'arun_durable_steer'
    const request = runInput(steerDefinition.id, 'k-durable-steer', {
      connectionId: 'conn_1',
      modelId: 'm'
    })
    await runtime.store.createRun({
      id: runId,
      sessionId: newId('agentSession'),
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      inputHash: 'c'.repeat(64),
      context: {},
      baseHashes: {},
      provider: request.provider,
      idempotencyKey: request.idempotencyKey,
      createdAt: runtime.clock.now()
    })

    const first = runtime.startHarness({
      definitions: [steerDefinition],
      ownerId: 'steer-before-restart'
    })
    await first.steer(runId, '只修左上发梢')
    await first.close()

    const calls: ProviderChatInput[] = []
    const second = runtime.startHarness({
      definitions: [steerDefinition],
      providerGateways: {
        async chat(input) {
          calls.push(input)
          return {
            text: '{"ok":true}',
            toolCalls: [],
            usage: null,
            providerRequestId: null
          }
        }
      },
      ownerId: 'steer-after-restart'
    })
    await second.resume(runId)
    const settled = await second.awaitTerminal(runId)

    expect(settled.status).toBe('completed')
    expect(
      calls[0]?.messages.some((message) => message.role === 'user' && message.text.includes('只修左上发梢'))
    ).toBe(true)
    const userEvent = (await runtime.store.readEvents(runId, 0)).find(
      (event) => event.kind === 'user.message'
    )
    expect(payloadOf(userEvent!).source).toBe('steer')
  })
})

describe('workflow budget restart recovery', () => {
  it('reconstructs child usage before resuming a pipeline', async () => {
    const runtime = setup()
    const parentId = 'arun_budget_parent'
    const childId = 'arun_budget_child'
    const request = runInput(budgetPipelineDefinition.id, 'k-budget-restart', {
      connectionId: 'conn_1',
      modelId: 'm'
    })
    await runtime.store.createRun({
      id: parentId,
      sessionId: newId('agentSession'),
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      workflowName: budgetPipelineDefinition.id,
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      inputHash: 'd'.repeat(64),
      context: {},
      baseHashes: {},
      provider: request.provider,
      idempotencyKey: request.idempotencyKey,
      createdAt: runtime.clock.now()
    })
    await runtime.store.createRun({
      id: childId,
      sessionId: newId('agentSession'),
      parentRunId: parentId,
      parentSessionId: null,
      depth: 1,
      workflowName: budgetPipelineDefinition.id,
      definitionId: 'test.restart.child',
      definitionVersion: '1.0.0',
      scope: request.scope,
      inputHash: 'e'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'k-budget-child',
      createdAt: runtime.clock.now()
    })
    await runtime.store.updateRun(childId, { status: 'running' })
    await runtime.store.updateRun(childId, { status: 'completed', finishedAt: runtime.clock.now() })
    const emitter = createChunkEmitter({
      runId: childId,
      parentRunId: parentId,
      clock: runtime.clock,
      ids: { next: (kind) => newId(kind) },
      sink: runtime.store
    })
    await emitter.emit({
      kind: 'usage',
      usage: { inputTokens: 4, outputTokens: 2 }
    })

    let providerCalls = 0
    const harness = runtime.startHarness({
      definitions: [budgetPipelineDefinition, budgetChildDefinition],
      providerGateways: {
        async chat() {
          providerCalls += 1
          return {
            text: '{"ok":true}',
            toolCalls: [],
            usage: null,
            providerRequestId: null
          }
        }
      },
      ownerId: 'budget-after-restart'
    })

    await harness.resume(parentId)
    const settled = await harness.awaitTerminal(parentId)
    // 恢复时账本已耗尽：在记账边界直接失败，不再调用 Provider。
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_BUDGET_ROLLOUT_BUDGET')
    expect(providerCalls).toBe(0)
  })
})

function workflowDefinition(id: string, toolId: string): AgentDefinition {
  return {
    id,
    version: '1.0.0',
    kind: 'workflow',
    systemPrompt: `run ${toolId}`,
    allowedTools: [toolId],
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    proposalSchema: 'test-restart/1',
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: {},
    toolWorkflow: [{ toolId, input: {} }]
  }
}

/** 执行体在收到取消信号前保持挂起：测试用一次中断来结束崩溃现场，避免遗留真实定时器。 */
function blockingTool(id: string, sideEffect: ToolSideEffect) {
  const state = { started: false }
  const handle = defineTool({
    id,
    ui: staticToolUI('other', `工具 · ${id}`),
    version: '1.0.0',
    description: 'blocks until the run is aborted',
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    sideEffect,
    approval: 'never',
    timeoutMs: 5_000,
    maxOutputBytes: 1024,
    concurrency: 'safe',
    execute: async (_input, context) => {
      state.started = true
      if (!context.signal.aborted) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      return { ok: true }
    }
  })
  return { handle, started: () => state.started }
}

function approvalTool(id: string): ToolHandle {
  return defineTool({
    id,
    ui: staticToolUI('other', `工具 · ${id}`),
    version: '1.0.0',
    description: 'requires a decision',
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    sideEffect: 'workspace-write',
    approval: 'always',
    timeoutMs: 5_000,
    maxOutputBytes: 1024,
    concurrency: 'safe',
    execute: async () => ({ ok: true })
  })
}

describe('waiting_user restart recovery', () => {
  it('re-arms the persisted question across a harness restart and completes the run', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(calls)
    const first = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-before'
    })
    const run = await first.createRun(
      runInput(askDefinition.id, 'k-restart-ask', { connectionId: 'conn_1', modelId: 'm' })
    )
    await waitForStatus(first, run.id, 'waiting_user')
    await waitFor(async () => {
      const events = await runtime.store.readEvents(run.id, 0)
      return events.some((event) => event.kind === 'tool.call.started')
    }, 'ask tool started')

    // 关闭等同进程退出：等待中的 run 保留原状态与悬空调用，不写取消结果。
    await first.close()
    const afterClose = await runtime.store.getRun(run.id)
    expect(afterClose?.status).toBe('waiting_user')
    expect(afterClose?.leaseOwner).toBeNull()
    const beforeRestart = await runtime.store.readEvents(run.id, 0)
    expect(beforeRestart.some((event) => event.kind === 'tool.result')).toBe(false)
    expect(beforeRestart.some((event) => event.kind === 'tool.call.completed')).toBe(false)

    const second = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-after'
    })
    const resumed = await second.resume(run.id)
    expect(resumed.status).toBe('waiting_user')

    await second.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    const settled = await second.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')

    const events = await runtime.store.readEvents(run.id, 0)
    expect(verifyEventChain(events)).toEqual({ ok: true })
    expect(verifyReplay(events)).toEqual({ ok: true })
    const answerCompletions = events.filter(
      (event) => event.kind === 'tool.call.completed' && payloadOf(event).callId === 'call_ask'
    )
    expect(answerCompletions).toHaveLength(1)
    const answerResults = events.filter(
      (event) => event.kind === 'tool.result' && payloadOf(event).callId === 'call_ask'
    )
    expect(answerResults).toHaveLength(1)
    expect(payloadOf(answerResults[0]!).result).toEqual({
      ok: true,
      output: { answers: [{ questionId: 'q1', value: 'yes', usedDefault: false }] }
    })
    // 回答只作为工具结果进入历史：每步一条投影用户消息，没有额外的回答消息。
    const userMessages = events.filter((event) => event.kind === 'user.message')
    expect(userMessages).toHaveLength(2)
    expect(userMessages.every((event) => payloadOf(event).source === 'input')).toBe(true)

    expect(calls).toHaveLength(2)
    const resumedCall = calls[1]!
    const resumedUsers = resumedCall.messages.filter((message) => message.role === 'user')
    expect(resumedUsers).toHaveLength(1)
    expect(resumedUsers.some((message) => message.text.includes('yes'))).toBe(false)
    const resumedTools = resumedCall.messages.filter((message) => message.role === 'tool')
    expect(resumedTools).toHaveLength(1)
    expect(resumedTools[0]!.text).toContain('"value":"yes"')

    const invocation = runtime.db
      .prepare(
        "select status, output_hash from agent_tool_invocations where run_id = ? and tool_id = 'agent.ask_user'"
      )
      .get(run.id) as { status: string; output_hash: string | null }
    expect(invocation.status).toBe('succeeded')
    expect(invocation.output_hash).toBe(
      hashCanonical({ answers: [{ questionId: 'q1', value: 'yes', usedDefault: false }] })
    )
  })

  it('completes the re-armed question with defaults after it times out', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(
      calls,
      JSON.stringify({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm', defaultValue: 'yes' }],
        timeoutMs: 1_000
      })
    )
    const first = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-before'
    })
    const run = await first.createRun(
      runInput(askDefinition.id, 'k-restart-timeout', { connectionId: 'conn_1', modelId: 'm' })
    )
    await waitForStatus(first, run.id, 'waiting_user')
    await first.close()

    const second = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-after'
    })
    await second.resume(run.id)
    const settled = await second.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const results = (await runtime.store.readEvents(run.id, 0)).filter(
      (event) => event.kind === 'tool.result'
    )
    expect(results).toHaveLength(1)
    expect(payloadOf(results[0]!).result).toEqual({
      ok: true,
      output: { answers: [{ questionId: 'q1', value: 'yes', usedDefault: true }] }
    })
  })

  it('keeps a waiting run waiting when no question can be restored', async () => {
    const runtime = setup()
    const harness = runtime.startHarness({ definitions: [askDefinition], ownerId: 'restart-empty' })
    const events = [
      {
        schemaVersion: 'agent-chunk/2' as const,
        surfaceOp: 'none' as const,
        eventId: newId('agentEvent'),
        runId: 'arun_no_ask',
        parentRunId: null,
        seq: 1,
        emittedAt: runtime.clock.now(),
        kind: 'checkpoint' as const,
        payload: {
          kind: 'checkpoint',
          checkpointId: 'cp_1',
          stepIndex: 1,
          lastSeq: 0,
          lastHash: null,
          projection: null,
          baseHashes: {},
          budget: { steps: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0 },
          snapshotRefHash: null
        },
        eventHash: hashCanonical({ marker: 'empty-ask' })
      }
    ]
    await runtime.store.createRun({
      id: 'arun_no_ask',
      sessionId: newId('agentSession'),
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: askDefinition.id,
      definitionVersion: '1.0.0',
      scope: { kind: 'testProject', id: 'project-1' },
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: { connectionId: 'conn_1', modelId: 'm' },
      idempotencyKey: 'k-restart-empty',
      createdAt: runtime.clock.now()
    })
    await runtime.store.updateRun('arun_no_ask', { status: 'running' })
    await runtime.store.updateRun('arun_no_ask', { status: 'waiting_user' })
    for (const event of events) await runtime.store.appendDurable(event)

    const resumed = await harness.resume('arun_no_ask')
    expect(resumed.status).toBe('waiting_user')
    // 没有可重建的问题时保持等待，不凭空产生回答或启动循环。
    await expect(
      harness.answerUser('arun_no_ask', { answers: [{ questionId: 'q1', value: 'yes' }] })
    ).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_ACTIVE' })
    expect((await harness.getRun('arun_no_ask'))?.status).toBe('waiting_user')
  })

  it('fails the re-armed question when it times out without defaults', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(
      calls,
      JSON.stringify({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
        timeoutMs: 1_000
      })
    )
    const first = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-before'
    })
    const run = await first.createRun(
      runInput(askDefinition.id, 'k-restart-timeout-fail', {
        connectionId: 'conn_1',
        modelId: 'm'
      })
    )
    await waitForStatus(first, run.id, 'waiting_user')
    await first.close()

    const second = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-after'
    })
    await second.resume(run.id)
    const settled = await second.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_ASK_TIMED_OUT')

    const events = await runtime.store.readEvents(run.id, 0)
    expect(verifyEventChain(events)).toEqual({ ok: true })
    expect(verifyReplay(events)).toEqual({ ok: true })
    const results = events.filter((event) => event.kind === 'tool.result')
    expect(results).toHaveLength(1)
    expect(payloadOf(results[0]!).result).toEqual({
      ok: false,
      code: 'AGENT_ASK_TIMED_OUT',
      detail: null
    })
    const error = events.find((event) => event.kind === 'error')
    expect(payloadOf(error!)).toMatchObject({ code: 'AGENT_ASK_TIMED_OUT', retryable: false })
    const invocation = runtime.db
      .prepare(
        "select status, error_code from agent_tool_invocations where run_id = ? and tool_id = 'agent.ask_user'"
      )
      .get(run.id) as { status: string; error_code: string | null }
    expect(invocation.status).toBe('failed')
    expect(invocation.error_code).toBe('AGENT_ASK_TIMED_OUT')
  })

  it('rejects incomplete or unknown answers to a re-armed question', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(
      calls,
      JSON.stringify({
        questions: [
          { id: 'q1', prompt: '继续？', type: 'confirm' },
          { id: 'q2', prompt: '用什么名字？', type: 'text' }
        ],
        timeoutMs: 600_000
      })
    )
    const first = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-before'
    })
    const run = await first.createRun(
      runInput(askDefinition.id, 'k-restart-validate', { connectionId: 'conn_1', modelId: 'm' })
    )
    await waitForStatus(first, run.id, 'waiting_user')
    await first.close()

    const second = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'restart-after'
    })
    try {
      await second.resume(run.id)
      await expect(
        second.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
      ).rejects.toMatchObject({
        code: 'TOOL_INPUT_INVALID',
        details: { reason: 'ANSWER_INCOMPLETE' }
      })
      expect((await second.getRun(run.id))?.status).toBe('waiting_user')
      await expect(
        second.answerUser(run.id, {
          answers: [
            { questionId: 'q3', value: 'x' },
            { questionId: 'q2', value: 'y' }
          ]
        })
      ).rejects.toMatchObject({
        code: 'TOOL_INPUT_INVALID',
        details: { reason: 'ANSWER_QUESTION_MISMATCH' }
      })
      expect((await second.getRun(run.id))?.status).toBe('waiting_user')

      await second.answerUser(run.id, {
        answers: [
          { questionId: 'q1', value: 'yes' },
          { questionId: 'q2', value: 'y' }
        ]
      })
      expect((await second.awaitTerminal(run.id)).status).toBe('completed')
      const results = (await runtime.store.readEvents(run.id, 0)).filter(
        (event) => event.kind === 'tool.result'
      )
      expect(results).toHaveLength(1)
      expect(payloadOf(results[0]!).result).toEqual({
        ok: true,
        output: {
          answers: [
            { questionId: 'q1', value: 'yes', usedDefault: false },
            { questionId: 'q2', value: 'y', usedDefault: false }
          ]
        }
      })
    } finally {
      await second.close()
    }
  })

  it('stays waiting when the persisted ask arguments cannot be parsed', async () => {
    const runtime = setup()
    const harness = runtime.startHarness({ definitions: [askDefinition], ownerId: 'broken-args' })
    await seedWaitingRun(runtime, 'arun_bad_args', askDefinition.id, askEventBodies('{"questions": ['))
    const before = await runtime.store.readEvents('arun_bad_args', 0)

    const resumed = await harness.resume('arun_bad_args')
    expect(resumed.status).toBe('waiting_user')
    await expect(
      harness.answerUser('arun_bad_args', { answers: [{ questionId: 'q1', value: 'yes' }] })
    ).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE',
      details: { reason: 'NO_PENDING_QUESTION' }
    })
    expect((await harness.getRun('arun_bad_args'))?.status).toBe('waiting_user')
    expect(await runtime.store.readEvents('arun_bad_args', 0)).toEqual(before)
  })

  it('stays waiting when the ask completed without a persisted result', async () => {
    const runtime = setup()
    const harness = runtime.startHarness({ definitions: [askDefinition], ownerId: 'half-ask' })
    await seedWaitingRun(runtime, 'arun_half_ask', askDefinition.id, askEventBodies(askArgumentsJson, true))
    const before = await runtime.store.readEvents('arun_half_ask', 0)

    const resumed = await harness.resume('arun_half_ask')
    expect(resumed.status).toBe('waiting_user')
    await expect(
      harness.answerUser('arun_half_ask', { answers: [{ questionId: 'q1', value: 'yes' }] })
    ).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE',
      details: { reason: 'NO_PENDING_QUESTION' }
    })
    expect((await harness.getRun('arun_half_ask'))?.status).toBe('waiting_user')
    expect(await runtime.store.readEvents('arun_half_ask', 0)).toEqual(before)
  })

  it('refuses an answer that races close on an in-memory question', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(calls)
    const first = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'race-before'
    })
    const run = await first.createRun(
      runInput(askDefinition.id, 'k-race-live', { connectionId: 'conn_1', modelId: 'm' })
    )
    await waitForStatus(first, run.id, 'waiting_user')

    const answer = first.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    const closing = first.close()
    const [answered] = await Promise.allSettled([answer, closing])
    expect(answered).toMatchObject({
      status: 'rejected',
      reason: { code: 'AGENT_RUN_NOT_ACTIVE' }
    })

    // 关闭后 run 必须停在等待态：回答被拒绝，事件流没有结果，也没有留存的驱动。
    const settled = await runtime.store.getRun(run.id)
    expect(settled?.status).toBe('waiting_user')
    expect(settled?.leaseOwner).toBeNull()
    expect((await runtime.store.readEvents(run.id, 0)).some((event) => event.kind === 'tool.result')).toBe(
      false
    )

    const second = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'race-after'
    })
    await second.resume(run.id)
    await second.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    expect((await second.awaitTerminal(run.id)).status).toBe('completed')
  })

  it('refuses an answer that starts a microtask ahead of close on a re-armed question', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(calls)
    const first = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'race-before'
    })
    const run = await first.createRun(
      runInput(askDefinition.id, 'k-race-rearmed', { connectionId: 'conn_1', modelId: 'm' })
    )
    await waitForStatus(first, run.id, 'waiting_user')
    await first.close()

    const second = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'race-after'
    })
    await second.resume(run.id)
    const answer = second.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    // 让回答先走过一两个微任务，再与关闭竞争：关闭必须等待它落定或拒绝。
    await Promise.resolve()
    await Promise.resolve()
    const closing = second.close()
    const [answered] = await Promise.allSettled([answer, closing])
    expect(answered).toMatchObject({
      status: 'rejected',
      reason: { code: 'AGENT_RUN_NOT_ACTIVE' }
    })

    const settled = await runtime.store.getRun(run.id)
    expect(settled?.status).toBe('waiting_user')
    expect(settled?.leaseOwner).toBeNull()
    expect((await runtime.store.readEvents(run.id, 0)).some((event) => event.kind === 'tool.result')).toBe(
      false
    )

    const third = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'race-retry'
    })
    await third.resume(run.id)
    await third.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    expect((await third.awaitTerminal(run.id)).status).toBe('completed')
  })

  it('appends one result pair when a re-armed answer races its timeout', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(
      calls,
      JSON.stringify({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
        timeoutMs: 1_000
      })
    )
    const first = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'race-timeout-before'
    })
    const run = await first.createRun(
      runInput(askDefinition.id, 'k-race-ask-timeout', {
        connectionId: 'conn_1',
        modelId: 'm'
      })
    )
    await waitForStatus(first, run.id, 'waiting_user')
    await first.close()

    const second = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'race-timeout-after'
    })
    await second.resume(run.id)

    // 让超时路径先进入状态读取并停在那里，再从回答侧提交：两条路径在真实实现里
    // 只有一方能领取等待点，事件流必须只出现一对 completed/result。
    const originalGetRun = runtime.store.getRun.bind(runtime.store)
    let holdNext = true
    let markEntered: () => void = () => undefined
    let releaseHold: () => void = () => undefined
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    runtime.store.getRun = async (id) => {
      if (holdNext && id === run.id) {
        holdNext = false
        markEntered()
        await new Promise<void>((resolve) => {
          releaseHold = resolve
        })
      }
      return originalGetRun(id)
    }
    try {
      await entered
      await second.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    } finally {
      runtime.store.getRun = originalGetRun
      releaseHold()
    }

    const settled = await second.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const events = await runtime.store.readEvents(run.id, 0)
    expect(verifyEventChain(events)).toEqual({ ok: true })
    const completions = events.filter(
      (event) => event.kind === 'tool.call.completed' && payloadOf(event).callId === 'call_ask'
    )
    expect(completions).toHaveLength(1)
    const results = events.filter(
      (event) => event.kind === 'tool.result' && payloadOf(event).callId === 'call_ask'
    )
    expect(results).toHaveLength(1)
    expect(payloadOf(results[0]!).result).toEqual({
      ok: true,
      output: { answers: [{ questionId: 'q1', value: 'yes', usedDefault: false }] }
    })
  })

  it('aborts and awaits the loop after a successful answer transition', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(calls)
    const harness = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'answer-then-close'
    })
    const run = await harness.createRun(
      runInput(askDefinition.id, 'k-answer-then-close', {
        connectionId: 'conn_1',
        modelId: 'm'
      })
    )
    await waitForStatus(harness, run.id, 'waiting_user')

    // 回答已经交付给循环后再关闭：关闭必须中止并等待循环，而不是保留一个已推进的 run。
    await harness.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    await expect(harness.close()).resolves.toBeUndefined()

    const settled = await runtime.store.getRun(run.id)
    expect(settled).not.toBeNull()
    expect(isTerminalRunStatus(settled!.status)).toBe(true)
    expect(settled?.leaseOwner).toBeNull()
    const events = await runtime.store.readEvents(run.id, 0)
    expect(verifyEventChain(events)).toEqual({ ok: true })
    const completions = events.filter((event) => event.kind === 'tool.call.completed')
    const results = events.filter((event) => event.kind === 'tool.result')
    expect(completions).toHaveLength(1)
    expect(results).toHaveLength(1)
  })

  it('does not revert a retained run owned by another worker', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(calls)
    const harness = runtime.startHarness({
      definitions: [askDefinition],
      providerGateways: gateway,
      ownerId: 'stale-owner'
    })
    const run = await harness.createRun(
      runInput(askDefinition.id, 'k-owned-elsewhere', {
        connectionId: 'conn_1',
        modelId: 'm'
      })
    )
    await waitForStatus(harness, run.id, 'waiting_user')
    await harness.close()

    // 另一个 worker 接管并把 run 推进到 running；旧实例再次关闭时不得强行回退。
    expect(await runtime.store.acquireLease(run.id, 'other-owner', runtime.clock.now() + LEASE_TTL_MS)).toBe(
      true
    )
    await runtime.store.updateRun(run.id, { status: 'running' })

    await expect(harness.close()).resolves.toBeUndefined()
    const settled = await runtime.store.getRun(run.id)
    expect(settled?.status).toBe('running')
    expect(settled?.leaseOwner).toBe('other-owner')
  })
})

describe('interrupted run sweep on restart', () => {
  it('converges a side-effecting interruption to unknown_outcome after the lease expires', async () => {
    const runtime = setup()
    const { handle, started } = blockingTool('test.restart.write', 'workspace-write')
    const harness = runtime.startHarness({
      definitions: [workflowDefinition('test.restart.write.run', handle.id)],
      tools: [handle],
      ownerId: 'crash-writer'
    })
    const run = await harness.createRun(runInput('test.restart.write.run', 'k-crash-write', null))
    await waitFor(started, 'write tool started')
    const running = await runtime.store.getRun(run.id)
    expect(running?.status).toBe('running')
    expect(running?.leaseOwner).toBe('crash-writer')

    // 不释放租约，直接越过 TTL：扫描必须按过期租约处理并 fail closed。
    runtime.clock.advance(LEASE_TTL_MS + 1)
    const results = await sweepInterruptedRuns({
      store: runtime.store,
      sideEffectOf: toolSideEffects([handle]),
      clock: runtime.clock,
      ids: { next: (kind) => newId(kind) },
      ownerId: 'crash-writer',
      startupLeaseInterpretation: 'treatAsStale'
    })
    expect(results).toContainEqual({ runId: run.id, decision: 'unknown_outcome' })
    const settled = await runtime.store.getRun(run.id)
    expect(settled?.status).toBe('unknown_outcome')
    expect(settled?.errorCode).toBe('AGENT_RUN_INTERRUPTED')
    // 有副作用中断不得重入：resume 对已收敛的 run 直接拒绝。
    await expect(harness.resume(run.id)).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_ACTIVE' })
  })

  it('leaves a read-only interruption resumable after the lease expires', async () => {
    const runtime = setup()
    const { handle, started } = blockingTool('test.restart.read', 'read')
    const harness = runtime.startHarness({
      definitions: [workflowDefinition('test.restart.read.run', handle.id)],
      tools: [handle],
      ownerId: 'crash-reader'
    })
    const run = await harness.createRun(runInput('test.restart.read.run', 'k-crash-read', null))
    await waitFor(started, 'read tool started')

    runtime.clock.advance(LEASE_TTL_MS + 1)
    const results = await sweepInterruptedRuns({
      store: runtime.store,
      sideEffectOf: toolSideEffects([handle]),
      clock: runtime.clock,
      ids: { next: (kind) => newId(kind) },
      ownerId: 'crash-reader',
      startupLeaseInterpretation: 'treatAsStale'
    })
    expect(results).toContainEqual({ runId: run.id, decision: 'resume' })
    const settled = await runtime.store.getRun(run.id)
    expect(settled?.status).toBe('running')
    expect(settled?.errorCode).toBeNull()
  })

  it('converges an interrupted waiting_approval run to unknown_outcome', async () => {
    const runtime = setup()
    const handle = approvalTool('test.restart.approval')
    const harness = runtime.startHarness({
      definitions: [workflowDefinition('test.restart.approval.run', handle.id)],
      tools: [handle],
      ownerId: 'crash-approval'
    })
    const run = await harness.createRun(runInput('test.restart.approval.run', 'k-crash-approval', null))
    await waitForStatus(harness, run.id, 'waiting_approval')
    expect(await runtime.store.findPendingApproval(run.id)).not.toBeNull()

    runtime.clock.advance(LEASE_TTL_MS + 1)
    const results = await sweepInterruptedRuns({
      store: runtime.store,
      sideEffectOf: toolSideEffects([handle]),
      clock: runtime.clock,
      ids: { next: (kind) => newId(kind) },
      ownerId: 'crash-approval',
      startupLeaseInterpretation: 'treatAsStale'
    })
    expect(results).toContainEqual({ runId: run.id, decision: 'unknown_outcome' })
    const settled = await runtime.store.getRun(run.id)
    expect(settled?.status).toBe('unknown_outcome')
    expect(settled?.errorCode).toBe('AGENT_RUN_INTERRUPTED')
    // 扫描只收敛 run，不代替操作者决定审批。
    expect(await runtime.store.findPendingApproval(run.id)).not.toBeNull()
  })

  it('converges a corrupt event chain instead of trusting it', async () => {
    const runtime = setup()
    await runtime.store.createRun({
      id: 'arun_corrupt',
      sessionId: newId('agentSession'),
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: 'test.restart.read.run',
      definitionVersion: '1.0.0',
      scope: { kind: 'testProject', id: 'project-1' },
      inputHash: 'b'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'k-corrupt',
      createdAt: runtime.clock.now()
    })
    await runtime.store.updateRun('arun_corrupt', { status: 'running' })
    await runtime.store.appendDurable({
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none' as const,
      eventId: newId('agentEvent'),
      runId: 'arun_corrupt',
      parentRunId: null,
      seq: 1,
      emittedAt: runtime.clock.now(),
      kind: 'tool.call.started',
      payload: { kind: 'tool.call.started', callId: 'call_1' },
      eventHash: 'f'.repeat(64)
    })

    const results = await sweepInterruptedRuns({
      store: runtime.store,
      sideEffectOf: () => null,
      clock: runtime.clock,
      ids: { next: (kind) => newId(kind) }
    })
    expect(results).toContainEqual({
      runId: 'arun_corrupt',
      decision: 'unknown_outcome',
      reason: 'EVENT_CHAIN_INVALID'
    })
    const settled = await runtime.store.getRun('arun_corrupt')
    expect(settled?.status).toBe('unknown_outcome')
    expect(settled?.errorCode).toBe('AGENT_RUN_INTERRUPTED')
  })
})

/** 单次模型调用直接返回结构化最终输出；用于观察恢复后请求的系统提示词与重放消息。 */
function finalGateway(calls: ProviderChatInput[]): AgentProviderGateway {
  return {
    async chat(input) {
      calls.push(input)
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

const replayDefinition: SingleAgentDefinition = {
  id: 'test.restart.replay',
  version: '1.0.0',
  kind: 'single',
  systemPrompt: 'resume the run',
  allowedTools: ['test.restart.read'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart-replay/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {}
}

const aggregateChild: ChildAgentDefinition = {
  id: 'test.restart.aggregate_child',
  version: '1.0.0',
  kind: 'child',
  systemPrompt: 'return a fixed child result',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart-aggregate-child/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {}
}

const aggregatePipeline: PipelineAgentDefinition = {
  id: 'test.restart.aggregate',
  version: '1.0.0',
  kind: 'pipeline',
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart-aggregate/1',
  limits: {},
  allowedChildren: [{ definitionId: aggregateChild.id, definitionVersion: aggregateChild.version }],
  pipeline: async (ctx) => {
    await ctx.stage('run', () =>
      ctx.runAgent('slot.child', {
        definitionId: aggregateChild.id,
        definitionVersion: aggregateChild.version,
        task: 'child',
        context: {}
      })
    )
    return { ok: true }
  }
}

/** 构造一轮已持久化工具结果、用量与检查点的半截运行，供重启重放校验。 */
async function seedReplayHistory(
  runtime: Runtime,
  runId: string,
  definition: SingleAgentDefinition
): Promise<void> {
  const contextHash = 'c'.repeat(64)
  const toolSchemaHash = hashCanonical([])
  const request = {
    connectionId: 'conn_1',
    modelId: 'm',
    maxTokens: 100,
    responseFormat: 'json' as const,
    systemHash: hashCanonical(definition.systemPrompt),
    contextHash
  }
  const requestHash = hashCanonical({
    ...request,
    messages: serializableMessages([{ role: 'user', text: 'hi' }]),
    toolSchemaHash
  })
  const head = await appendChained(runtime, runId, [
    {
      kind: 'user.message',
      payload: {
        kind: 'user.message',
        message: { text: 'hi', images: [] },
        source: 'input',
        contextHash
      }
    },
    {
      kind: 'assistant.message',
      payload: {
        kind: 'assistant.message',
        text: 'call',
        toolCalls: [{ id: 'call_read', name: 'test.restart.read', argumentsJson: '{"n":1}' }],
        requestHash,
        toolSchemaHash,
        request,
        stepIndex: 1
      }
    },
    {
      kind: 'tool.result',
      payload: { kind: 'tool.result', callId: 'call_read', result: { ok: true, output: { value: 1 } } }
    },
    { kind: 'usage', payload: { kind: 'usage', usage: { inputTokens: 4, outputTokens: 2 } } }
  ])
  await appendChained(
    runtime,
    runId,
    [
      {
        kind: 'checkpoint',
        payload: {
          kind: 'checkpoint',
          checkpointId: 'cp_1',
          stepIndex: 1,
          lastSeq: 4,
          lastHash: head[3]?.eventHash ?? null,
          projection: null,
          baseHashes: {},
          budget: { steps: 1, toolCalls: 1, inputTokens: 4, outputTokens: 2 },
          snapshotRefHash: null
        }
      }
    ],
    5,
    head[3]?.eventHash ?? null
  )
}

/** 构造已完成子 run 与父 pipeline 阶段起点的重启现场；子结果只能按记录复用。 */
async function seedAggregateChild(
  runtime: Runtime,
  parentId: string,
  childId: string,
  parentSessionId: string,
  pipeline: PipelineAgentDefinition,
  child: ChildAgentDefinition
): Promise<void> {
  const scope = { kind: 'testProject', id: 'project-1' }
  const provider = { connectionId: 'conn_1', modelId: 'm' }
  await seedQueuedRun(runtime, {
    runId: parentId,
    definitionId: pipeline.id,
    definitionVersion: '1.0.0',
    idempotencyKey: 'k-aggregate-parent',
    sessionId: parentSessionId,
    workflowName: pipeline.id,
    provider
  })
  const childContext = { task: 'child', label: 'child' }
  await runtime.store.createRun({
    id: childId,
    sessionId: newId('agentSession'),
    parentRunId: parentId,
    parentSessionId,
    depth: 1,
    workflowName: pipeline.id,
    definitionId: child.id,
    definitionVersion: child.version,
    scope,
    inputHash: hashCanonical({
      definitionId: child.id,
      definitionVersion: child.version,
      scope,
      context: childContext
    }),
    context: childContext,
    baseHashes: {},
    provider,
    idempotencyKey: `child:${parentId}:slot.child`,
    createdAt: runtime.clock.now()
  })
  await runtime.store.updateRun(childId, { status: 'running' })
  await runtime.store.updateRun(childId, {
    status: 'completed',
    output: {
      kind: 'child_result',
      resultSchema: child.proposalSchema,
      resultHash: hashCanonical({ ok: true }),
      payload: { ok: true }
    },
    finishedAt: runtime.clock.now()
  })
  await appendChained(runtime, parentId, [
    { kind: 'pipeline.stage.started', payload: { kind: 'pipeline.stage.started', stageId: 'run' } }
  ])
  await runtime.store.updateRun(parentId, { status: 'running' })
}

function versionedDefinition(version: string, systemPrompt: string): AgentDefinition {
  return {
    id: 'test.restart.versioned',
    version,
    kind: 'single',
    systemPrompt,
    allowedTools: [],
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    proposalSchema: 'test-restart-versioned/1',
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: {}
  }
}

async function seedQueuedRun(
  runtime: Runtime,
  input: {
    runId: string
    definitionId: string
    definitionVersion: string
    idempotencyKey: string
    sessionId?: string
    workflowName?: string
    provider?: { connectionId: string; modelId: string } | null
  }
): Promise<void> {
  await runtime.store.createRun({
    id: input.runId,
    sessionId: input.sessionId ?? newId('agentSession'),
    parentRunId: null,
    parentSessionId: null,
    depth: 0,
    ...(input.workflowName === undefined ? {} : { workflowName: input.workflowName }),
    definitionId: input.definitionId,
    definitionVersion: input.definitionVersion,
    scope: { kind: 'testProject', id: 'project-1' },
    inputHash: hashCanonical({ runId: input.runId }),
    context: {},
    baseHashes: {},
    provider: input.provider === undefined ? { connectionId: 'conn_1', modelId: 'm' } : input.provider,
    idempotencyKey: input.idempotencyKey,
    createdAt: runtime.clock.now()
  })
}

/** 按真实链式规则写入一段事件流；用于在真实 SQLite 上构造重启前的半截运行。 */
async function appendChained(
  runtime: Runtime,
  runId: string,
  bodies: ReadonlyArray<{ kind: AgentChunkBody['kind']; payload: unknown }>,
  startSeq = 1,
  previousHash: string | null = null
): Promise<PersistedAgentEvent[]> {
  const appended: PersistedAgentEvent[] = []
  let hash = previousHash
  for (const [index, body] of bodies.entries()) {
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
      eventId: newId('agentEvent'),
      runId,
      parentRunId: null,
      seq: startSeq + index,
      emittedAt: runtime.clock.now(),
      kind: body.kind,
      payload: body.payload
    }
    const eventHash = chainEventHash(hash, draft)
    const event = { ...draft, eventHash }
    await runtime.store.appendDurable(event)
    appended.push(event)
    hash = eventHash
  }
  return appended
}

describe('definition version binding on restart', () => {
  it('binds the definition version recorded on the run after restart', async () => {
    const runtime = setup()
    const runId = 'arun_version_bound'
    await seedQueuedRun(runtime, {
      runId,
      definitionId: 'test.restart.versioned',
      definitionVersion: '1.0.0',
      idempotencyKey: 'k-version-bound'
    })
    const calls: ProviderChatInput[] = []
    const harness = runtime.startHarness({
      definitions: [
        versionedDefinition('1.0.0', 'version one prompt'),
        versionedDefinition('2.0.0', 'version two prompt')
      ],
      providerGateways: finalGateway(calls),
      ownerId: 'version-after-restart'
    })

    await harness.resume(runId)
    const settled = await harness.awaitTerminal(runId)

    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.messages.find((message) => message.role === 'system')?.text).toBe('version one prompt')
  })

  it('fails closed when the recorded definition version is no longer registered', async () => {
    const runtime = setup()
    const runId = 'arun_version_missing'
    await seedQueuedRun(runtime, {
      runId,
      definitionId: 'test.restart.versioned',
      definitionVersion: '1.0.0',
      idempotencyKey: 'k-version-missing'
    })
    const calls: ProviderChatInput[] = []
    const harness = runtime.startHarness({
      definitions: [versionedDefinition('2.0.0', 'version two prompt')],
      providerGateways: finalGateway(calls),
      ownerId: 'version-missing'
    })

    const resumed = await harness.resume(runId)
    expect(resumed.status).toBe('failed')
    expect(resumed.errorCode).toBe('AGENT_DEFINITION_NOT_FOUND')
    expect(calls).toHaveLength(0)
  })
})

describe('replay continuity on restart', () => {
  it('resumes from persisted tool results without re-executing tools or re-charging usage', async () => {
    const runtime = setup()
    const runId = 'arun_resume_replay_charge'
    await seedQueuedRun(runtime, {
      runId,
      definitionId: replayDefinition.id,
      definitionVersion: '1.0.0',
      idempotencyKey: 'k-replay-charge'
    })
    await runtime.store.updateRun(runId, { status: 'running' })
    await seedReplayHistory(runtime, runId, replayDefinition)
    let executed = 0
    const calls: ProviderChatInput[] = []
    const readTool = defineTool({
      id: 'test.restart.read',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'read tool',
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 1_000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => {
        executed += 1
        return { value: 1 }
      }
    })
    const harness = runtime.startHarness({
      definitions: [replayDefinition],
      tools: [readTool],
      providerGateways: finalGateway(calls),
      ownerId: 'replay-after-restart'
    })

    await harness.resume(runId)
    const settled = await harness.awaitTerminal(runId)

    expect(settled.status).toBe('completed')
    expect(settled.output).toMatchObject({ kind: 'proposal', payload: { ok: true } })
    expect(executed).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.messages.find((message) => message.role === 'tool')?.text).toBe(
      '{"ok":true,"output":{"value":1}}'
    )
    const events = await runtime.store.readEvents(runId, 0)
    expect(verifyEventChain(events)).toEqual({ ok: true })
    expect(events.filter((event) => event.kind === 'tool.result')).toHaveLength(1)
    const checkpoint = payloadOf(events.filter((event) => event.kind === 'checkpoint').at(-1)!)
    expect(checkpoint.budget).toEqual({ steps: 2, toolCalls: 1, inputTokens: 4, outputTokens: 2 })
  })
})

describe('restart stream replay', () => {
  it('replays durable events from a restarted harness without gaps or duplicates', async () => {
    const runtime = setup()
    const calls: ProviderChatInput[] = []
    const first = runtime.startHarness({
      definitions: [steerDefinition],
      providerGateways: finalGateway(calls),
      ownerId: 'sse-before'
    })
    const run = await first.createRun(
      runInput(steerDefinition.id, 'k-sse-restart', { connectionId: 'conn_1', modelId: 'm' })
    )
    expect((await first.awaitTerminal(run.id)).status).toBe('completed')
    await first.close()
    const total = (await runtime.store.readEvents(run.id, 0)).length

    const second = runtime.startHarness({
      definitions: [steerDefinition],
      providerGateways: finalGateway(calls),
      ownerId: 'sse-after'
    })
    const items: AgentStreamItem[] = []
    for await (const item of second.subscribe(run.id, 0)) items.push(item)
    const durable = items.filter((item) => item.kind === 'durable')
    expect(durable.map((item) => item.event.seq)).toEqual(
      Array.from({ length: total }, (_, index) => index + 1)
    )
    expect(items.at(-1)).toEqual({ kind: 'status', status: 'completed' })

    const replayed: AgentStreamItem[] = []
    for await (const item of second.subscribe(run.id, 2)) replayed.push(item)
    const replayedSeqs = replayed.flatMap((item) => (item.kind === 'durable' ? [item.event.seq] : []))
    expect(replayedSeqs).toEqual(Array.from({ length: total - 2 }, (_, index) => index + 3))
    expect(replayed.at(-1)).toEqual({ kind: 'status', status: 'completed' })
  })
})

describe('pipeline child aggregation on restart', () => {
  it('reuses the completed child and records one children summary after restart', async () => {
    const runtime = setup()
    const parentId = 'arun_aggregate_parent'
    const childId = 'arun_aggregate_child'
    const parentSessionId = newId('agentSession')
    await seedAggregateChild(runtime, parentId, childId, parentSessionId, aggregatePipeline, aggregateChild)

    const harness = runtime.startHarness({
      definitions: [aggregatePipeline, aggregateChild],
      providerGateways: {
        async chat() {
          throw new Error('provider must not be called by a terminal child')
        }
      },
      ownerId: 'aggregate-after-restart'
    })

    await harness.resume(parentId)
    const settled = await harness.awaitTerminal(parentId)

    expect(settled.status).toBe('completed')
    expect(settled.output).toMatchObject({ kind: 'proposal', payload: { ok: true } })
    const events = await runtime.store.readEvents(parentId, 0)
    expect(verifyEventChain(events)).toEqual({ ok: true })
    expect(verifyReplay(events)).toEqual({ ok: true })
    const completed = events.filter((event) => event.kind === 'pipeline.stage.completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]?.payload).toMatchObject({
      stageId: 'run',
      status: 'completed',
      children: [{ slotId: 'slot.child', childRunId: childId, status: 'completed' }],
      childrenSummary: { completed: 1, failed: 0, cancelled: 0, unknownOutcome: 0 }
    })
    expect(await runtime.store.listChildRuns(parentId)).toHaveLength(1)
  })
})

describe('pending approval association on restart', () => {
  it('keeps the pending approval bound to its run after crash convergence', async () => {
    const runtime = setup()
    const handle = approvalTool('test.restart.approval.association')
    const definitions = [workflowDefinition('test.restart.approval.association.run', handle.id)]
    const harness = runtime.startHarness({
      definitions,
      tools: [handle],
      ownerId: 'approval-crash'
    })
    const run = await harness.createRun(
      runInput('test.restart.approval.association.run', 'k-crash-approval-association', null)
    )
    await waitForStatus(harness, run.id, 'waiting_approval')
    const pending = await runtime.store.findPendingApproval(run.id)
    if (pending === null) throw new Error('pending approval was not persisted')

    runtime.clock.advance(LEASE_TTL_MS + 1)
    const results = await sweepInterruptedRuns({
      store: runtime.store,
      sideEffectOf: toolSideEffects([handle]),
      clock: runtime.clock,
      ids: { next: (kind) => newId(kind) },
      ownerId: 'approval-crash',
      startupLeaseInterpretation: 'treatAsStale'
    })
    expect(results).toContainEqual({ runId: run.id, decision: 'unknown_outcome' })
    expect(await runtime.store.findPendingApproval(run.id)).toMatchObject({
      id: pending.id,
      runId: run.id,
      toolId: handle.id,
      toolCallId: pending.toolCallId,
      toolCallRecordId: pending.toolCallRecordId,
      inputHash: pending.inputHash,
      status: 'pending'
    })
    await expect(harness.decideApproval(pending.id, 'approved')).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE'
    })
  })
})
