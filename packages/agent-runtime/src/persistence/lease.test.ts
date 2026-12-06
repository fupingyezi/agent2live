import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { emptyAgentSessionState, hashCanonical, type AgentRunStatus } from '@agent2live/contracts'
import { LEASE_HEARTBEAT_MS, LEASE_TTL_MS, createAgentHarness, type AgentHarness } from '../harness/harness'
import {
  AgentRuntimeError,
  type AgentChildResultRecord,
  type AgentDefinition,
  type ChildAgentDefinition,
  type CoordinatorAgentDefinition,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionImage,
  type AgentSessionMemory,
  type AgentSessionRecord,
  type AgentSkillBindingRecord,
  type ApprovalProofRecord,
  type EventSink,
  type IdGenerator,
  type NewAgentRunRecord,
  type NewAgentSessionRecord,
  type PendingApproval,
  type PersistedAgentEvent,
  type ProviderChatInput,
  type ToolCallRecord
} from '../contracts'
import type { ApprovalGate } from '../interaction/approval'
import { verifyEventChain } from '../replay/rebuild'
import { defineTool, type AgentToolGateway } from '../tools/definition'

const definition: AgentDefinition = {
  id: 'test.lease',
  version: '1.0.0',
  kind: 'single',
  systemPolicy: 'sys',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }),
  proposalSchema: 'test-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 2, maxWallTimeMs: 60_000, maxToolCalls: 0 }
}

const askDefinition: AgentDefinition = {
  ...definition,
  id: 'test.lease.ask',
  allowedTools: ['agent.ask_user'],
  ambiguityPolicy: 'ask',
  limits: { maxSteps: 3, maxWallTimeMs: 60_000, maxToolCalls: 2 }
}

const approvalDefinition: AgentDefinition = {
  ...definition,
  id: 'test.lease.approval',
  allowedTools: ['test.lease.write'],
  limits: { maxSteps: 3, maxWallTimeMs: 60_000, maxToolCalls: 2 }
}

const childDefinition: ChildAgentDefinition = {
  ...definition,
  id: 'test.lease.child',
  kind: 'child',
  role: { nodeType: 'agent', writesCandidate: false }
}

const coordinatorDefinition: CoordinatorAgentDefinition = {
  ...definition,
  id: 'test.lease.coordinator',
  kind: 'coordinator',
  allowedTools: ['orchestration.dispatch'],
  orchestration: {
    name: 'test.lease.flow',
    allowedChildDefinitionIds: ['test.lease.child'],
    nodeQuotas: { agent: 2 },
    maxDepth: 2,
    maxNodes: 2,
    maxConcurrentReadOnly: 2
  },
  limits: {
    maxSteps: 4,
    maxWallTimeMs: 60_000,
    maxToolCalls: 4,
    costBudget: { meter: 'tokens', limit: 100_000 }
  }
}

const slowWriteDefinition: AgentDefinition = {
  ...definition,
  id: 'test.lease.slow-write',
  allowedTools: ['test.lease.slow'],
  limits: { maxSteps: 3, maxWallTimeMs: 600_000, maxToolCalls: 2 }
}

const writeTool = defineTool(
  {
    id: 'test.lease.write',
    version: '1.0.0',
    description: '写入',
    inputSchema: z.object({}),
    outputSchema: z.object({ ok: z.boolean() }),
    sideEffect: 'workspace-write',
    approval: 'always',
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    concurrency: 'safe'
  },
  async () => ({ ok: true })
)

/** 阻塞到 run 被中止的副作用工具：让 started 事件与调用行停留在执行中。 */
function slowWriteTool(onExecute: () => void) {
  return defineTool(
    {
      id: 'test.lease.slow',
      version: '1.0.0',
      description: '慢速副作用工具',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      sideEffect: 'workspace-write',
      approval: 'never',
      timeoutMs: 600_000,
      maxOutputBytes: 1024,
      concurrency: 'exclusive'
    },
    async (_input, context) => {
      onExecute()
      await new Promise<never>((_resolve, reject) => {
        if (context.signal.aborted) {
          reject(new AgentRuntimeError('AGENT_RUN_CANCELLED'))
          return
        }
        context.signal.addEventListener('abort', () => reject(new AgentRuntimeError('AGENT_RUN_CANCELLED')), {
          once: true
        })
      })
      throw new Error('unreachable')
    }
  )
}

