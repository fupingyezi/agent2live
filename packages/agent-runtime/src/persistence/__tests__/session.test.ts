import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { emptyAgentSessionState, hashCanonical, type AgentRunStatus } from '@agent2live/contracts'
import { createAgentHarness, type AgentHarness } from '../../harness/harness'
import {
  AgentRuntimeError,
  serializableMessages,
  type AgentChildResultRecord,
  type AgentDefinition,
  type NonPipelineAgentDefinition,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionImage,
  type AgentSessionMemory,
  type AgentSessionRecord,
  type AgentSkillBindingRecord,
  type ApprovalProofRecord,
  type ContextProjection,
  type EventSink,
  type IdGenerator,
  type NewAgentRunRecord,
  type NewAgentSessionRecord,
  type PendingApproval,
  type PersistedAgentEvent,
  type ProviderChatInput,
  type ToolCallRecord
} from '../../contracts'
import { chainEventHash, type EnvelopeDraft } from '../../events/emitter'
import { materializeSessionHistory, rebuildHistory, verifyReplay } from '../../replay/rebuild'

/** 投影把输入快照渲染成用户消息，便于断言跨 run 历史的顺序与归属。 */
const projection: ContextProjection = {
  id: 'test.session.projection',
  version: '1.0.0',
  project: ({ snapshot }) => [
    { id: 'test.session.snapshot', kind: 'sampled', text: JSON.stringify(snapshot) }
  ]
}

const definition: NonPipelineAgentDefinition = {
  id: 'test.session',
  version: '1.0.0',
  kind: 'single',
  systemPolicy: 'sys',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }),
  proposalSchema: 'test-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection,
  limits: { maxWallTimeMs: 60_000 }
}

const modelInput = {
  definitionId: definition.id,
  definitionVersion: definition.version,
  scope: { kind: 'test', id: 't1' },
  context: {},
  provider: { connectionId: 'conn_1', modelId: 'm' }
}

/** 事件按全局到达序保留，模拟存储层 rowid；按 run 读取时仍各自按 seq 升序。 */
function memoryStore() {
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
      const session = { ...current, state, rowVersion: current.rowVersion + 1, updatedAt: 1000 }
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
      const current = leases.get(id)
      if (current && current.owner !== ownerId && current.expiresAt > 1000) return false
      leases.set(id, { owner: ownerId, expiresAt })
      return true
    },
    async renewLease(id, ownerId, expiresAt) {
      const current = leases.get(id)
      if (!current || current.owner !== ownerId || current.expiresAt <= 1000) return false
      leases.set(id, { owner: ownerId, expiresAt })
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
      target.resolvedAt = 1000
    },
    async expireApproval(id) {
      const target = approvals.find((record) => record.id === id)
      if (!target) return
      target.status = 'expired'
      target.resolvedAt = 1000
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
      proof.consumedAt = 1000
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
  return { store, runs, events, eventLog, sessions, approvals, proofs, invocations, leases }
}

/** 同一测试内 id 按序递增并定长，保证同刻创建的 run 顺序与插入顺序一致。 */
function ids(): IdGenerator {
  let counter = 0
  return { next: (kind) => `${kind}_${String(++counter).padStart(4, '0')}` }
}

