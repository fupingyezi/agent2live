import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { emptyAgentSessionState, hashCanonical, sha256Hex, type AgentRunStatus } from '@agent2live/contracts'
import { createAgentHarness, type AgentHarness } from './harness'
import {
  AgentRuntimeError,
  type AgentDefinition,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionImage,
  type AgentSessionMemory,
  type AgentSessionRecord,
  type AgentSkillBindingRecord,
  type ApprovalProofRecord,
  type ArtifactStore,
  type ContextProjection,
  type EventSink,
  type NewAgentRunRecord,
  type NewAgentSessionRecord,
  type PendingApproval,
  type PersistedAgentEvent,
  type ProviderChatInput,
  type SnapshotProvider,
  type ToolCallRecord
} from '../contracts'
import { verifyEventChain, verifyReplay } from '../replay/rebuild'
import { defineTool } from '../tools/definition'

const snapshot = { document: { id: 'doc_1', title: 'fixture' }, materials: ['a', 'b'] }

/** 与真实快照同形但标记不同，内联上下文一旦漏进投影就能被断言发现。 */
const decoyContext = { document: { id: 'decoy-marker' } }

const baseHashes = { document: 'c'.repeat(64) }

/** 投影只读取快照的标记字段，模型消息里因此能区分解析后的快照与内联输入。 */
function renderSnapshot(value: unknown): string {
  const record = (typeof value === 'object' && value !== null ? value : {}) as {
    document?: { id?: unknown }
    materials?: unknown
  }
  const documentId = typeof record.document?.id === 'string' ? record.document.id : 'no-document'
  const materials = Array.isArray(record.materials) ? record.materials.join(',') : 'no-materials'
  return `${documentId}:${materials}`
}

const projection: ContextProjection = {
  id: 'fixture.projection',
  version: '1.0.0',
  project: ({ snapshot: value }) => [{ id: 'fixture.snapshot', kind: 'sampled', text: renderSnapshot(value) }]
}

const definition: AgentDefinition = {
  id: 'fixture.closure',
  version: '1.0.0',
  executionMode: 'model',
  systemPolicy: 'fixture system',
  allowedTools: ['fixture.echo'],
  outputSchema: z.object({ echo: z.string() }),
  proposalSchema: 'fixture-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection,
  limits: { maxSteps: 4, maxWallTimeMs: 60_000, maxToolCalls: 2 }
}

const runRequest = {
  definitionId: 'fixture.closure',
  definitionVersion: '1.0.0',
  scope: { kind: 'fixture', id: 'f1' },
  context: decoyContext,
  provider: { connectionId: 'conn_1', modelId: 'model_1' },
  idempotencyKey: 'closure-1'
}

function memoryStore() {
  const runs = new Map<string, AgentRunRecord>()
  const events = new Map<string, PersistedAgentEvent[]>()
  const eventLog: PersistedAgentEvent[] = []
  const sessions = new Map<string, AgentSessionRecord>()
  const byKey = new Map<string, string>()
  const approvals: PendingApproval[] = []
  const proofs: ApprovalProofRecord[] = []
  const invocations: ToolCallRecord[] = []
  const statusAdvances: ToolCallRecord['status'][] = []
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
      statusAdvances.push(record.status)
    },
    async updateToolCallStatus(id, status, patch) {
      statusAdvances.push(status)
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
    async appendChildResult() {},
    async listChildResults() {
      return []
    },
    async recordSkillBinding(record) {
      skillBindings.push(record)
    },
    async listSkillBindings(runId) {
      return skillBindings.filter((record) => record.runId === runId)
    }
  }
  return {
    store,
    runs,
    events,
    eventLog,
    sessions,
    approvals,
    proofs,
    invocations,
    statusAdvances,
    skillBindings,
    leases
  }
}