function slowWriteGateway(): AgentProviderGateway {
  let turn = 0
  return {
    async chat() {
      turn += 1
      if (turn === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'call_slow', name: 'test.lease.slow', argumentsJson: '{}' }],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

const modelInput = {
  definitionId: definition.id,
  definitionVersion: definition.version,
  scope: { kind: 'test', id: 't1' },
  context: {},
  provider: { connectionId: 'conn_1', modelId: 'm' }
}

/**
 * 内存存储同时实现租约三方法；now 与假定时器共用 Date，扫描式测试不依赖真实时间。
 * denyAcquire/denyRenew 模拟“另一个 worker 持有租约”与“续约被拒绝”两条失败路径。
 */
function memoryStore(now: () => number) {
  const runs = new Map<string, AgentRunRecord>()
  const events = new Map<string, PersistedAgentEvent[]>()
  const eventLog: PersistedAgentEvent[] = []
  const sessions = new Map<string, AgentSessionRecord>()
  const byKey = new Map<string, string>()
  const approvals: PendingApproval[] = []
  const proofs: ApprovalProofRecord[] = []
  const invocations: ToolCallRecord[] = []
  const childResults: AgentChildResultRecord[] = []
  const skillBindings: AgentSkillBindingRecord[] = []
  const leases = new Map<string, { owner: string; expiresAt: number }>()
  const leaseControl = { denyAcquire: false, denyRenew: false }
  const renewals: Array<{ owner: string; expiresAt: number }> = []
  const store: AgentRunStore = {
    async ensureSession(record: NewAgentSessionRecord) {
      const existing = [...sessions.values()].find(
        (session) =>
          session.surface === record.surface &&
          session.scope?.kind === record.scope.kind &&
          session.scope.id === record.scope.id
      )
      if (existing) return { session: existing, created: false }
      const session = {
        id: record.id,
        surface: record.surface,
        scope: record.scope,
        title: record.title,
        titleSource: record.titleSource,
        state: record.state,
        rowVersion: 1,
        createdAt: record.createdAt,
        updatedAt: record.createdAt,
        archivedAt: null
      }
      sessions.set(session.id, session)
      return { session, created: true }
    },
    async updateSession(id, expectedRowVersion, state) {
      const current = sessions.get(id)
      if (!current) throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: id })
      if (current.rowVersion !== expectedRowVersion) {
        throw new AgentRuntimeError('ROW_VERSION_CONFLICT', {
          expected: expectedRowVersion,
          actual: current.rowVersion
        })
      }
      const session = { ...current, state, rowVersion: current.rowVersion + 1, updatedAt: now() }
      sessions.set(id, session)
      return session
    },
    async getSessionMemory() {
      return null
    },
    async commitSessionMemory(memory: AgentSessionMemory) {
      return memory
    },
    async recordSessionImages(_images: readonly AgentSessionImage[]) {},
    async listSessionImages() {
      return []
    },
    async getSessionMemoryFailureCount() {
      return 0
    },
    async recordSessionMemoryFailure() {},
    async acquireLease(id, ownerId, expiresAt) {
      if (leaseControl.denyAcquire) return false
      const current = leases.get(id)
      if (current && current.owner !== ownerId && current.expiresAt > now()) return false
      leases.set(id, { owner: ownerId, expiresAt })
      return true
    },
    async renewLease(id, ownerId, expiresAt) {
      if (leaseControl.denyRenew) return false
      const current = leases.get(id)
      if (!current || current.owner !== ownerId || current.expiresAt <= now()) return false
      leases.set(id, { owner: ownerId, expiresAt })
      renewals.push({ owner: ownerId, expiresAt })
      return true
    },
    async releaseLease(id, ownerId) {
      if (leases.get(id)?.owner === ownerId) leases.delete(id)
    },
    async createRun(record: NewAgentRunRecord) {
      if (!sessions.has(record.sessionId)) {
        sessions.set(record.sessionId, {
          id: record.sessionId,
          surface: null,
          scope: null,
          title: '新会话',
          titleSource: 'auto',
          state: emptyAgentSessionState(),
          rowVersion: 1,
          createdAt: record.createdAt,
          updatedAt: record.createdAt,
          archivedAt: null
        })
      }
      runs.set(record.id, {
        ...record,
        causedByRunId: record.causedByRunId ?? null,
        status: 'queued',
        output: null,
        errorCode: null,
        finishedAt: null
      })
      byKey.set(record.idempotencyKey, record.id)
      return runs.get(record.id)!
    },
    async getRun(id) {
      return runs.get(id) ?? null
    },
    async findByIdempotencyKey(key) {
      const id = byKey.get(key)
      return id ? (runs.get(id) ?? null) : null
    },
    async getSession(sessionId) {
      return sessions.get(sessionId) ?? null
    },
    async listSessionRuns(sessionId) {
      return [...runs.values()]
        .filter((run) => run.sessionId === sessionId)
        .sort(
          (left, right) =>
            left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
        )
    },
    async listSessionEvents(sessionId) {
      return eventLog.filter((event) => {
        const run = runs.get(event.runId)
        return run?.sessionId === sessionId && run.depth === 0
      })
    },
    async updateRun(id, patch) {
      const current = runs.get(id)
      if (!current) throw new Error('missing run')
      runs.set(id, { ...current, ...patch })
    },
    async appendEvent(event) {
      const list = events.get(event.runId) ?? []
      list.push(event)
      events.set(event.runId, list)
      eventLog.push(event)
    },
    async readEvents(runId, afterSeq) {
      return (events.get(runId) ?? []).filter((event) => event.seq > afterSeq)
    },
    async appendMessage() {},
    async listMessages() {
      return []
    },
    async recordToolCall(record) {
      invocations.push(record)
    },
    async updateToolCallStatus(id, status, patch) {
      const target = invocations.find((record) => record.id === id)
      if (!target) return
      target.status = status
      if (patch?.outputHash !== undefined) target.outputHash = patch.outputHash
      if (patch?.errorCode !== undefined) target.errorCode = patch.errorCode
      if (patch?.finishedAt !== undefined) target.finishedAt = patch.finishedAt
    },
    async recordDeniedToolCall(record) {
      invocations.push(record)
    },
    async listToolCalls(runId) {
      return invocations.filter((record) => record.runId === runId)
    },
    async createApproval(record) {
      approvals.push(record)
    },
    async getApproval(id) {
      return approvals.find((record) => record.id === id) ?? null
    },
    async resolveApprovalWithProof(id, decision, proof) {
      const target = approvals.find((record) => record.id === id)
      if (!target || target.status !== 'pending') {
        return { kind: 'not_pending', status: target?.status ?? null }
      }
      target.status = decision
      target.resolvedAt = 1000
      if (decision === 'approved' && proof) proofs.push(proof)
      return { kind: 'resolved' }
    },
    async resolveApproval(id, decision) {
      const target = approvals.find((record) => record.id === id)
      if (!target) return
      target.status = decision
    },
    async expireApproval(id) {
      const target = approvals.find((record) => record.id === id)
      if (!target) return
      target.status = 'expired'
    },
    async findPendingApproval(runId) {
      return approvals.find((record) => record.runId === runId && record.status === 'pending') ?? null
    },
    async createApprovalProof(record) {
      proofs.push(record)
    },
    async findApprovalProof(id) {
      return proofs.find((record) => record.id === id) ?? null
    },
    async findApprovalProofByApproval(approvalId) {
      return proofs.find((record) => record.approvalId === approvalId) ?? null
    },
    async consumeApprovalProof(id, bindings) {
      const proof = proofs.find((record) => record.id === id)
      if (!proof) throw new AgentRuntimeError('AGENT_APPROVAL_PROOF_INVALID', { proofId: id })
      if (proof.status === 'consumed') {
        throw new AgentRuntimeError('AGENT_APPROVAL_PROOF_REUSED', { proofId: id })
      }
      if (proof.status === 'expired') {
        throw new AgentRuntimeError('AGENT_APPROVAL_EXPIRED', { proofId: id })
      }
      if (
        proof.toolCallId !== bindings.toolCallId ||
        proof.stateHash !== bindings.stateHash ||
        proof.contentHash !== bindings.contentHash
      ) {
        throw new AgentRuntimeError('AGENT_APPROVAL_SCOPE_MISMATCH', { proofId: id })
      }
      proof.status = 'consumed'
    },
    async listChildRuns(parentRunId) {
      return [...runs.values()].filter((run) => run.parentRunId === parentRunId)
    },
    async appendChildResult(record) {
      childResults.push(record)
    },
    async listChildResults(workflowRunId) {
      return childResults.filter((record) => record.workflowRunId === workflowRunId)
    },
    async recordSkillBinding(record) {
      skillBindings.push(record)
    },
    async listSkillBindings(runId) {
      return skillBindings.filter((record) => record.runId === runId)
    }
  }
  return { store, runs, events, leases, leaseControl, renewals }
}

