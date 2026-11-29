import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type Database from 'better-sqlite3'
import { hashCanonical, newId, type AgentRunStatus } from '@agent2live/contracts'
import {
  LEASE_TTL_MS,
  createAgentHarness,
  defineTool,
  toolSideEffects,
  verifyEventChain,
  verifyReplay,
  type AgentDefinition,
  type AgentHarness,
  type AgentProviderGateway,
  type ProviderChatInput,
  type ToolHandle,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import { openDatabase } from '../db/client'
import { migrate } from '../db/migrate'
import { createAgentStore, type AgentStore } from './store'
import { sweepInterruptedRuns } from './sweep'

const migrations = fileURLToPath(new URL('../../migrations', import.meta.url))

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
  executionMode: 'model',
  systemPolicy: 'ask the operator, then answer',
  allowedTools: ['agent.ask_user'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-restart/1',
  ambiguityPolicy: 'ask',
  projection: null,
  limits: { maxSteps: 4, maxWallTimeMs: 60_000, maxToolCalls: 4 }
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

function workflowDefinition(id: string, toolId: string): AgentDefinition {
  return {
    id,
    version: '1.0.0',
    executionMode: 'tool_workflow',
    systemPolicy: `run ${toolId}`,
    allowedTools: [toolId],
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    proposalSchema: 'test-restart/1',
    ambiguityPolicy: 'fail_with_questions',
    projection: null,
    limits: { maxSteps: 1, maxWallTimeMs: 60_000, maxToolCalls: 1 },
    toolWorkflow: [{ toolId, input: {} }]
  }
}

/** 执行体在收到取消信号前保持挂起：测试用一次中断来结束崩溃现场，避免遗留真实定时器。 */
function blockingTool(id: string, sideEffect: ToolSideEffect) {
  const state = { started: false }
  const handle = defineTool(
    {
      id,
      version: '1.0.0',
      description: 'blocks until the run is aborted',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ ok: z.boolean() }).strict(),
      sideEffect,
      approval: 'never',
      timeoutMs: 5_000,
      maxOutputBytes: 1024,
      concurrency: 'safe'
    },
    async (_input, context) => {
      state.started = true
      if (!context.signal.aborted) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      return { ok: true }
    }
  )
  return { handle, started: () => state.started }
}

function approvalTool(id: string): ToolHandle {
  return defineTool(
    {
      id,
      version: '1.0.0',
      description: 'requires a decision',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ ok: z.boolean() }).strict(),
      sideEffect: 'workspace-write',
      approval: 'always',
      timeoutMs: 5_000,
      maxOutputBytes: 1024,
      concurrency: 'safe'
    },
    async () => ({ ok: true })
  )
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
    expect(resumedUsers).toHaveLength(2)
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
        schemaVersion: 'agent-chunk/1' as const,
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
          budget: { steps: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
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
      ownLeasePolicy: 'residual'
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
      ownLeasePolicy: 'residual'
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
      ownLeasePolicy: 'residual'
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
      schemaVersion: 'agent-chunk/1',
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