function memoryArtifacts() {
  const stored = new Map<string, { mediaType: string; bytes: Uint8Array }>()
  const writes: Array<Parameters<ArtifactStore['put']>[0]> = []
  const store: ArtifactStore = {
    async put(record) {
      const artifactId = sha256Hex(record.bytes)
      writes.push(record)
      if (!stored.has(artifactId)) {
        stored.set(artifactId, { mediaType: record.mediaType, bytes: record.bytes })
      }
      return { artifactId, hash: artifactId }
    },
    async get(artifactId) {
      const entry = stored.get(artifactId)
      if (!entry) return null
      if (sha256Hex(entry.bytes) !== artifactId) return null
      return { mediaType: entry.mediaType, bytes: entry.bytes }
    }
  }
  return { store, stored, writes }
}

function proposalGateway(captured: ProviderChatInput[]): AgentProviderGateway {
  let turn = 0
  return {
    async chat(input) {
      captured.push(input)
      turn += 1
      if (turn === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'call_echo', name: 'fixture.echo', argumentsJson: '{"value":"hi"}' }],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"echo":"hi"}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

function setup(
  options: { withArtifacts?: boolean; artifactStore?: ArtifactStore; snapshotValue?: unknown } = {}
) {
  const memory = memoryStore()
  const artifacts = memoryArtifacts()
  const captured: ProviderChatInput[] = []
  const executions = { count: 0 }
  const snapshotCalls: Array<{ scope: { kind: string; id: string }; context: Record<string, unknown> }> = []
  const snapshots: SnapshotProvider = {
    async resolve(scope, context) {
      snapshotCalls.push({ scope, context })
      return { snapshot: options.snapshotValue ?? snapshot, baseHashes }
    }
  }
  const echoTool = defineTool(
    {
      id: 'fixture.echo',
      version: '1.0.0',
      description: '回显输入',
      inputSchema: z.object({ value: z.string() }),
      outputSchema: z.object({ value: z.string() }),
      sideEffect: 'proposal',
      approval: 'always',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe'
    },
    async (value) => {
      executions.count += 1
      return value
    }
  )
  const sink: EventSink = {
    async appendDurable(event) {
      await memory.store.appendEvent(event)
    },
    appendLive() {},
    publishStatus() {}
  }
  let idCounter = 0
  const harness = createAgentHarness({
    definitions: [definition],
    providerGateways: proposalGateway(captured),
    runStore: memory.store,
    eventSink: sink,
    clock: { now: () => 1000 },
    ids: { next: (kind) => `${kind}_${++idCounter}` },
    ownerId: 'test-owner',
    media: {
      async resolve(assetId) {
        return {
          assetId,
          mimeType: 'image/png',
          data: Buffer.from('x'),
          hash: hashCanonical(assetId)
        }
      }
    },
    toolGateway: { list: () => [echoTool] },
    snapshots,
    ...(options.withArtifacts === false ? {} : { artifacts: options.artifactStore ?? artifacts.store })
  })
  return { harness, memory, artifacts, executions, snapshotCalls, captured }
}

/** 所有模型请求里可见的文本；投影哨兵与内联输入的标记都只能在其中辨认。 */
function modelTexts(captured: ProviderChatInput[]): string[] {
  return captured.map((request) => request.messages.map((message) => message.text).join('\n'))
}

/** 直接落一条已持久化的 run，用于验证恢复路径只依赖存储中的输入与快照引用。 */
function seedRun(
  runs: Map<string, AgentRunRecord>,
  overrides: Partial<AgentRunRecord> & { id: string }
): void {
  runs.set(overrides.id, {
    sessionId: `asess_${overrides.id}`,
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: definition.id,
    definitionVersion: definition.version,
    scope: runRequest.scope,
    status: 'queued',
    inputHash: hashCanonical({}),
    context: decoyContext,
    baseHashes,
    snapshotRef: null,
    provider: runRequest.provider,
    output: null,
    errorCode: null,
    createdAt: 0,
    finishedAt: null,
    ...overrides
  })
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition was not met')
}

async function waitForStatus(harness: AgentHarness, runId: string, status: AgentRunStatus): Promise<void> {
  await waitFor(async () => (await harness.getRun(runId))?.status === status)
}

/** 状态切换到 waiting_approval 与门登记等待者之间有一个异步窗口，未就绪时重试同一条审批。 */
async function decideWhenReady(harness: AgentHarness, store: AgentRunStore, runId: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const pending = await store.findPendingApproval(runId)
    if (pending) {
      try {
        await harness.decideApproval(pending.id, 'approved')
        return
      } catch (error) {
        const known = error instanceof AgentRuntimeError && error.code === 'AGENT_APPROVAL_NOT_FOUND'
        if (!known) throw error
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('approval was never decidable')
}

describe('agent harness closure', () => {
  it('runs approval, tool audit, snapshot restore and replay verification end to end', async () => {
    const { harness, memory, artifacts, executions, snapshotCalls, captured } = setup()

    const run = await harness.createRun(runRequest)
    const expectedArtifactId = sha256Hex(Buffer.from(JSON.stringify(snapshot), 'utf8'))
    expect(run.context).toEqual(runRequest.context)
    expect(run.baseHashes).toEqual(baseHashes)
    expect(run.snapshotRef).toEqual({ artifactId: expectedArtifactId, hash: expectedArtifactId })
    expect(snapshotCalls).toEqual([{ scope: runRequest.scope, context: runRequest.context }])
    expect(artifacts.writes).toHaveLength(1)
    expect(artifacts.writes[0]).toMatchObject({
      runId: run.id,
      kind: 'snapshot',
      mediaType: 'application/json'
    })
    const artifact = artifacts.stored.get(expectedArtifactId)
    expect(artifact).toBeDefined()
    expect(JSON.parse(Buffer.from(artifact!.bytes).toString('utf8'))).toEqual(snapshot)

    await waitForStatus(harness, run.id, 'waiting_approval')
    expect(executions.count).toBe(0)
    expect(await memory.store.findPendingApproval(run.id)).not.toBeNull()

    await decideWhenReady(harness, memory.store, run.id)
    const settled = await harness.awaitTerminal(run.id)

    expect(settled.status).toBe('completed')
    expect(settled.output).toMatchObject({ kind: 'proposal', payload: { echo: 'hi' } })
    expect(executions.count).toBe(1)
    const createRunTexts = modelTexts(captured)
    expect(createRunTexts.length).toBeGreaterThanOrEqual(2)
    for (const text of createRunTexts) {
      expect(text).toContain('doc_1:a,b')
      expect(text).not.toContain('decoy-marker')
    }
    expect(memory.statusAdvances).toEqual(['prepared', 'pending_approval', 'started', 'succeeded'])
    expect(memory.invocations.filter((record) => record.callId === 'call_echo')).toMatchObject([
      { status: 'succeeded', policyRule: 'APPROVAL_ALWAYS' }
    ])

    const durable = memory.events.get(run.id) ?? []
    const kinds = durable.map((event) => event.kind)
    expect(kinds).toContain('user.message')
    expect(kinds).toContain('assistant.message')
    const checkpoints = durable.filter((event) => event.kind === 'checkpoint')
    expect(checkpoints.length).toBeGreaterThanOrEqual(2)
    for (const checkpoint of checkpoints) {
      expect(checkpoint.payload).toMatchObject({ baseHashes })
    }
    expect(verifyEventChain(durable)).toEqual({ ok: true })
    expect(verifyReplay(durable)).toEqual({ ok: true })

    const persisted = await memory.store.getRun(run.id)
    expect(persisted?.context).toEqual(runRequest.context)
    expect(persisted?.baseHashes).toEqual(baseHashes)
    expect(persisted?.snapshotRef).toEqual(run.snapshotRef)

    await harness.close()
  })

  it('settles an interrupted approval as cancelled and stops appending events', async () => {
    const { harness, memory, executions } = setup()

    const run = await harness.createRun({ ...runRequest, idempotencyKey: 'closure-2' })
    await waitForStatus(harness, run.id, 'waiting_approval')
    await harness.interrupt(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('cancelled')
    expect(executions.count).toBe(0)
    expect(await memory.store.findPendingApproval(run.id)).toBeNull()

    const countBeforeClose = (memory.events.get(run.id) ?? []).length
    await harness.close()
    expect((memory.events.get(run.id) ?? []).length).toBe(countBeforeClose)
  })

  it('refuses to create a run when snapshot resolution has nowhere to store the result', async () => {
    const { harness, memory, snapshotCalls } = setup({ withArtifacts: false })

    await expect(harness.createRun(runRequest)).rejects.toMatchObject({
      code: 'SNAPSHOT_STORE_REQUIRED'
    })
    expect(memory.runs.size).toBe(0)
    expect(snapshotCalls).toEqual([])

    await harness.close()
  })

  it('delivers the restored artifact snapshot to the model after resume', async () => {
    const { harness, memory, artifacts, captured } = setup()
    const stored = await artifacts.store.put({
      runId: 'arun_resume_snapshot',
      kind: 'snapshot',
      mediaType: 'application/json',
      bytes: Buffer.from(JSON.stringify(snapshot), 'utf8')
    })
    seedRun(memory.runs, {
      id: 'arun_resume_snapshot',
      snapshotRef: { artifactId: stored.artifactId, hash: stored.hash }
    })

    await harness.resume('arun_resume_snapshot')
    await waitForStatus(harness, 'arun_resume_snapshot', 'waiting_approval')
    await decideWhenReady(harness, memory.store, 'arun_resume_snapshot')
    const settled = await harness.awaitTerminal('arun_resume_snapshot')

    expect(settled.status).toBe('completed')
    const resumedTexts = modelTexts(captured)
    expect(resumedTexts.length).toBeGreaterThanOrEqual(2)
    for (const text of resumedTexts) {
      expect(text).toContain('doc_1:a,b')
      expect(text).not.toContain('decoy-marker')
    }

    await harness.close()
  })

  it('fails a run when artifact bytes do not match the recorded hash', async () => {
    const mismatched: ArtifactStore = {
      async put(record) {
        const artifactId = sha256Hex(record.bytes)
        return { artifactId, hash: artifactId }
      },
      async get() {
        return {
          mediaType: 'application/json',
          bytes: Buffer.from('{"document":{"id":"tampered"}}')
        }
      }
    }
    const { harness, memory } = setup({ artifactStore: mismatched })

    const run = await harness.createRun(runRequest)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    const error = (memory.events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({
      kind: 'error',
      code: 'AGENT_REPLAY_INVALID',
      retryable: false,
      details: { reason: 'SNAPSHOT_HASH_MISMATCH' }
    })

    await harness.close()
  })

  it('maps unserializable snapshots to an internal error before creating a run row', async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const { harness, memory, artifacts } = setup({ snapshotValue: circular })

    await expect(harness.createRun(runRequest)).rejects.toMatchObject({
      code: 'SYS_INTERNAL',
      details: { reason: 'SNAPSHOT_NOT_SERIALIZABLE' }
    })
    expect(memory.runs.size).toBe(0)
    expect(artifacts.writes).toHaveLength(0)

    await harness.close()
  })

  it('fails a resumed run whose snapshot artifact is missing', async () => {
    const { harness, memory } = setup()
    const missing = 'd'.repeat(64)
    seedRun(memory.runs, {
      id: 'arun_missing_snapshot',
      snapshotRef: { artifactId: missing, hash: missing }
    })

    await harness.resume('arun_missing_snapshot')
    const settled = await harness.awaitTerminal('arun_missing_snapshot')
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    const error = (memory.events.get('arun_missing_snapshot') ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({
      kind: 'error',
      code: 'AGENT_REPLAY_INVALID',
      retryable: false,
      details: { reason: 'SNAPSHOT_MISSING' }
    })

    await harness.close()
  })
})