function ids(): IdGenerator {
  let counter = 0
  return { next: (kind) => `${kind}_${String(++counter).padStart(4, '0')}` }
}

function blockingGateway(calls: ProviderChatInput[] = []): AgentProviderGateway {
  return {
    async chat(input) {
      calls.push(input)
      await new Promise<never>((_resolve, reject) => {
        if (input.signal.aborted) {
          reject(new Error('aborted'))
          return
        }
        input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      throw new Error('unreachable')
    }
  }
}

/** 模型调用持续 ms 后才返回：假定时器推进期间心跳必须持续续约。 */
function delayedGateway(ms: number, calls: ProviderChatInput[] = []): AgentProviderGateway {
  return {
    async chat(input) {
      calls.push(input)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      })
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

function askGateway(): AgentProviderGateway {
  let turn = 0
  return {
    async chat() {
      turn += 1
      if (turn === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_ask',
              name: 'agent.ask_user',
              argumentsJson: JSON.stringify({
                questions: [{ id: 'q1', prompt: '继续吗', type: 'text' }],
                timeoutMs: 600_000
              })
            }
          ],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

function approvalGateway(): AgentProviderGateway {
  return {
    async chat() {
      return {
        text: '',
        toolCalls: [{ id: 'call_write', name: 'test.lease.write', argumentsJson: '{}' }],
        usage: null,
        providerRequestId: null
      }
    }
  }
}

/** 永不返回的审批门：让 run 稳定停在 waiting_approval，模拟等待人工决定。 */
function pendingApprovalGate(): ApprovalGate {
  return {
    request() {
      return new Promise<never>(() => undefined)
    }
  }
}

/** Coordinator 首轮派发一个永不返回的子 run，让父 run 停在 waiting_child。 */
function waitingChildGateway(): AgentProviderGateway {
  let parentTurn = 0
  return {
    async chat(input) {
      if (input.definitionId !== coordinatorDefinition.id) {
        await new Promise<never>((_resolve, reject) => {
          if (input.signal.aborted) {
            reject(new Error('aborted'))
            return
          }
          input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        throw new Error('unreachable')
      }
      parentTurn += 1
      if (parentTurn === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_dispatch',
              name: 'orchestration.dispatch',
              argumentsJson: JSON.stringify({
                nodeType: 'agent',
                definitionId: childDefinition.id,
                definitionVersion: childDefinition.version,
                label: 'child',
                task: '等待',
                context: {},
                writesCandidate: false
              })
            }
          ],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

function setup(
  options: {
    definitions?: AgentDefinition[]
    gateway?: (calls: ProviderChatInput[]) => AgentProviderGateway
    toolGateway?: AgentToolGateway
    approvalGate?: ApprovalGate
  } = {}
) {
  const memory = memoryStore(() => Date.now())
  const sink: EventSink = {
    async appendDurable(event) {
      await memory.store.appendEvent(event)
    },
    appendLive() {},
    publishStatus() {}
  }
  const calls: ProviderChatInput[] = []
  const harness = createAgentHarness({
    definitions: options.definitions ?? [definition],
    providerGateways: (options.gateway ?? blockingGateway)(calls),
    runStore: memory.store,
    eventSink: sink,
    clock: { now: () => Date.now() },
    ids: ids(),
    ownerId: 'worker-a',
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
    toolGateway: options.toolGateway ?? { list: () => [] },
    ...(options.approvalGate ? { approvalGate: options.approvalGate } : {})
  })
  return { harness, calls, ...memory }
}

/** 推进假定时器并清空其间产生的微任务，让循环的异步步骤可见。 */
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

async function waitForStatus(harness: AgentHarness, runId: string, status: AgentRunStatus): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if ((await harness.getRun(runId))?.status === status) return
    await settle(1)
  }
  throw new Error(`run ${runId} did not reach ${status}`)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('worker lease heartbeat', () => {
  it('renews while the loop runs and releases the lease on completion', async () => {
    const { harness, calls, leases, renewals } = setup({
      gateway: (calls) => delayedGateway(45_000, calls)
    })
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'lease-complete' })
    await waitForStatus(harness, run.id, 'running')
    expect(leases.get(run.id)).toEqual({ owner: 'worker-a', expiresAt: LEASE_TTL_MS })

    // 45s 时模型返回；此前 20s 与 40s 两次心跳都要把租约续到新的 TTL。
    await settle(LEASE_TTL_MS)
    await waitForStatus(harness, run.id, 'completed')

    expect(calls).toHaveLength(1)
    expect(renewals.length).toBeGreaterThanOrEqual(2)
    expect(renewals.every((renewal) => renewal.owner === 'worker-a')).toBe(true)
    expect(leases.size).toBe(0)
    // 终态后心跳定时器被清理：再推进几个 TTL 也不会有新的续约。
    const renewalsAtTerminal = renewals.length
    expect(vi.getTimerCount()).toBe(0)
    await settle(LEASE_TTL_MS * 3)
    expect(renewals.length).toBe(renewalsAtTerminal)
    expect(leases.size).toBe(0)
  })

  it('aborts the run as unknown_outcome when renewal is rejected', async () => {
    const { harness, calls, events, leases, leaseControl } = setup()
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'lease-lost' })
    await waitForStatus(harness, run.id, 'running')
    expect(leases.has(run.id)).toBe(true)

    leaseControl.denyRenew = true
    // 第一次心跳（20s）续约失败即中止；推进到 TTL 之后确认终态不会被循环覆盖。
    await settle(LEASE_HEARTBEAT_MS)
    await settle(LEASE_TTL_MS)

    const settled = await harness.getRun(run.id)
    expect(settled?.status).toBe('unknown_outcome')
    expect(settled?.errorCode).toBe('AGENT_LEASE_LOST')
    expect(settled?.finishedAt).toBe(LEASE_HEARTBEAT_MS)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(leases.size).toBe(0)
    // 丢失写权只允许留下唯一一条终态 error；之后循环的兜底与结果路径都不得再追加事件。
    const durable = events.get(run.id) ?? []
    const errors = durable.filter((event) => event.kind === 'error')
    expect(errors.map((event) => (event.payload as { code?: string }).code)).toEqual(['AGENT_LEASE_LOST'])
    expect(durable.slice(durable.indexOf(errors[0]!) + 1)).toEqual([])
    expect(verifyEventChain(durable)).toEqual({ ok: true })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fences durable and invocation writes after losing the lease mid-tool', async () => {
    let executed = 0
    const { harness, store, events, leaseControl } = setup({
      definitions: [slowWriteDefinition],
      gateway: () => slowWriteGateway(),
      toolGateway: { list: () => [slowWriteTool(() => (executed += 1))] }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: slowWriteDefinition.id,
      idempotencyKey: 'lease-in-flight-tool'
    })
    await waitForStatus(harness, run.id, 'running')
    for (let attempt = 0; attempt < 200 && executed === 0; attempt += 1) await settle(1)
    expect(executed).toBe(1)

    leaseControl.denyRenew = true
    await settle(LEASE_HEARTBEAT_MS)
    // 中止后的循环还要把拒绝结果与写入尝试走完；护栏必须让这些路径全部短路。
    for (let attempt = 0; attempt < 50; attempt += 1) await settle(1)

    const settled = await harness.getRun(run.id)
    expect(settled?.status).toBe('unknown_outcome')
    expect(settled?.errorCode).toBe('AGENT_LEASE_LOST')

    const durable = events.get(run.id) ?? []
    const lossIndex = durable.findIndex(
      (event) => event.kind === 'error' && (event.payload as { code?: string }).code === 'AGENT_LEASE_LOST'
    )
    expect(lossIndex).toBeGreaterThanOrEqual(0)
    // 丢掉租约之后没有任何 durable 事件：completed/result 与兜底 error 都被护栏挡住。
    expect(durable.slice(lossIndex + 1)).toEqual([])
    expect(verifyEventChain(durable)).toEqual({ ok: true })
    // 调用行停在 started：fenced recorder 在更新前抛错，没有 succeeded/failed 写入。
    const invocations = await store.listToolCalls(run.id)
    expect(invocations).toHaveLength(1)
    expect(invocations[0]).toMatchObject({ status: 'started', finishedAt: null })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('settles waiting_user as failed because unknown_outcome is unreachable', async () => {
    const { harness, events, leaseControl } = setup({
      definitions: [askDefinition],
      gateway: () => askGateway()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: askDefinition.id,
      idempotencyKey: 'lease-waiting-user'
    })
    await waitForStatus(harness, run.id, 'waiting_user')

    leaseControl.denyRenew = true
    await settle(LEASE_HEARTBEAT_MS)

    const settled = await harness.getRun(run.id)
    expect(settled?.status).toBe('failed')
    expect(settled?.errorCode).toBe('AGENT_LEASE_LOST')
    const errors = (events.get(run.id) ?? []).filter((event) => event.kind === 'error')
    expect(errors.map((event) => (event.payload as { code?: string }).code)).toEqual(['AGENT_LEASE_LOST'])
  })

  it('settles lease loss in waiting_approval as unknown_outcome', async () => {
    const { harness, events, leaseControl } = setup({
      definitions: [approvalDefinition],
      gateway: () => approvalGateway(),
      toolGateway: { list: () => [writeTool] },
      approvalGate: pendingApprovalGate()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: approvalDefinition.id,
      idempotencyKey: 'lease-waiting-approval'
    })
    await waitForStatus(harness, run.id, 'waiting_approval')

    leaseControl.denyRenew = true
    await settle(LEASE_HEARTBEAT_MS)

    const settled = await harness.getRun(run.id)
    expect(settled?.status).toBe('unknown_outcome')
    expect(settled?.errorCode).toBe('AGENT_LEASE_LOST')
    const durable = events.get(run.id) ?? []
    const errors = durable.filter((event) => event.kind === 'error')
    expect(errors.map((event) => (event.payload as { code?: string }).code)).toEqual(['AGENT_LEASE_LOST'])
    expect(durable.slice(durable.indexOf(errors[0]!) + 1)).toEqual([])
  })

  it('settles a waiting_child parent as unknown_outcome when its lease is lost', async () => {
    const { harness, store, leases, leaseControl } = setup({
      definitions: [coordinatorDefinition, childDefinition],
      gateway: () => waitingChildGateway()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: coordinatorDefinition.id,
      idempotencyKey: 'lease-waiting-child'
    })
    await waitForStatus(harness, run.id, 'waiting_child')
    expect(await store.listChildRuns(run.id)).toHaveLength(1)
    // 父 run 与子 run 各自持有租约与心跳。
    expect(leases.size).toBe(2)

    leaseControl.denyRenew = true
    await settle(LEASE_HEARTBEAT_MS)
    for (let attempt = 0; attempt < 200 && leases.size > 0; attempt += 1) await settle(1)

    const settled = await harness.getRun(run.id)
    // waiting_child 可以直接进入 unknown_outcome，因此租约丢失沿用该落点。
    expect(settled?.status).toBe('unknown_outcome')
    expect(settled?.errorCode).toBe('AGENT_LEASE_LOST')
    // 父/子循环停止后租约登记与心跳定时器都必须清空。
    expect(leases.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts the loop even when settling the lease loss fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { harness, calls, store, events, leaseControl } = setup()
    const run = await harness.createRun({
      ...modelInput,
      idempotencyKey: 'lease-settlement-error'
    })
    await waitForStatus(harness, run.id, 'running')

    const realGetRun = store.getRun.bind(store)
    let failReads = false
    store.getRun = async (id) => {
      if (failReads) throw new Error('db down')
      return realGetRun(id)
    }
    failReads = true
    leaseControl.denyRenew = true
    await settle(LEASE_HEARTBEAT_MS)
    await settle(0)

    // 结算抛错不影响中止；错误被上报而不是被心跳的 catch 静默吞掉。
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(errorSpy).toHaveBeenCalledWith('agent lease loss settlement failed', expect.any(Error))

    failReads = false
    // 结算失败时 run 保持非终态，交给过期后的扫描收敛；本进程不得写取消结果。
    expect((await harness.getRun(run.id))?.status).toBe('running')
    const errorCodes = (events.get(run.id) ?? [])
      .filter((event) => event.kind === 'error')
      .map((event) => (event.payload as { code?: string }).code)
    expect(errorCodes).not.toContain('SYS_INTERNAL')
  })

  it('releases the lease when the run is cancelled', async () => {
    const { harness, leases } = setup()
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'lease-cancel' })
    await waitForStatus(harness, run.id, 'running')
    await harness.interrupt(run.id)
    await settle(LEASE_TTL_MS)

    const settled = await harness.getRun(run.id)
    expect(settled?.status).toBe('cancelled')
    expect(leases.size).toBe(0)
  })

  it('releases held leases on close', async () => {
    const { harness, leases } = setup()
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'lease-close' })
    await waitForStatus(harness, run.id, 'running')
    expect(leases.has(run.id)).toBe(true)

    await harness.close()
    expect(leases.size).toBe(0)
  })
})

describe('worker lease acquisition', () => {
  it('does not run while another owner holds a live lease, then resumes after release', async () => {
    const { harness, calls, leases, events, leaseControl } = setup({
      gateway: (calls) => delayedGateway(0, calls)
    })
    leaseControl.denyAcquire = true
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'lease-held' })
    await settle(LEASE_HEARTBEAT_MS)

    // 另一个 worker 持有租约：本进程既不执行也不写事件或终态。
    expect((await harness.getRun(run.id))?.status).toBe('queued')
    expect(calls).toHaveLength(0)
    expect(leases.has(run.id)).toBe(false)
    expect(events.get(run.id) ?? []).toEqual([])

    leaseControl.denyAcquire = false
    await harness.resume(run.id)
    await settle(LEASE_TTL_MS)
    expect((await harness.getRun(run.id))?.status).toBe('completed')
    expect(calls).toHaveLength(1)
    expect(leases.size).toBe(0)
  })

  it('leaves the run non-terminal when the lease store fails to acquire', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { harness, calls, store, leases, events } = setup({
      gateway: (calls) => delayedGateway(0, calls)
    })
    store.acquireLease = async () => {
      throw new Error('db down')
    }
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'lease-acquire-error' })
    await settle(LEASE_HEARTBEAT_MS)

    // 获取租约的存储异常不等于失去所有权：不写终态、不发事件，只结束本次调度。
    expect((await harness.getRun(run.id))?.status).toBe('queued')
    expect(calls).toHaveLength(0)
    expect(leases.size).toBe(0)
    expect(events.get(run.id) ?? []).toEqual([])
    expect(errorSpy).toHaveBeenCalledWith('agent lease acquire failed', expect.any(Error))
  })
})