function setup(options: { providerGateways?: AgentProviderGateway } = {}) {
  const memory = memoryStore()
  const sink: EventSink = {
    async appendDurable(event) {
      await memory.store.appendEvent(event)
    },
    appendLive() {},
    publishStatus() {}
  }
  const calls: ProviderChatInput[] = []
  const providerGateways: AgentProviderGateway = options.providerGateways ?? {
    async chat(input) {
      calls.push(input)
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
  const harness = createAgentHarness({
    definitions: [definition],
    providerGateways,
    runStore: memory.store,
    eventSink: sink,
    clock: { now: () => 1000 },
    ids: ids(),
    ownerId: 'test-owner',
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
    toolGateway: { list: () => [] }
  })
  return { harness, calls, ...memory }
}

function blockingGateway(): AgentProviderGateway {
  return {
    async chat(input) {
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

async function waitForStatus(harness: AgentHarness, runId: string, status: AgentRunStatus): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if ((await harness.getRun(runId))?.status === status) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`run ${runId} did not reach ${status}`)
}

/** 按真实链式规则写入单个 run 的事件；seq 在 run 内从 1 递增。 */
async function appendChained(
  store: AgentRunStore,
  runId: string,
  parentRunId: string | null,
  bodies: Array<Pick<PersistedAgentEvent, 'kind' | 'payload'>>
): Promise<void> {
  let previousHash: string | null = null
  for (const [index, body] of bodies.entries()) {
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/1',
      eventId: `${runId}_evt_${index + 1}`,
      runId,
      parentRunId,
      seq: index + 1,
      emittedAt: 1000,
      kind: body.kind,
      payload: body.payload
    }
    const eventHash = chainEventHash(previousHash, draft)
    await store.appendEvent({ ...draft, eventHash })
    previousHash = eventHash
  }
}

function userEvent(text: string, contextHash: string): Pick<PersistedAgentEvent, 'kind' | 'payload'> {
  return {
    kind: 'user.message',
    payload: {
      kind: 'user.message',
      message: { text, images: [] },
      source: 'input',
      contextHash
    }
  }
}

function assistantEvent(
  text: string,
  contextHash: string,
  requestHash: string
): Pick<PersistedAgentEvent, 'kind' | 'payload'> {
  return {
    kind: 'assistant.message',
    payload: {
      kind: 'assistant.message',
      text,
      toolCalls: [],
      requestHash,
      toolSchemaHash: hashCanonical([]),
      request: {
        connectionId: 'conn_1',
        modelId: 'm',
        maxTokens: 12_000,
        responseFormat: 'json',
        systemHash: hashCanonical(definition.systemPolicy),
        contextHash
      }
    }
  }
}

describe('session history across runs', () => {
  it('loads completed prior run history into a new run in the same session', async () => {
    const { harness, calls } = setup()
    const first = await harness.createRun({
      ...modelInput,
      context: { turn: 'first' },
      idempotencyKey: 'k-first'
    })
    await harness.awaitTerminal(first.id)
    const second = await harness.createRun({
      ...modelInput,
      context: { turn: 'second' },
      sessionId: first.sessionId,
      idempotencyKey: 'k-second'
    })
    expect(second.sessionId).toBe(first.sessionId)
    await harness.awaitTerminal(second.id)

    expect(calls).toHaveLength(2)
    const messages = calls[1]!.messages
    // 上一 run 只保留有界装配摘录；新 run 按自己的投影重新装配。
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(messages[1]).toMatchObject({ role: 'user', text: expect.stringContaining('"turn":"first"') })
    expect(messages[2]).toMatchObject({ role: 'assistant', text: '{"ok":true}' })
    expect(messages[3]).toMatchObject({ role: 'user', text: expect.stringContaining('"turn":"second"') })
  })

  it('excludes failed and unfinished prior runs from the session history', async () => {
    const calls: ProviderChatInput[] = []
    let turns = 0
    const flakyGateway: AgentProviderGateway = {
      async chat(input) {
        turns += 1
        if (turns === 2) throw new Error('provider down')
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness } = setup({ providerGateways: flakyGateway })
    const first = await harness.createRun({ ...modelInput, idempotencyKey: 'k-ok' })
    await harness.awaitTerminal(first.id)
    const failed = await harness.createRun({
      ...modelInput,
      sessionId: first.sessionId,
      idempotencyKey: 'k-failed'
    })
    expect((await harness.awaitTerminal(failed.id)).status).toBe('failed')
    const third = await harness.createRun({
      ...modelInput,
      sessionId: first.sessionId,
      idempotencyKey: 'k-third'
    })
    await harness.awaitTerminal(third.id)

    // 只有第一个 run 的 assistant 回复进入历史；失败 run 没有可采信的完整轮次。
    // 上一 run 只贡献一条有界装配摘录，加上当前 run 自己新装配的用户消息。
    const messages = calls[1]!.messages
    expect(messages.filter((message) => message.role === 'assistant')).toHaveLength(1)
    expect(messages.filter((message) => message.role === 'user')).toHaveLength(2)
  })

  it('keeps child run events out of the parent session history', async () => {
    const { harness, calls, store } = setup()
    const first = await harness.createRun({ ...modelInput, idempotencyKey: 'k-parent' })
    await harness.awaitTerminal(first.id)
    // 深度 1 的 run 即使落入同一会话，也不属于会话历史；其事件只服务自己的重放。
    await store.createRun({
      id: 'arun_child_same_session',
      sessionId: first.sessionId,
      parentRunId: first.id,
      parentSessionId: first.sessionId,
      depth: 1,
      definitionId: definition.id,
      definitionVersion: definition.version,
      scope: modelInput.scope,
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: modelInput.provider,
      idempotencyKey: 'k-child-same-session',
      createdAt: 999
    })
    await store.updateRun('arun_child_same_session', { status: 'running' })
    await store.updateRun('arun_child_same_session', { status: 'completed' })
    await appendChained(store, 'arun_child_same_session', first.id, [
      userEvent('child input', 'b'.repeat(64)),
      assistantEvent('child answer', 'b'.repeat(64), 'c'.repeat(64))
    ])
    const root = await harness.createRun({
      ...modelInput,
      sessionId: first.sessionId,
      idempotencyKey: 'k-after-child'
    })
    await harness.awaitTerminal(root.id)

    const messages = calls[1]!.messages
    expect(messages.some((message) => message.text === 'child answer')).toBe(false)
    expect(messages.filter((message) => message.role === 'assistant')).toHaveLength(1)
  })
})

describe('session prefix replay', () => {
  it('verifies request hashes against the prefix and rebuilds the full history', () => {
    const prefix = [
      { role: 'user' as const, text: 'first' },
      { role: 'assistant' as const, text: 'first answer' }
    ]
    const contextHash = 'a'.repeat(64)
    const toolSchemaHash = hashCanonical([])
    const request = {
      connectionId: 'conn_1',
      modelId: 'm',
      maxTokens: 12_000,
      responseFormat: 'json' as const,
      systemHash: hashCanonical('sys'),
      contextHash
    }
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages([...prefix, { role: 'user', text: 'second' }]),
      toolSchemaHash
    })
    const events = [
      { seq: 1, ...userEvent('second', contextHash) },
      { seq: 2, ...assistantEvent('second answer', contextHash, requestHash) }
    ] as never

    expect(verifyReplay(events, prefix)).toEqual({ ok: true })
    // 不带前缀复算会把跨 run 的合法请求误判为篡改。
    expect(verifyReplay(events)).toEqual({ ok: false, seq: 2 })
    const history = rebuildHistory(events, prefix)
    expect(history.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(history.map((message) => message.text)).toEqual([
      'first',
      'first answer',
      'second',
      'second answer'
    ])

    const tamperedPrefix = [prefix[0]!, { role: 'assistant' as const, text: 'rewritten' }]
    expect(verifyReplay(events, tamperedPrefix)).toEqual({ ok: false, seq: 2 })
  })

  it('resumes a run whose stored request hash covers the session prefix', async () => {
    const { harness, calls, store } = setup()
    const prior = await harness.createRun({ ...modelInput, idempotencyKey: 'k-prior' })
    await harness.awaitTerminal(prior.id)
    // 会话前缀按运行时同一规则物化：装配全文退化为有界摘录，真实对话消息保持原样。
    const prefix = materializeSessionHistory(rebuildHistory(await store.readEvents(prior.id, 0)))
    expect(prefix.map((message) => message.role)).toEqual(['user', 'assistant'])

    const contextHash = 'a'.repeat(64)
    const requestHash = hashCanonical({
      connectionId: 'conn_1',
      modelId: 'm',
      maxTokens: 12_000,
      responseFormat: 'json',
      systemHash: hashCanonical(definition.systemPolicy),
      contextHash,
      messages: serializableMessages([...prefix, { role: 'user', text: '' }]),
      toolSchemaHash: hashCanonical([])
    })
    const seeded = await store.createRun({
      id: 'arun_resume_session',
      sessionId: prior.sessionId,
      parentRunId: null,
      parentSessionId: null,
      causedByRunId: prior.id,
      depth: 0,
      definitionId: definition.id,
      definitionVersion: definition.version,
      scope: modelInput.scope,
      inputHash: 'd'.repeat(64),
      context: {},
      baseHashes: {},
      provider: modelInput.provider,
      idempotencyKey: 'k-resume-session',
      createdAt: 1000
    })
    await store.updateRun(seeded.id, { status: 'running' })
    await appendChained(store, seeded.id, null, [
      userEvent('', contextHash),
      assistantEvent('prior answer', contextHash, requestHash)
    ])

    await harness.resume(seeded.id)
    const settled = await harness.awaitTerminal(seeded.id)
    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(2)
    const messages = calls[1]!.messages
    expect(messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'user'
    ])
    expect(messages[2]).toMatchObject({ role: 'assistant', text: '{"ok":true}' })
    expect(messages[4]).toMatchObject({ role: 'assistant', text: 'prior answer' })
  })
})

describe('retry causation', () => {
  it('records causation against a terminal run', async () => {
    const { harness } = setup()
    const cause = await harness.createRun({ ...modelInput, idempotencyKey: 'k-cause' })
    await harness.awaitTerminal(cause.id)
    const retry = await harness.createRun({
      ...modelInput,
      idempotencyKey: 'k-retry',
      causedByRunId: cause.id
    })
    expect(retry.causedByRunId).toBe(cause.id)
    expect(retry.sessionId).not.toBe(cause.sessionId)
    await harness.awaitTerminal(retry.id)
  })

  it('rejects a cause that has not terminated', async () => {
    const { harness } = setup({ providerGateways: blockingGateway() })
    const cause = await harness.createRun({ ...modelInput, idempotencyKey: 'k-pending-cause' })
    await waitForStatus(harness, cause.id, 'running')
    await expect(
      harness.createRun({ ...modelInput, idempotencyKey: 'k-too-early', causedByRunId: cause.id })
    ).rejects.toMatchObject({
      code: 'AGENT_CAUSE_NOT_TERMINAL',
      details: { causedByRunId: cause.id, status: 'running' }
    })
    await harness.interrupt(cause.id)
    await harness.awaitTerminal(cause.id)
  })

  it('rejects an unknown cause run', async () => {
    const { harness } = setup()
    await expect(
      harness.createRun({ ...modelInput, idempotencyKey: 'k-missing-cause', causedByRunId: 'arun_missing' })
    ).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_FOUND', details: { runId: 'arun_missing' } })
  })

  it('requires an existing session when a session id is supplied', async () => {
    const { harness } = setup()
    await expect(
      harness.createRun({ ...modelInput, idempotencyKey: 'k-missing-session', sessionId: 'ases_missing' })
    ).rejects.toMatchObject({
      code: 'AGENT_SESSION_NOT_FOUND',
      details: { sessionId: 'ases_missing' }
    })
  })

  it('rejects a reused idempotency key when the session or cause differs', async () => {
    const { harness } = setup()
    const first = await harness.createRun({ ...modelInput, idempotencyKey: 'k-idem' })
    await harness.awaitTerminal(first.id)
    const other = await harness.createRun({ ...modelInput, idempotencyKey: 'k-other' })
    await harness.awaitTerminal(other.id)

    const repeated = await harness.createRun({ ...modelInput, idempotencyKey: 'k-idem' })
    expect(repeated.id).toBe(first.id)
    await expect(
      harness.createRun({ ...modelInput, idempotencyKey: 'k-idem', sessionId: other.sessionId })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
    await expect(
      harness.createRun({ ...modelInput, idempotencyKey: 'k-idem', causedByRunId: other.id })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
  })
})

describe('terminal run protection', () => {
  it('rejects every input on a terminal run', async () => {
    const { harness, store } = setup()
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-terminal' })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')

    await expect(harness.steer(run.id, '继续')).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_ACTIVE' })
    await expect(harness.injectContext(run.id, '补充')).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE'
    })
    await expect(
      harness.answerUser(run.id, { answers: [{ questionId: 'q1', value: null }] })
    ).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_ACTIVE' })
    await expect(harness.resume(run.id)).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_ACTIVE' })

    await store.createApproval({
      id: 'aapr_terminal',
      runId: run.id,
      toolCallRecordId: 'atin_terminal',
      toolId: 'test.tool',
      toolCallId: 'call_terminal',
      status: 'pending',
      requiresProof: false,
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      createdAt: 1000,
      resolvedAt: null
    })
    await expect(harness.decideApproval('aapr_terminal', 'approved')).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE'
    })
    expect((await store.getApproval('aapr_terminal'))?.status).toBe('pending')
  })
})
