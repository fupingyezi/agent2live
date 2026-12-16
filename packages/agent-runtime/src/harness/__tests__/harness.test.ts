import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  agentSessionSummaryOutputSchema,
  emptyAgentSessionState,
  hashCanonical,
  isTerminalRunStatus,
  sha256Hex,
  type AgentRunStatus
} from '@agent2live/contracts'
import { withApprovalLifecycle } from '../approval-gate'
import {
  AGENT_SESSION_COMPACT_DEFINITION_ID,
  AGENT_SESSION_COMPACT_DEFINITION_VERSION,
  createAgentHarness,
  createStoreApprovalGate,
  type AgentHarness,
  type HarnessDeps
} from '../harness'
import {
  AgentRuntimeError,
  canTransition,
  serializableMessages,
  type AgentChildResultRecord,
  type AgentDefinition,
  type CoordinatorAgentDefinition,
  type SingleAgentDefinition,
  type AgentEventBus,
  type AgentImagePart,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionImage,
  type AgentSessionMemory,
  type AgentSessionRecord,
  type AgentSkillBindingRecord,
  type AgentStreamItem,
  type ApprovalProofBindings,
  type ApprovalProofRecord,
  type ArtifactStore,
  type EventSink,
  type NewAgentRunRecord,
  type NewAgentSessionRecord,
  type PendingApproval,
  type PersistedAgentEvent,
  type ProviderChatInput,
  type ProviderChatResult,
  type ProviderToolCall,
  type ToolCallRecord
} from '../../contracts'
import { chainEventHash, type EnvelopeDraft } from '../../events/emitter'
import type { ExternalAgentAdapter, ExternalAgentRegistry } from '../../external/adapter'
import * as packageEntry from '../../index'
import type { ApprovalGate, ApprovalResult } from '../../interaction/approval'
import { verifyReplay } from '../../replay/rebuild'
import { createSkillRuntime } from '../../skills/runtime'
import type { SkillFile, SkillStore } from '../../skills/types'
import { defineTool, type ToolHandle } from '../../tools/definition'
import { createToolRegistry } from '../../tools/registry'
import { projectSessionMemory } from '../session-memory'

const definition: SingleAgentDefinition = {
  id: 'test.model',
  version: '1.0.0',
  kind: 'single',
  systemPolicy: 'sys',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }),
  proposalSchema: 'test-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxWallTimeMs: 60_000 }
}

const workflowDefinition: AgentDefinition = {
  ...definition,
  id: 'test.workflow',
  kind: 'workflow',
  toolWorkflow: [{ toolId: 'test.workflow.step', input: {} }]
}

const sessionSummaryDefinition: AgentDefinition = {
  ...definition,
  id: AGENT_SESSION_COMPACT_DEFINITION_ID,
  version: AGENT_SESSION_COMPACT_DEFINITION_VERSION,
  allowedTools: [],
  outputSchema: agentSessionSummaryOutputSchema,
  proposalSchema: 'agent-session-summary/1',
  projection: {
    id: 'test.session.summary',
    version: '1.0.0',
    project: ({ snapshot }) => [{ id: 'summary-input', kind: 'summary', text: JSON.stringify(snapshot) }]
  },
  limits: { maxWallTimeMs: 60_000, contextBudgetTokens: 96_000 }
}

function memoryStore(now: () => number = () => 1000) {
  const runs = new Map<string, AgentRunRecord>()
  const events = new Map<string, PersistedAgentEvent[]>()
  const eventLog: PersistedAgentEvent[] = []
  const sessions = new Map<string, AgentSessionRecord>()
  const sessionMemories = new Map<string, AgentSessionMemory>()
  const sessionImages = new Map<string, AgentSessionImage[]>()
  const sessionMemoryFailures = new Map<string, number>()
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
      const session: AgentSessionRecord = {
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
      const session = {
        ...current,
        state,
        rowVersion: current.rowVersion + 1,
        updatedAt: now()
      }
      sessions.set(id, session)
      return session
    },
    async getSessionMemory(sessionId) {
      return sessionMemories.get(sessionId) ?? null
    },
    async commitSessionMemory(memory, expectedSourceHash) {
      const current = sessionMemories.get(memory.sessionId)
      const actual = current?.sourceHash ?? memory.sourceHash
      if (actual !== expectedSourceHash) {
        throw new AgentRuntimeError('SESSION_MEMORY_SOURCE_CHANGED', { sessionId: memory.sessionId })
      }
      sessionMemories.set(memory.sessionId, memory)
      sessionMemoryFailures.set(memory.sessionId, 0)
      return memory
    },
    async recordSessionImages(images) {
      for (const image of images) {
        if (!sessions.has(image.sessionId)) {
          throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: image.sessionId })
        }
        const current = sessionImages.get(image.sessionId) ?? []
        if (!current.some((item) => item.assetId === image.assetId)) current.push(image)
        sessionImages.set(image.sessionId, current)
      }
    },
    async listSessionImages(sessionId) {
      return [...(sessionImages.get(sessionId) ?? [])]
    },
    async getSessionMemoryFailureCount(sessionId) {
      if (!sessions.has(sessionId)) {
        throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId })
      }
      return sessionMemoryFailures.get(sessionId) ?? 0
    },
    async recordSessionMemoryFailure(sessionId, failureCount) {
      if (!sessions.has(sessionId)) {
        throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId })
      }
      sessionMemoryFailures.set(sessionId, failureCount)
    },
    async acquireLease(id, ownerId, expiresAt) {
      const current = leases.get(id)
      if (current && current.owner !== ownerId && current.expiresAt > now()) return false
      leases.set(id, { owner: ownerId, expiresAt })
      return true
    },
    async renewLease(id, ownerId, expiresAt) {
      const current = leases.get(id)
      if (!current || current.owner !== ownerId || current.expiresAt <= now()) return false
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
  return {
    store,
    runs,
    events,
    eventLog,
    sessions,
    approvals,
    proofs,
    invocations,
    childResults,
    skillBindings,
    leases
  }
}

let idCounter = 0

function deps(overrides: Partial<HarnessDeps> = {}): HarnessDeps {
  const { store } = memoryStore()
  const sink: EventSink = {
    async appendDurable(event) {
      await store.appendEvent(event)
    },
    appendLive() {},
    publishStatus() {}
  }
  return {
    definitions: [definition, workflowDefinition],
    providerGateways: {
      async chat() {
        return {
          text: '{"ok":true}',
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, costUsd: null },
          providerRequestId: null
        }
      }
    },
    runStore: store,
    eventSink: sink,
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
    clock: { now: () => 1000 },
    ids: { next: (kind) => `${kind}_${++idCounter}` },
    toolGateway: { list: () => [] },
    ownerId: 'test-owner',
    ...overrides
  }
}

const modelInput = {
  definitionId: 'test.model',
  definitionVersion: '1.0.0',
  scope: { kind: 'test', id: 't1' },
  context: {},
  provider: { connectionId: 'conn_1', modelId: 'm' },
  idempotencyKey: 'key-1'
}

describe('createAgentHarness', () => {
  it('reuses a session only through its explicit scope', async () => {
    const { harness } = harnessWith()
    const ensured = await harness.ensureSession({
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' }
    })
    await harness.createRun({
      ...modelInput,
      sessionId: ensured.session.id,
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      idempotencyKey: 'k-session-same-scope'
    })

    await expect(
      harness.createRun({
        ...modelInput,
        sessionId: ensured.session.id,
        scope: { kind: 'live2dDocument', id: 'doc_2' },
        idempotencyKey: 'k-session-other-scope'
      })
    ).rejects.toMatchObject({ code: 'AGENT_SESSION_SCOPE_MISMATCH' })
  })

  it('returns the full session state with its runs and messages', async () => {
    const { harness } = harnessWith()
    const ensured = await harness.ensureSession({
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' }
    })
    const loaded = await harness.getSession(ensured.session.id)
    expect(loaded).toMatchObject({
      id: ensured.session.id,
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      state: emptyAgentSessionState(),
      rowVersion: 1,
      messages: [],
      runs: []
    })
  })

  it('creates and completes a model run', async () => {
    const harness = createAgentHarness(deps())
    const run = await harness.createRun(modelInput)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(settled.output?.kind).toBe('proposal')
    expect(run.parentRunId).toBeNull()
    expect(run.sessionId.length).toBeGreaterThan(0)
    expect(run.inputHash).toBe(
      hashCanonical({
        definitionId: modelInput.definitionId,
        definitionVersion: modelInput.definitionVersion,
        scope: modelInput.scope,
        context: modelInput.context
      })
    )
  })

  it('returns the existing run for a repeated idempotency key', async () => {
    const harness = createAgentHarness(deps())
    const first = await harness.createRun(modelInput)
    await harness.awaitTerminal(first.id)
    const second = await harness.createRun(modelInput)
    expect(second.id).toBe(first.id)
  })

  it('waits for tool source readiness before building an MCP workflow registry', async () => {
    let release!: () => void
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    const mcpTool = defineTool(
      {
        id: 'mcp.test.echo@1',
        version: '1.0.0',
        description: 'mcp echo',
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        sideEffect: 'external',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'exclusive'
      },
      async () => ({ ok: true })
    )
    const mcpDefinition: AgentDefinition = {
      ...workflowDefinition,
      id: 'test.mcp.workflow',
      allowedTools: [mcpTool.id],
      toolWorkflow: [{ toolId: mcpTool.id, input: {} }],
      limits: { maxWallTimeMs: 60_000 }
    }
    const harness = createAgentHarness(
      deps({
        definitions: [mcpDefinition],
        toolGateway: { list: () => [mcpTool], ready: () => ready }
      })
    )

    const run = await harness.createRun({
      definitionId: mcpDefinition.id,
      definitionVersion: mcpDefinition.version,
      scope: { kind: 'test', id: 'mcp' },
      context: {},
      provider: null,
      idempotencyKey: 'mcp-ready'
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect((await harness.getRun(run.id))?.status).not.toBe('completed')

    release()
    await expect(harness.awaitTerminal(run.id)).resolves.toMatchObject({ status: 'completed' })
  })

  it('rejects a reused idempotency key with a different request', async () => {
    const harness = createAgentHarness(deps())
    const first = await harness.createRun(modelInput)
    await harness.awaitTerminal(first.id)
    await expect(harness.createRun({ ...modelInput, context: { changed: true } })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      details: { scope: 'agentRun' }
    })
    await expect(
      harness.createRun({
        ...modelInput,
        provider: { connectionId: 'conn_2', modelId: 'm' }
      })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
    await expect(harness.createRun({ ...modelInput, definitionId: 'test.workflow' })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    })
  })

  it('returns the winning run when a concurrent create loses the unique constraint', async () => {
    const { store, runs } = memoryStore()
    const existing = runRecord({
      id: 'arun_race',
      status: 'queued',
      definitionId: modelInput.definitionId,
      definitionVersion: modelInput.definitionVersion,
      scope: modelInput.scope,
      inputHash: hashCanonical({
        definitionId: modelInput.definitionId,
        definitionVersion: modelInput.definitionVersion,
        scope: modelInput.scope,
        context: modelInput.context
      }),
      context: modelInput.context,
      provider: modelInput.provider,
      createdAt: 0
    })
    runs.set(existing.id, existing)
    let lookups = 0
    const racingStore: AgentRunStore = {
      ...store,
      async findByIdempotencyKey() {
        lookups += 1
        return lookups === 1 ? null : existing
      },
      async createRun() {
        throw new Error('UNIQUE constraint failed: agent_runs.idempotency_key')
      }
    }
    const sink: EventSink = {
      async appendDurable(event) {
        await store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    const harness = createAgentHarness(deps({ runStore: racingStore, eventSink: sink }))
    const run = await harness.createRun(modelInput)
    expect(run.id).toBe(existing.id)
    expect(lookups).toBe(2)
    expect((await harness.getRun(run.id))?.status).toBe('queued')
  })

  it('rejects unknown definitions', async () => {
    const harness = createAgentHarness(deps())
    await expect(harness.createRun({ ...modelInput, definitionId: 'nope' })).rejects.toMatchObject({
      code: 'AGENT_DEFINITION_NOT_FOUND'
    })
  })

  it('rejects model runs without a provider', async () => {
    const harness = createAgentHarness(deps())
    await expect(harness.createRun({ ...modelInput, provider: null })).rejects.toMatchObject({
      code: 'AGENT_PROVIDER_REQUIRED'
    })
  })

  it('rejects tool_workflow runs that carry a provider', async () => {
    const harness = createAgentHarness(deps())
    await expect(harness.createRun({ ...modelInput, definitionId: 'test.workflow' })).rejects.toMatchObject({
      code: 'AGENT_MODE_MISMATCH',
      details: { reason: 'TOOL_WORKFLOW_PROVIDER_NOT_ALLOWED' }
    })
  })

  it('cancels a running run on interrupt', async () => {
    let release: () => void = () => undefined
    const blockingGateway = {
      async chat(): Promise<never> {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        throw new Error('unreachable')
      }
    }
    const harness = createAgentHarness(deps({ providerGateways: blockingGateway }))
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'key-2' })
    await harness.interrupt(run.id)
    release()
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('cancelled')
  })

  it('interrupts the run when the terminal wait signal aborts', async () => {
    const blockingGateway: AgentProviderGateway = {
      async chat(input) {
        await new Promise<never>((_resolve, reject) => {
          input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        throw new Error('unreachable')
      }
    }
    const harness = createAgentHarness(deps({ providerGateways: blockingGateway }))
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'key-abort-wait' })
    await waitForStatus(harness, run.id, 'running')
    const controller = new AbortController()
    const waiting = harness.awaitTerminal(run.id, controller.signal)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'AGENT_RUN_INTERRUPTED' })
    await waitForStatus(harness, run.id, 'cancelled')
  })

  it('rejects steer on a terminal run', async () => {
    const harness = createAgentHarness(deps())
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'key-3' })
    await harness.awaitTerminal(run.id)
    await expect(harness.steer(run.id, '继续')).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_ACTIVE' })
  })

  it('rejects resume on a terminal run', async () => {
    const harness = createAgentHarness(deps())
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'key-4' })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    await expect(harness.resume(run.id)).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE',
      details: { runId: run.id, status: 'completed' }
    })
  })
})

const compactParentDefinition: AgentDefinition = {
  ...definition,
  id: 'test.session.compact-parent',
  limits: {
    maxWallTimeMs: 60_000,
    contextBudgetTokens: 100
  }
}

async function seededProjection(harness: AgentHarness, store: ReturnType<typeof memoryStore>['store']) {
  const ensured = await harness.ensureSession({
    surface: 'live2d.layers',
    scope: { kind: 'live2dDocument', id: 'doc_1' }
  })
  const seed = runRecord({ provider: { connectionId: 'conn_1', modelId: 'm' } })
  const created = await store.createRun({
    ...seed,
    definitionId: compactParentDefinition.id,
    sessionId: ensured.session.id,
    idempotencyKey: 'k-compact-parent',
    createdAt: 100
  })
  await store.updateRun(created.id, { status: 'running' })
  await store.updateRun(created.id, {
    status: 'completed',
    finishedAt: 101,
    output: {
      kind: 'proposal',
      proposalSchema: 'test-proposal/1',
      proposalHash: 'd'.repeat(64),
      payload: { ok: true }
    }
  })
  await store.appendEvent({
    schemaVersion: 'agent-chunk/1',
    eventId: 'aevt_compact_1',
    runId: created.id,
    parentRunId: null,
    seq: 1,
    emittedAt: 100,
    eventHash: 'a'.repeat(64),
    kind: 'user.message',
    payload: {
      kind: 'user.message',
      message: { text: '这是一段需要压缩的较长 Session 历史文本', images: [] },
      source: 'input',
      contextHash: 'b'.repeat(64)
    }
  })
  const run = await store.getRun(created.id)
  const projection = projectSessionMemory({
    runs: await store.listSessionRuns(ensured.session.id),
    events: await store.listSessionEvents(ensured.session.id),
    tailTokens: 0
  })
  return { ensured, run: run!, projection }
}

describe('session compaction', () => {
  it('does nothing below the compaction threshold', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, store } = harnessWith({
      definitions: [compactParentDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat(input) {
          calls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const { run, projection } = await seededProjection(harness, store)
    await harness.compactSessionIfNeeded(run, { ...projection, estimatedTokens: 1 })
    expect(calls).toHaveLength(0)
    expect(await store.getSessionMemory(run.sessionId)).toBeNull()
  })

  it('commits a model summary without creating a compaction run', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, store, runs, events } = harnessWith({
      definitions: [compactParentDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat(input) {
          calls.push(input)
          return {
            text: JSON.stringify({
              schemaVersion: 'agent-session-summary/1',
              summary: '用户完成了眼睛高光调整。',
              openQuestions: [],
              nextStep: null
            }),
            toolCalls: [],
            usage: null,
            providerRequestId: null
          }
        }
      }
    })
    const { ensured, run, projection } = await seededProjection(harness, store)
    expect(run).toMatchObject({
      status: 'completed',
      depth: 0,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    expect(projection.throughRunId).toBe(run.id)
    await store.recordSessionMemoryFailure(ensured.session.id, 2)
    const memory = await harness.compactSessionIfNeeded(run, { ...projection, estimatedTokens: 100 })

    expect(memory).toMatchObject({
      sessionId: ensured.session.id,
      throughRunId: run.id,
      summary: '用户完成了眼睛高光调整。',
      facts: projection.facts
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.tools).toEqual([])
    expect(JSON.stringify(calls[0]!.messages)).not.toContain('"data"')
    expect(await store.getSessionMemoryFailureCount(ensured.session.id)).toBe(0)
    expect(memory?.summaryRunId).toBeNull()
    expect(
      [...runs.values()].some((entry) => entry.definitionId === AGENT_SESSION_COMPACT_DEFINITION_ID)
    ).toBe(false)
    expect(events.get(run.id)?.some((event) => event.kind === 'session.compacted')).toBe(true)
  })

  it('keeps the previous checkpoint when a Run completes during summary generation', async () => {
    const { harness, store } = harnessWith({
      definitions: [compactParentDefinition, sessionSummaryDefinition]
    })
    const { ensured, run, projection } = await seededProjection(harness, store)
    const previous = await store.commitSessionMemory(
      {
        sessionId: ensured.session.id,
        throughRunId: run.id,
        sourceHash: '0'.repeat(64),
        summary: '旧检查点',
        openQuestions: [],
        nextStep: null,
        facts: [],
        summaryRunId: null,
        tokenCount: 10,
        createdAt: 10,
        updatedAt: 10
      },
      '0'.repeat(64)
    )
    const compacting = createAgentHarness(
      deps({
        definitions: [compactParentDefinition, sessionSummaryDefinition],
        runStore: store,
        eventSink: {
          async appendDurable(event) {
            await store.appendEvent(event)
          },
          appendLive() {},
          publishStatus() {}
        },
        providerGateways: {
          async chat() {
            await store.appendEvent({
              schemaVersion: 'agent-chunk/1',
              eventId: 'aevt_compact_late',
              runId: run.id,
              parentRunId: null,
              seq: 2,
              emittedAt: 102,
              eventHash: 'c'.repeat(64),
              kind: 'user.message',
              payload: {
                kind: 'user.message',
                message: { text: '摘要期间新增的历史', images: [] },
                source: 'input',
                contextHash: 'e'.repeat(64)
              }
            })
            return {
              text: JSON.stringify({
                schemaVersion: 'agent-session-summary/1',
                summary: '不应提交的新摘要',
                openQuestions: [],
                nextStep: null
              }),
              toolCalls: [],
              usage: null,
              providerRequestId: null
            }
          }
        }
      })
    )

    expect(await compacting.compactSessionIfNeeded(run, { ...projection, estimatedTokens: 100 })).toBeNull()
    expect(await store.getSessionMemory(ensured.session.id)).toEqual(previous)
  })

  it('does not commit a summary that is not smaller than the projected source', async () => {
    const { harness, store } = harnessWith({
      definitions: [compactParentDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat() {
          return {
            text: JSON.stringify({
              schemaVersion: 'agent-session-summary/1',
              summary: 'x'.repeat(12_000),
              openQuestions: [],
              nextStep: null
            }),
            toolCalls: [],
            usage: null,
            providerRequestId: null
          }
        }
      }
    })
    const { ensured, run, projection } = await seededProjection(harness, store)

    expect(await harness.compactSessionIfNeeded(run, { ...projection, estimatedTokens: 100 })).toBeNull()
    expect(await store.getSessionMemory(ensured.session.id)).toBeNull()
  })

  it('counts failed summaries and stops after three failures', async () => {
    const { harness, store } = harnessWith({
      definitions: [compactParentDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat() {
          return { text: '{}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const { run, projection } = await seededProjection(harness, store)
    const aboveThreshold = { ...projection, estimatedTokens: 100 }

    expect(await harness.compactSessionIfNeeded(run, aboveThreshold)).toBeNull()
    expect(await store.getSessionMemoryFailureCount(run.sessionId)).toBe(1)
    expect(await harness.compactSessionIfNeeded(run, aboveThreshold)).toBeNull()
    expect(await store.getSessionMemoryFailureCount(run.sessionId)).toBe(2)
    expect(await harness.compactSessionIfNeeded(run, aboveThreshold)).toBeNull()
    expect(await store.getSessionMemoryFailureCount(run.sessionId)).toBe(3)
    expect(await harness.compactSessionIfNeeded(run, aboveThreshold)).toBeNull()
    expect(await store.getSessionMemoryFailureCount(run.sessionId)).toBe(3)
  })
})

describe('bounded session history', () => {
  function priorRun(input: {
    id: string
    sessionId: string
    createdAt: number
    intent: string
    targetLayerIds?: string[]
  }): AgentRunRecord {
    return runRecord({
      id: input.id,
      sessionId: input.sessionId,
      status: 'completed',
      context: { intent: input.intent, targetLayerIds: input.targetLayerIds ?? [] },
      createdAt: input.createdAt,
      finishedAt: input.createdAt + 1
    })
  }

  function currentRun(input: {
    id: string
    sessionId: string
    createdAt: number
    intent: string
    targetLayerIds?: string[]
  }): AgentRunRecord {
    return runRecord({
      id: input.id,
      sessionId: input.sessionId,
      status: 'running',
      context: { intent: input.intent, targetLayerIds: input.targetLayerIds ?? [] },
      createdAt: input.createdAt,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
  }

  async function appendUserImages(
    store: AgentRunStore,
    run: AgentRunRecord,
    text: string,
    assetIds: string[]
  ): Promise<void> {
    await appendChainedEvents(store, run.id, [
      {
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: {
            text,
            images: assetIds.map((assetId) => ({
              assetId,
              mimeType: 'image/png',
              hash: hashCanonical(assetId)
            }))
          },
          source: 'input',
          contextHash: hashCanonical({ run: run.id, text })
        }
      }
    ])
  }

  async function ensureSession(store: AgentRunStore, sessionId: string): Promise<void> {
    await store.ensureSession({
      id: sessionId,
      surface: 'test.session',
      scope: { kind: 'testSession', id: sessionId },
      title: '新会话',
      titleSource: 'auto',
      state: emptyAgentSessionState(),
      createdAt: 1
    })
  }

  function mediaRecorder(calls: string[]): HarnessDeps['media'] {
    return {
      async resolve(assetId) {
        calls.push(assetId)
        return {
          assetId,
          mimeType: 'image/png',
          data: Buffer.from(assetId),
          hash: hashCanonical(assetId)
        }
      }
    }
  }

  it('keeps prior image bytes out without positive retrieval evidence', async () => {
    const providerCalls: ProviderChatInput[] = []
    const mediaCalls: string[] = []
    const { harness, runs, store, events } = harnessWith({
      media: mediaRecorder(mediaCalls),
      providerGateways: {
        async chat(input) {
          providerCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_default'
    const prior = priorRun({
      id: 'arun_bounded_prior',
      sessionId,
      createdAt: 10,
      intent: '调整眼睛',
      targetLayerIds: ['eye']
    })
    const current = currentRun({
      id: 'arun_bounded_current',
      sessionId,
      createdAt: 20,
      intent: '调整脸型',
      targetLayerIds: ['face']
    })
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendUserImages(store, prior, '眼睛参考图', ['ast_eye_reference'])

    await harness.resume(current.id)
    const settled = await harness.awaitTerminal(current.id)
    expect((events.get(current.id) ?? []).find((event) => event.kind === 'error')?.payload).toBeUndefined()
    expect(settled.status).toBe('completed')
    expect(mediaCalls).toEqual([])
    expect(JSON.stringify(providerCalls[0]!.messages)).toContain('imageRef=ast_eye_reference')
    expect(
      providerCalls[0]!.messages.some((message) =>
        message.images?.some((image) => image.assetId === 'ast_eye_reference')
      )
    ).toBe(false)
  })

  it('resolves only an explicitly referenced historical asset', async () => {
    const providerCalls: ProviderChatInput[] = []
    const mediaCalls: string[] = []
    const { harness, runs, store } = harnessWith({
      media: mediaRecorder(mediaCalls),
      providerGateways: {
        async chat(input) {
          providerCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_explicit'
    const prior = priorRun({
      id: 'arun_bounded_explicit_prior',
      sessionId,
      createdAt: 10,
      intent: '眼睛参考图',
      targetLayerIds: ['eye']
    })
    const current = currentRun({
      id: 'arun_bounded_explicit_current',
      sessionId,
      createdAt: 20,
      intent: '参考 ast_eye_4 再调一次',
      targetLayerIds: ['face']
    })
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendUserImages(store, prior, '眼睛参考图', [
      'ast_eye_1',
      'ast_eye_2',
      'ast_eye_3',
      'ast_eye_4',
      'ast_eye_5'
    ])

    await harness.resume(current.id)
    expect((await harness.awaitTerminal(current.id)).status).toBe('completed')
    expect(mediaCalls).toEqual(['ast_eye_4'])
    const resolved = providerCalls[0]!.messages.flatMap((message) => message.images ?? [])
    expect(resolved.map((image) => image.assetId)).toEqual(['ast_eye_4'])
  })

  it('retrieves every positively matching historical image that fits the budget', async () => {
    const providerCalls: ProviderChatInput[] = []
    const mediaCalls: string[] = []
    const { harness, runs, store } = harnessWith({
      media: mediaRecorder(mediaCalls),
      providerGateways: {
        async chat(input) {
          providerCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_many'
    const prior = priorRun({
      id: 'arun_bounded_many_prior',
      sessionId,
      createdAt: 10,
      intent: '眼睛参考图',
      targetLayerIds: ['eye']
    })
    const current = currentRun({
      id: 'arun_bounded_many_current',
      sessionId,
      createdAt: 20,
      intent: '对比眼睛参考图',
      targetLayerIds: ['eye']
    })
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    const assetIds = ['ast_eye_1', 'ast_eye_2', 'ast_eye_3', 'ast_eye_4', 'ast_eye_5']
    await appendUserImages(store, prior, '眼睛参考图', assetIds)

    await harness.resume(current.id)
    expect((await harness.awaitTerminal(current.id)).status).toBe('completed')
    expect(mediaCalls.sort()).toEqual([...assetIds].sort())
    const resolved = providerCalls[0]!.messages.flatMap((message) => message.images ?? [])
    expect(resolved.map((image) => image.assetId).sort()).toEqual([...assetIds].sort())
  })

  it('reserves the current media before historical image recall', async () => {
    const providerCalls: ProviderChatInput[] = []
    const mediaCalls: string[] = []
    const currentMediaDefinition: AgentDefinition = {
      ...definition,
      id: 'test.session.current-media',
      projection: {
        id: 'test.session.current-media',
        version: '1.0.0',
        project: () => [
          {
            id: 'current-media',
            kind: 'sampled',
            text: 'current projection',
            media: [
              { assetId: 'ast_current_mask', mimeType: 'image/png' },
              { assetId: 'ast_current_thumb', mimeType: 'image/png' }
            ]
          }
        ]
      },
      limits: { maxWallTimeMs: 60_000, contextBudgetTokens: 14_000 }
    }
    const { harness, runs, store } = harnessWith({
      definitions: [definition, currentMediaDefinition],
      media: mediaRecorder(mediaCalls),
      providerGateways: {
        async chat(input) {
          providerCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_current_media'
    const prior = priorRun({
      id: 'arun_bounded_current_media_prior',
      sessionId,
      createdAt: 10,
      intent: '眼睛参考图',
      targetLayerIds: ['eye']
    })
    const current = currentRun({
      id: 'arun_bounded_current_media_current',
      sessionId,
      createdAt: 20,
      intent: '对比眼睛参考图',
      targetLayerIds: ['eye']
    })
    current.definitionId = currentMediaDefinition.id
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendUserImages(store, prior, '眼睛参考图', [
      'ast_eye_1',
      'ast_eye_2',
      'ast_eye_3',
      'ast_eye_4',
      'ast_eye_5'
    ])

    await harness.resume(current.id)
    expect((await harness.awaitTerminal(current.id)).status).toBe('completed')
    const resolved = providerCalls[0]!.messages.flatMap((message) => message.images ?? [])
    expect(resolved.map((image) => image.assetId)).toEqual(
      expect.arrayContaining(['ast_current_mask', 'ast_current_thumb'])
    )
    expect(resolved.filter((image) => image.assetId.startsWith('ast_eye_'))).toHaveLength(1)
  })

  it('places the checkpoint before recent runs and recalled images', async () => {
    const providerCalls: ProviderChatInput[] = []
    const mediaCalls: string[] = []
    const { harness, runs, store } = harnessWith({
      media: mediaRecorder(mediaCalls),
      providerGateways: {
        async chat(input) {
          providerCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_checkpoint'
    const covered = priorRun({
      id: 'arun_checkpoint_1',
      sessionId,
      createdAt: 10,
      intent: '旧的眼睛调整'
    })
    const recentA = priorRun({
      id: 'arun_checkpoint_2',
      sessionId,
      createdAt: 20,
      intent: '最近的头发调整',
      targetLayerIds: ['hair']
    })
    const recentB = priorRun({
      id: 'arun_checkpoint_3',
      sessionId,
      createdAt: 30,
      intent: '最近的脸型调整',
      targetLayerIds: ['face']
    })
    const current = currentRun({
      id: 'arun_checkpoint_current',
      sessionId,
      createdAt: 40,
      intent: '对比头发参考图',
      targetLayerIds: ['hair']
    })
    runs.set(covered.id, covered)
    runs.set(recentA.id, recentA)
    runs.set(recentB.id, recentB)
    runs.set(current.id, current)
    await appendUserImages(store, covered, '旧眼睛记录', [])
    await appendUserImages(store, recentA, '头发记录', ['ast_hair_reference'])
    await appendUserImages(store, recentB, '脸型记录', [])
    await store.commitSessionMemory(
      {
        sessionId,
        throughRunId: covered.id,
        sourceHash: '9'.repeat(64),
        summary: '用户先调整过眼睛。',
        openQuestions: ['仍需确认头发亮度'],
        nextStep: '对比头发参考图',
        facts: [
          {
            runId: covered.id,
            kind: 'intent',
            text: '旧的眼睛调整',
            layerIds: ['eye']
          }
        ],
        summaryRunId: null,
        tokenCount: 20,
        createdAt: 11,
        updatedAt: 11
      },
      '9'.repeat(64)
    )

    await harness.resume(current.id)
    expect((await harness.awaitTerminal(current.id)).status).toBe('completed')
    const messages = providerCalls[0]!.messages
    const checkpoint = messages.find(
      (message) => message.role === 'system' && message.text.includes('用户先调整过眼睛')
    )
    expect(checkpoint).toBeDefined()
    expect(messages.find((message) => message.text === '旧眼睛记录')).toBeUndefined()
    expect(messages.find((message) => message.text === '头发记录')?.images).toBeUndefined()
    expect(messages.find((message) => message.text === '脸型记录')).toBeDefined()
    const recalled = messages.filter((message) => message.text.startsWith('Historical images recalled'))
    expect(recalled).toHaveLength(1)
    expect(recalled[0]?.images?.map((image) => image.assetId)).toEqual(['ast_hair_reference'])
    expect(messages.indexOf(checkpoint!)).toBeLessThan(
      messages.findIndex((message) => message.text.startsWith('头发记录'))
    )
    expect(messages.indexOf(recalled[0]!)).toBeGreaterThan(
      messages.findIndex((message) => message.text === '脸型记录')
    )
  })

  it('creates and applies a checkpoint when Session history crosses 75 percent', async () => {
    const summaryCalls: ProviderChatInput[] = []
    const mainCalls: ProviderChatInput[] = []
    const compactingDefinition: AgentDefinition = {
      ...definition,
      id: 'test.session.compact-budget',
      limits: { maxWallTimeMs: 60_000, contextBudgetTokens: 4_000 }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [definition, compactingDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat(input) {
          if (input.messages.some((message) => message.text.includes('"previousCheckpoint"'))) {
            summaryCalls.push(input)
            return {
              text: JSON.stringify({
                schemaVersion: 'agent-session-summary/1',
                summary: '较早的眼睛调整已完成。',
                openQuestions: [],
                nextStep: null
              }),
              toolCalls: [],
              usage: null,
              providerRequestId: null
            }
          }
          mainCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_auto_compact'
    await ensureSession(store, sessionId)
    const prior = priorRun({
      id: 'arun_bounded_auto_compact_prior',
      sessionId,
      createdAt: 10,
      intent: '调整眼睛',
      targetLayerIds: ['eye']
    })
    const current = currentRun({
      id: 'arun_bounded_auto_compact_current',
      sessionId,
      createdAt: 20,
      intent: '继续调整',
      targetLayerIds: ['eye']
    })
    current.definitionId = compactingDefinition.id
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendUserImages(store, prior, '眼睛上下文'.repeat(1_000), [])

    await harness.resume(current.id)
    const settled = await harness.awaitTerminal(current.id)
    expect((events.get(current.id) ?? []).find((event) => event.kind === 'error')?.payload).toBeUndefined()
    expect(settled.status).toBe('completed')
    expect(summaryCalls).toHaveLength(1)
    expect(mainCalls).toHaveLength(1)
    expect(await store.getSessionMemory(sessionId)).toMatchObject({
      throughRunId: prior.id,
      summary: '较早的眼睛调整已完成。'
    })
    expect(
      mainCalls[0]!.messages.some(
        (message) => message.role === 'system' && message.text.includes('较早的眼睛调整已完成。')
      )
    ).toBe(true)
  })

  it('continues with the old checkpoint and latest tail when summary generation fails', async () => {
    let summaryCalls = 0
    const mainCalls: ProviderChatInput[] = []
    const compactingDefinition: AgentDefinition = {
      ...definition,
      id: 'test.session.compact-fallback',
      limits: { maxWallTimeMs: 60_000, contextBudgetTokens: 4_500 }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [definition, compactingDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat(input) {
          if (input.messages.some((message) => message.text.includes('"previousCheckpoint"'))) {
            summaryCalls += 1
            return { text: '{}', toolCalls: [], usage: null, providerRequestId: null }
          }
          mainCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_compaction_fallback'
    await ensureSession(store, sessionId)
    const covered = priorRun({
      id: 'arun_bounded_fallback_covered',
      sessionId,
      createdAt: 10,
      intent: '旧调整'
    })
    const latest = priorRun({
      id: 'arun_bounded_fallback_latest',
      sessionId,
      createdAt: 20,
      intent: '新的眼睛调整',
      targetLayerIds: ['eye']
    })
    const current = currentRun({
      id: 'arun_bounded_fallback_current',
      sessionId,
      createdAt: 30,
      intent: '继续',
      targetLayerIds: ['eye']
    })
    current.definitionId = compactingDefinition.id
    runs.set(covered.id, covered)
    runs.set(latest.id, latest)
    runs.set(current.id, current)
    await appendUserImages(store, covered, '旧调整', [])
    await appendUserImages(store, latest, '新的眼睛上下文'.repeat(850), [])
    const previous = await store.commitSessionMemory(
      {
        sessionId,
        throughRunId: covered.id,
        sourceHash: '8'.repeat(64),
        summary: '保留的旧检查点',
        openQuestions: [],
        nextStep: null,
        facts: [],
        summaryRunId: null,
        tokenCount: 20,
        createdAt: 11,
        updatedAt: 11
      },
      '8'.repeat(64)
    )

    await harness.resume(current.id)
    const settled = await harness.awaitTerminal(current.id)
    expect((events.get(current.id) ?? []).find((event) => event.kind === 'error')?.payload).toBeUndefined()
    expect(settled.status).toBe('completed')
    expect(summaryCalls).toBeGreaterThan(0)
    expect(await store.getSessionMemory(sessionId)).toEqual(previous)
    expect(await store.getSessionMemoryFailureCount(sessionId)).toBe(1)
    expect(
      mainCalls[0]!.messages.some(
        (message) => message.role === 'system' && message.text.includes('保留的旧检查点')
      )
    ).toBe(true)
    expect(mainCalls[0]!.messages.some((message) => message.text.startsWith('新的眼睛上下文'))).toBe(true)
  })

  it('limits in-run compaction to messages after the Session prefix', async () => {
    const providerCalls: ProviderChatInput[] = []
    const responses: ProviderChatResult[] = [
      {
        text: '',
        toolCalls: Array.from({ length: 5 }, (_, index) => ({
          id: `current_${index + 1}`,
          name: 'test.session.blob',
          argumentsJson: '{}'
        })),
        usage: null,
        providerRequestId: null
      },
      { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    ]
    const tool = defineTool(
      {
        id: 'test.session.blob',
        version: '1.0.0',
        description: 'large session result',
        inputSchema: z.object({}),
        outputSchema: z.object({ blob: z.string() }),
        sideEffect: 'none',
        approval: 'never',
        proof: 'none',
        timeoutMs: 1_000,
        maxOutputBytes: 2_000,
        concurrency: 'safe'
      },
      async () => ({ blob: 'y'.repeat(800) })
    )
    const toolDefinition: AgentDefinition = {
      ...definition,
      id: 'test.session.compact-current-only',
      allowedTools: [tool.id],
      limits: {
        maxWallTimeMs: 60_000,
        contextBudgetTokens: 1_260
      }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [definition, toolDefinition],
      toolGateway: { list: () => [tool] },
      providerGateways: {
        async chat(input) {
          providerCalls.push(input)
          return responses.shift()!
        }
      }
    })
    const sessionId = 'asess_bounded_prefix_boundary'
    const prior = priorRun({
      id: 'arun_bounded_prefix_boundary_prior',
      sessionId,
      createdAt: 10,
      intent: '旧会话'
    })
    const current = currentRun({
      id: 'arun_bounded_prefix_boundary_current',
      sessionId,
      createdAt: 20,
      intent: '继续会话'
    })
    current.definitionId = toolDefinition.id
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendChainedEvents(store, prior.id, [
      {
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: '旧会话', images: [] },
          source: 'input',
          contextHash: hashCanonical('prior')
        }
      },
      {
        kind: 'assistant.message',
        payload: {
          kind: 'assistant.message',
          text: '',
          toolCalls: [{ id: 'prior_call', name: tool.id, argumentsJson: '{}' }]
        }
      },
      {
        kind: 'tool.result',
        payload: {
          kind: 'tool.result',
          callId: 'prior_call',
          result: { blob: 'prior' }
        }
      }
    ])

    await harness.resume(current.id)
    expect((await harness.awaitTerminal(current.id)).status).toBe('completed')
    const compaction = (events.get(current.id) ?? []).find((event) => event.kind === 'context.compacted')
      ?.payload as { replacedCallIds?: string[] } | undefined
    expect(compaction?.replacedCallIds).toEqual(['current_1'])
    const finalToolMessages = providerCalls.at(-1)!.messages.filter((message) => message.role === 'tool')
    expect(finalToolMessages.find((message) => message.toolCallId === 'prior_call')?.text).toBe(
      '{"blob":"prior"}'
    )
  })

  it('caps the checkpoint text while preserving the full memory row', async () => {
    const providerCalls: ProviderChatInput[] = []
    const { harness, runs, store } = harnessWith({
      providerGateways: {
        async chat(input) {
          providerCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_checkpoint_cap'
    await ensureSession(store, sessionId)
    const covered = priorRun({
      id: 'arun_bounded_checkpoint_cap_covered',
      sessionId,
      createdAt: 10,
      intent: '旧会话'
    })
    const current = currentRun({
      id: 'arun_bounded_checkpoint_cap_current',
      sessionId,
      createdAt: 20,
      intent: '继续'
    })
    runs.set(covered.id, covered)
    runs.set(current.id, current)
    await appendUserImages(store, covered, '旧会话', [])
    const memory = await store.commitSessionMemory(
      {
        sessionId,
        throughRunId: covered.id,
        sourceHash: '7'.repeat(64),
        summary: '旧检查点摘要。',
        openQuestions: [],
        nextStep: null,
        facts: Array.from({ length: 100 }, (_, index) => ({
          runId: covered.id,
          kind: 'result' as const,
          text: `${index}:${'x'.repeat(1_000)}`,
          layerIds: []
        })),
        summaryRunId: null,
        tokenCount: 20,
        createdAt: 11,
        updatedAt: 11
      },
      '7'.repeat(64)
    )

    await harness.resume(current.id)
    expect((await harness.awaitTerminal(current.id)).status).toBe('completed')
    const checkpoint = providerCalls[0]!.messages.find(
      (message) => message.role === 'system' && message.text.includes('旧检查点摘要。')
    )
    expect(checkpoint?.text.length).toBeLessThanOrEqual(12_000)
    expect((await store.getSessionMemory(sessionId))?.facts).toEqual(memory.facts)
  })
})

describe('tool invocation audit', () => {
  it('persists invocation ids and status advances through the real recorder', async () => {
    const { store } = memoryStore()
    const records: ToolCallRecord[] = []
    const updates: Array<{
      id: string
      status: ToolCallRecord['status']
      patch: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number } | undefined
    }> = []
    const recordingStore: AgentRunStore = {
      ...store,
      async recordToolCall(record) {
        records.push(record)
      },
      async updateToolCallStatus(id, status, patch) {
        updates.push({ id, status, patch })
      }
    }
    const echoTool = defineTool(
      {
        id: 'test.echo',
        version: '1.0.0',
        description: '回显',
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
    const echoDefinition: AgentDefinition = {
      ...definition,
      id: 'test.echo',
      allowedTools: ['test.echo'],
      limits: { maxWallTimeMs: 60_000 }
    }
    let turn = 0
    const gateway: AgentProviderGateway = {
      async chat() {
        turn += 1
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'call_echo', name: 'test.echo', argumentsJson: '{"value":1}' }],
            usage: null,
            providerRequestId: null
          }
        }
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const sink: EventSink = {
      async appendDurable(event) {
        await recordingStore.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    const harness = createAgentHarness(
      deps({
        definitions: [echoDefinition],
        providerGateways: gateway,
        toolGateway: { list: () => [echoTool] },
        runStore: recordingStore,
        eventSink: sink
      })
    )
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.echo',
      idempotencyKey: 'k-invocation-audit'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      runId: run.id,
      toolId: 'test.echo',
      toolVersion: '1.0.0',
      callId: 'call_echo',
      outputHash: null,
      status: 'prepared',
      errorCode: null,
      policyRule: 'DEFAULT_ALLOW',
      finishedAt: null
    })
    expect(records[0]!.id).toMatch(/^agentToolInvocation_/)
    expect(records[0]!.inputHash).toMatch(/^[0-9a-f]{64}$/)
    expect(typeof records[0]!.startedAt).toBe('number')
    expect(updates.map(({ status }) => status)).toEqual(['started', 'succeeded'])
    expect(updates.every(({ id }) => id === records[0]!.id)).toBe(true)
    expect(updates[1]!.patch).toMatchObject({
      outputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      finishedAt: 1000
    })
  })
})

function harnessWith(overrides: Partial<HarnessDeps> = {}) {
  const { store, runs, events, approvals, proofs, invocations, childResults, skillBindings } = memoryStore()
  const sink: EventSink = {
    async appendDurable(event) {
      await store.appendEvent(event)
    },
    appendLive() {},
    publishStatus() {}
  }
  const harness = createAgentHarness(deps({ runStore: store, eventSink: sink, ...overrides }))
  return { harness, store, runs, events, approvals, proofs, invocations, childResults, skillBindings }
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition was not met')
}

async function waitForStatus(harness: AgentHarness, runId: string, status: AgentRunStatus): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if ((await harness.getRun(runId))?.status === status) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`run ${runId} did not reach ${status}`)
}

const askDefinition: AgentDefinition = {
  ...definition,
  id: 'test.ask',
  allowedTools: ['agent.ask_user'],
  ambiguityPolicy: 'ask',
  limits: { maxWallTimeMs: 60_000 }
}

function askGatewayOf(input: unknown, calls: ProviderChatInput[] = []): AgentProviderGateway {
  let step = 0
  return {
    async chat(chatInput) {
      calls.push(chatInput)
      step += 1
      if (step === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'call_ask', name: 'agent.ask_user', argumentsJson: JSON.stringify(input) }],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

const approvalDefinition: AgentDefinition = {
  ...definition,
  id: 'test.approval',
  allowedTools: ['test.always'],
  limits: { maxWallTimeMs: 60_000 }
}

function approvalGatewayOf(): AgentProviderGateway {
  let step = 0
  return {
    async chat() {
      step += 1
      if (step === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'call_always', name: 'test.always', argumentsJson: '{"value":1}' }],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

function alwaysTool(onExecute: () => void = () => undefined) {
  return defineTool(
    {
      id: 'test.always',
      version: '1.0.0',
      description: '需要审批的工具',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      sideEffect: 'workspace-write',
      approval: 'always',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe'
    },
    async (value) => {
      onExecute()
      return value
    }
  )
}

const proofDefinition: AgentDefinition = {
  ...definition,
  id: 'test.proof',
  allowedTools: ['test.proofTool'],
  limits: { maxWallTimeMs: 60_000 }
}

function proofGatewayOf(): AgentProviderGateway {
  let step = 0
  return {
    async chat() {
      step += 1
      if (step === 1) {
        return {
          text: '',
          toolCalls: [{ id: 'call_proof', name: 'test.proofTool', argumentsJson: '{"value":1}' }],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

function proofTool(onExecute: () => void) {
  return defineTool(
    {
      id: 'test.proofTool',
      version: '1.0.0',
      description: '需要一次性证明的工具',
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      sideEffect: 'workspace-write',
      approval: 'never',
      proof: 'required',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe'
    },
    async (value) => {
      onExecute()
      return value
    }
  )
}

function toolResults(events: Map<string, PersistedAgentEvent[]>, runId: string): unknown[] {
  return (events.get(runId) ?? [])
    .filter((event) => event.kind === 'tool.result')
    .map((event) => (event.payload as { result: unknown }).result)
}

function childNoticeEvent(
  events: Map<string, PersistedAgentEvent[]>,
  runId: string
): PersistedAgentEvent | undefined {
  return (events.get(runId) ?? []).find(
    (event) =>
      event.kind === 'user.message' &&
      Array.isArray((event.payload as { childCallIds?: unknown }).childCallIds)
  )
}

function runRecord(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: 'arun_manual',
    sessionId: 'asess_manual',
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: 'test.model',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 't1' },
    status: 'running',
    inputHash: hashCanonical('input'),
    context: {},
    baseHashes: {},
    provider: null,
    output: null,
    errorCode: null,
    createdAt: 0,
    finishedAt: null,
    ...overrides
  }
}

type EventBody = Pick<PersistedAgentEvent, 'kind' | 'payload'>

/** 按真实链式规则写入 durable 事件：seq 从 1 递增，每条 hash 覆盖前一条 hash 与自身信封。 */
async function appendChainedEvents(
  store: AgentRunStore,
  runId: string,
  bodies: EventBody[]
): Promise<PersistedAgentEvent[]> {
  const appended: PersistedAgentEvent[] = []
  let previousHash: string | null = null
  for (const [index, body] of bodies.entries()) {
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/1',
      eventId: `evt_${index + 1}`,
      runId,
      parentRunId: null,
      seq: index + 1,
      emittedAt: 1000,
      kind: body.kind,
      payload: body.payload
    }
    const eventHash = chainEventHash(previousHash, draft)
    const event = { ...draft, eventHash }
    await store.appendEvent(event)
    appended.push(event)
    previousHash = eventHash
  }
  return appended
}

/** 重封整条链：模拟内容自洽的改写，验证链之外的请求承诺仍能独立拒绝恢复。 */
function sealEventChain(events: PersistedAgentEvent[]): void {
  let previousHash: string | null = null
  for (const event of events) {
    const { eventHash: _ignored, ...draft } = event
    event.eventHash = chainEventHash(previousHash, draft)
    previousHash = event.eventHash
  }
}

describe('loop scheduling and internal failures', () => {
  it('does not start a second loop when resuming a live run', async () => {
    let calls = 0
    let release: () => void = () => undefined
    const blockingGateway = {
      async chat() {
        calls += 1
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, events } = harnessWith({ providerGateways: blockingGateway })
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-single-loop' })
    const resumed = await harness.resume(run.id)
    expect(resumed.id).toBe(run.id)
    await waitFor(() => calls > 0)
    expect(calls).toBe(1)
    release()
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(calls).toBe(1)
    const seqs = (events.get(run.id) ?? []).map((event) => event.seq)
    expect(seqs).toEqual([...new Set(seqs)])
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right))
  })

  it('resumes an active run without rechecking its base', async () => {
    let consulted = 0
    let calls = 0
    let release: () => void = () => undefined
    const blockingGateway = {
      async chat() {
        calls += 1
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, events } = harnessWith({
      providerGateways: blockingGateway,
      baseVerifier: {
        async verify() {
          consulted += 1
          return ['draft']
        }
      }
    })
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-active-resume' })
    await waitFor(() => calls > 0)
    const resumed = await harness.resume(run.id)
    expect(resumed.id).toBe(run.id)
    expect(resumed.status).toBe('running')
    expect(resumed.errorCode).toBeNull()
    expect(consulted).toBe(0)
    const durable = events.get(run.id) ?? []
    expect(
      durable.some(
        (event) =>
          event.kind === 'error' && (event.payload as { code?: string }).code === 'AGENT_RESUME_BASE_CHANGED'
      )
    ).toBe(false)
    release()
    expect((await harness.awaitTerminal(run.id)).status).toBe('completed')
    await harness.close()
  })

  it('settles a queued run as failed when the loop cannot start', async () => {
    const { store } = memoryStore()
    const failingStore: AgentRunStore = {
      ...store,
      async readEvents() {
        throw new Error('event log unavailable')
      }
    }
    const sink: EventSink = {
      async appendDurable(event) {
        await store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    const harness = createAgentHarness(deps({ runStore: failingStore, eventSink: sink }))
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-start-failed' })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('SYS_INTERNAL')
    expect(settled.finishedAt).toBe(1000)
  })

  it('emits a durable error chunk when the loop crashes unexpectedly', async () => {
    const { harness, events } = harnessWith({
      toolGateway: { list: () => [{ id: 'unregistered', version: '1.0.0' }] }
    })
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-crash' })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('SYS_INTERNAL')
    const errorEvent = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(errorEvent?.payload).toMatchObject({
      kind: 'error',
      code: 'SYS_INTERNAL',
      retryable: false
    })
  })

  it('fails the terminal wait when the store errors during polling', async () => {
    const { store, runs } = memoryStore()
    runs.set('arun_poll_error', runRecord({ id: 'arun_poll_error' }))
    let calls = 0
    const flakyStore: AgentRunStore = {
      ...store,
      async getRun(id) {
        calls += 1
        if (calls > 1) throw new Error('database unavailable')
        return store.getRun(id)
      }
    }
    const sink: EventSink = {
      async appendDurable(event) {
        await store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    const harness = createAgentHarness(deps({ runStore: flakyStore, eventSink: sink }))
    await expect(harness.awaitTerminal('arun_poll_error')).rejects.toMatchObject({
      code: 'SYS_INTERNAL'
    })
  })
})

describe('runtime interaction', () => {
  it('suspends for an ask and resumes with user answers', async () => {
    const { harness, events } = harnessWith({
      definitions: [askDefinition],
      providerGateways: askGatewayOf({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
        timeoutMs: 600_000
      })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-answer'
    })
    await waitForStatus(harness, run.id, 'waiting_user')
    await harness.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(toolResults(events, run.id)).toEqual([
      { ok: true, output: { answers: [{ questionId: 'q1', value: 'yes', usedDefault: false }] } }
    ])
  })

  it('rejects answers that do not cover the pending questions exactly', async () => {
    const { harness, events } = harnessWith({
      definitions: [askDefinition],
      providerGateways: askGatewayOf({
        questions: [
          { id: 'q1', prompt: '继续？', type: 'confirm' },
          { id: 'q2', prompt: '名字？', type: 'text' }
        ],
        timeoutMs: 600_000
      })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-answer-invalid'
    })
    await waitForStatus(harness, run.id, 'waiting_user')

    await expect(
      harness.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
    ).rejects.toMatchObject({
      code: 'TOOL_INPUT_INVALID',
      details: { reason: 'ANSWER_INCOMPLETE' }
    })
    expect((await harness.getRun(run.id))?.status).toBe('waiting_user')
    await expect(
      harness.answerUser(run.id, {
        answers: [
          { questionId: 'q1', value: 'yes' },
          { questionId: 'q1', value: 'no' }
        ]
      })
    ).rejects.toMatchObject({
      code: 'TOOL_INPUT_INVALID',
      details: { reason: 'ANSWER_QUESTION_MISMATCH' }
    })
    await expect(
      harness.answerUser(run.id, {
        answers: [
          { questionId: 'q3', value: 'x' },
          { questionId: 'q2', value: 'y' }
        ]
      })
    ).rejects.toMatchObject({
      code: 'TOOL_INPUT_INVALID',
      details: { reason: 'ANSWER_QUESTION_MISMATCH' }
    })
    expect((await harness.getRun(run.id))?.status).toBe('waiting_user')

    await harness.answerUser(run.id, {
      answers: [
        { questionId: 'q1', value: 'yes' },
        { questionId: 'q2', value: 'y' }
      ]
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(toolResults(events, run.id)).toEqual([
      {
        ok: true,
        output: {
          answers: [
            { questionId: 'q1', value: 'yes', usedDefault: false },
            { questionId: 'q2', value: 'y', usedDefault: false }
          ]
        }
      }
    ])
  })

  it('completes once when two answers race for the same question', async () => {
    const { harness, events } = harnessWith({
      definitions: [askDefinition],
      providerGateways: askGatewayOf({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
        timeoutMs: 600_000
      })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-answer-race'
    })
    await waitForStatus(harness, run.id, 'waiting_user')

    const outcomes = await Promise.allSettled([
      harness.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] }),
      harness.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'no' }] })
    ])
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected'
    )
    expect(rejected?.reason).toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE',
      details: { reason: 'NO_PENDING_QUESTION' }
    })

    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    // 只有一个赢家的回答落成结果对；输家不能把已推进的 run 拉回等待态。
    const results = toolResults(events, run.id)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      ok: true,
      output: { answers: [{ questionId: 'q1', usedDefault: false }] }
    })
  })

  it('cancels a run that is waiting for an answer', async () => {
    const { harness } = harnessWith({
      definitions: [askDefinition],
      providerGateways: askGatewayOf({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
        timeoutMs: 600_000
      })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-ask-abort'
    })
    await waitForStatus(harness, run.id, 'waiting_user')
    await harness.interrupt(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('cancelled')
  })

  it('re-arms a persisted question when a new harness resumes after close', async () => {
    const calls: ProviderChatInput[] = []
    const gateway = askGatewayOf(
      { questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }], timeoutMs: 600_000 },
      calls
    )
    const { store, events } = memoryStore()
    const sink: EventSink = {
      async appendDurable(event) {
        await store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    const first = createAgentHarness(
      deps({ definitions: [askDefinition], providerGateways: gateway, runStore: store, eventSink: sink })
    )
    const run = await first.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-ask-restart'
    })
    await waitForStatus(first, run.id, 'waiting_user')

    // 关闭保留等待点：不写取消结果，调用仍停在 started。
    await first.close()
    expect((await first.getRun(run.id))?.status).toBe('waiting_user')
    expect(toolResults(events, run.id)).toEqual([])

    const second = createAgentHarness(
      deps({
        definitions: [askDefinition],
        providerGateways: gateway,
        runStore: store,
        eventSink: sink,
        ownerId: 'test-owner-2'
      })
    )
    try {
      const resumed = await second.resume(run.id)
      expect(resumed.status).toBe('waiting_user')
      await second.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
      const settled = await second.awaitTerminal(run.id)
      expect(settled.status).toBe('completed')
      // 回答只补齐一次工具结果；重启前没有写入任何结果。
      expect(toolResults(events, run.id)).toEqual([
        { ok: true, output: { answers: [{ questionId: 'q1', value: 'yes', usedDefault: false }] } }
      ])
      expect(calls).toHaveLength(2)
    } finally {
      await second.close()
    }
  })

  it('answers with defaults when the ask times out', async () => {
    const { harness, events } = harnessWith({
      definitions: [askDefinition],
      providerGateways: askGatewayOf({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm', defaultValue: 'yes' }],
        timeoutMs: 1000
      })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-ask-default'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(toolResults(events, run.id)).toEqual([
      { ok: true, output: { answers: [{ questionId: 'q1', value: 'yes', usedDefault: true }] } }
    ])
  })

  it('fails the ask step when it times out without defaults', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [askDefinition],
      providerGateways: askGatewayOf(
        {
          questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
          timeoutMs: 1000
        },
        calls
      )
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-ask-timeout'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_ASK_TIMED_OUT')
    expect(settled.finishedAt).toBe(1000)
    expect(isTerminalRunStatus(settled.status)).toBe(true)
    expect(toolResults(events, run.id)).toEqual([{ ok: false, code: 'AGENT_ASK_TIMED_OUT', detail: null }])
    const error = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_ASK_TIMED_OUT',
      retryable: false
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(calls).toHaveLength(1)
    expect((await harness.getRun(run.id))?.status).toBe('failed')
  })

  it('records approvals and resumes the run after a decision', async () => {
    const { store, runs, approvals } = memoryStore()
    const run = runRecord({ id: 'arun_approval' })
    runs.set(run.id, run)
    const storeApproval = createStoreApprovalGate({
      runStore: store,
      ids: { next: () => 'aapr_1' },
      clock: { now: () => 1000 },
      transition: async (runId, next) => {
        const current = runs.get(runId)
        if (!current) throw new Error('missing run')
        if (!canTransition(current.status, next)) {
          throw new Error(`invalid transition ${current.status} -> ${next}`)
        }
        runs.set(runId, { ...current, status: next })
      }
    })

    const pending = storeApproval.gate.request({
      runId: run.id,
      toolCallRecordId: 'atc_1',
      toolId: 'test.always',
      toolCallId: 'c1',
      inputHash: hashCanonical('input'),
      stateHash: hashCanonical({}),
      contentHash: hashCanonical({ value: 1 }),
      requiresProof: false,
      signal: new AbortController().signal
    })
    await waitFor(() => runs.get(run.id)?.status === 'waiting_approval')
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({
      id: 'aapr_1',
      runId: run.id,
      toolCallRecordId: 'atc_1',
      toolId: 'test.always',
      toolCallId: 'c1',
      status: 'pending',
      requiresProof: false
    })
    await storeApproval.decide('aapr_1', 'approved')
    await expect(pending).resolves.toEqual({ decision: 'approved', proofId: null })
    await waitFor(() => runs.get(run.id)?.status === 'running')
    expect(approvals[0]!.status).toBe('approved')
    expect(approvals[0]!.resolvedAt).toBe(1000)
    await expect(storeApproval.decide('missing', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_NOT_FOUND'
    })
  })

  it('forwards proof consumption through the approval lifecycle wrapper', async () => {
    const consumed: Array<{ proofId: string; bindings: ApprovalProofBindings }> = []
    const gate: ApprovalGate = {
      async request() {
        return { decision: 'approved', proofId: 'aprf_1' }
      },
      async consumeProof(proofId, bindings) {
        consumed.push({ proofId, bindings })
      }
    }
    const wrapped = withApprovalLifecycle(gate, {
      enter: async () => undefined,
      leave: async () => undefined
    })
    const bindings = {
      toolCallId: 'c1',
      stateHash: 'a'.repeat(64),
      contentHash: 'b'.repeat(64)
    }
    await wrapped.consumeProof!('aprf_1', bindings)
    expect(consumed).toEqual([{ proofId: 'aprf_1', bindings }])
  })

  it('suspends for approval and executes after approval', async () => {
    const decisions: Array<(result: ApprovalResult) => void> = []
    let executions = 0
    const { harness, invocations } = harnessWith({
      definitions: [approvalDefinition],
      providerGateways: approvalGatewayOf(),
      toolGateway: { list: () => [alwaysTool(() => (executions += 1))] },
      approvalGate: {
        request: () => new Promise((resolve) => decisions.push(resolve))
      }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.approval',
      idempotencyKey: 'k-a'
    })
    await vi.waitFor(() => expect(decisions.length).toBe(1))
    expect((await harness.getRun(run.id))?.status).toBe('waiting_approval')
    decisions[0]!({ decision: 'approved', proofId: null })
    expect((await harness.awaitTerminal(run.id)).status).toBe('completed')
    expect(executions).toBe(1)
    expect(invocations.filter((record) => record.callId === 'call_always')).toMatchObject([
      { status: 'succeeded', policyRule: 'APPROVAL_ALWAYS' }
    ])
  })

  it('denies the tool and continues when approval is rejected', async () => {
    const decisions: Array<(result: ApprovalResult) => void> = []
    let executions = 0
    const { harness, events, invocations } = harnessWith({
      definitions: [approvalDefinition],
      providerGateways: approvalGatewayOf(),
      toolGateway: { list: () => [alwaysTool(() => (executions += 1))] },
      approvalGate: {
        request: () => new Promise((resolve) => decisions.push(resolve))
      }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.approval',
      idempotencyKey: 'k-approval-denied'
    })
    await vi.waitFor(() => expect(decisions.length).toBe(1))
    decisions[0]!({ decision: 'denied', proofId: null })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(executions).toBe(0)
    expect(toolResults(events, run.id)).toEqual([{ ok: false, code: 'TOOL_APPROVAL_DENIED', detail: null }])
    expect(invocations.filter((record) => record.callId === 'call_always')).toMatchObject([
      { status: 'denied', errorCode: 'TOOL_APPROVAL_DENIED' }
    ])
  })

  it('expires an undecided approval and denies the tool', async () => {
    let executions = 0
    const shortTimeout: AgentDefinition = {
      ...approvalDefinition,
      limits: { ...approvalDefinition.limits, approvalTimeoutMs: 20 }
    }
    const { harness, events, approvals, invocations } = harnessWith({
      definitions: [shortTimeout],
      providerGateways: approvalGatewayOf(),
      toolGateway: { list: () => [alwaysTool(() => (executions += 1))] }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.approval',
      idempotencyKey: 'k-approval-timeout'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(executions).toBe(0)
    expect(toolResults(events, run.id)).toEqual([{ ok: false, code: 'TOOL_APPROVAL_DENIED', detail: null }])
    expect(approvals.map((approval) => approval.status)).toEqual(['expired'])
    expect(invocations.filter((record) => record.callId === 'call_always')).toMatchObject([
      { status: 'denied', errorCode: 'TOOL_APPROVAL_DENIED' }
    ])
  })

  it('executes after the stored approval is decided', async () => {
    let executions = 0
    const { harness, approvals } = harnessWith({
      definitions: [approvalDefinition],
      providerGateways: approvalGatewayOf(),
      toolGateway: { list: () => [alwaysTool(() => (executions += 1))] }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.approval',
      idempotencyKey: 'k-approval-stored'
    })
    await waitFor(() => approvals.length === 1)
    expect((await harness.getRun(run.id))?.status).toBe('waiting_approval')
    await harness.decideApproval(approvals[0]!.id, 'approved')
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(executions).toBe(1)
    expect(approvals[0]).toMatchObject({ status: 'approved', resolvedAt: 1000 })
  })

  it('cancels a run that is waiting for approval', async () => {
    let executions = 0
    const { harness, approvals, invocations } = harnessWith({
      definitions: [approvalDefinition],
      providerGateways: approvalGatewayOf(),
      toolGateway: { list: () => [alwaysTool(() => (executions += 1))] }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.approval',
      idempotencyKey: 'k-approval-interrupt'
    })
    await waitForStatus(harness, run.id, 'waiting_approval')
    await harness.interrupt(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('cancelled')
    expect(executions).toBe(0)
    expect(approvals.map((approval) => approval.status)).toEqual(['denied'])
    expect(invocations.filter((record) => record.callId === 'call_always')).toMatchObject([
      { status: 'denied', errorCode: 'AGENT_RUN_CANCELLED', finishedAt: 1000 }
    ])
  })

  it('rejects decisions for approvals that are not pending', async () => {
    const { harness } = harnessWith()
    await expect(harness.decideApproval('missing', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_NOT_FOUND'
    })
  })

  it('executes a proof-required tool only after the service mints a proof', async () => {
    let executions = 0
    const { harness, store, runs, approvals, proofs, events } = harnessWith({
      definitions: [proofDefinition],
      providerGateways: proofGatewayOf(),
      toolGateway: { list: () => [proofTool(() => (executions += 1))] }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.proof',
      idempotencyKey: 'k-proof'
    })
    await waitForStatus(harness, run.id, 'waiting_approval')
    expect(executions).toBe(0)
    expect(approvals).toHaveLength(1)
    const approval = approvals[0]!
    expect(approval).toMatchObject({
      runId: run.id,
      toolId: 'test.proofTool',
      toolCallId: 'call_proof',
      status: 'pending',
      requiresProof: true,
      stateHash: hashCanonical(run.baseHashes),
      contentHash: hashCanonical({ value: 1 })
    })
    expect(approval.inputHash).toMatch(/^[0-9a-f]{64}$/)
    expect(events.get(run.id)?.some((event) => event.kind === 'tool.call.started')).toBe(false)

    const decided = await harness.decideApproval(approval.id, 'approved')
    expect(decided.proofId).not.toBeNull()
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(executions).toBe(1)
    expect(proofs).toMatchObject([
      {
        id: decided.proofId,
        approvalId: approval.id,
        toolCallId: 'call_proof',
        stateHash: approval.stateHash,
        contentHash: approval.contentHash,
        status: 'consumed'
      }
    ])
    const kinds = (events.get(run.id) ?? []).map((event) => event.kind)
    expect(kinds.indexOf('tool.result')).toBeGreaterThan(kinds.indexOf('tool.call.started'))

    // 审批行缺少权威 hash 时服务拒绝铸造证明，工具不会执行；终态 run 由更早的守卫拒绝，
    // 因此用一个仍可推进的 run 承载这条审批。
    const probe = runRecord({ id: 'arun_proof_probe', status: 'running' })
    runs.set(probe.id, probe)
    await store.createApproval({
      id: 'aapr_missing_hashes',
      runId: probe.id,
      toolCallRecordId: 'atin_missing',
      toolId: 'test.proofTool',
      toolCallId: 'call_missing',
      status: 'pending',
      requiresProof: true,
      inputHash: hashCanonical('input'),
      stateHash: null,
      contentHash: null,
      createdAt: 1000,
      resolvedAt: null
    })
    await expect(harness.decideApproval('aapr_missing_hashes', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_PROOF_INVALID'
    })
    expect(executions).toBe(1)
  })

  it('delivers queued injected context at the next step boundary', async () => {
    const { harness, runs, events } = harnessWith()
    const queued = runRecord({
      id: 'arun_inject',
      status: 'queued',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(queued.id, queued)
    await harness.injectContext(queued.id, '领域事实')
    await harness.resume(queued.id)
    const settled = await harness.awaitTerminal(queued.id)
    expect(settled.status).toBe('completed')
    const userMessage = (events.get(queued.id) ?? []).find((event) => event.kind === 'user.message')
    expect(userMessage?.payload).toMatchObject({
      source: 'inject',
      message: { text: expect.stringContaining('领域事实') }
    })
  })
})

describe('loop outcome mapping', () => {
  it('marks unknown side-effect outcomes without retrying', async () => {
    const slowTool = defineTool(
      {
        id: 'test.slow',
        version: '1.0.0',
        description: 'slow tool',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'external',
        approval: 'never',
        timeoutMs: 10,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async (_input, context) => {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return {}
      }
    )
    const slowDefinition: AgentDefinition = {
      ...definition,
      id: 'test.slow',
      allowedTools: ['test.slow'],
      limits: { maxWallTimeMs: 60_000 }
    }
    const slowGateway: AgentProviderGateway = {
      async chat() {
        return {
          text: '',
          toolCalls: [{ id: 'call_slow', name: 'test.slow', argumentsJson: '{}' }],
          usage: null,
          providerRequestId: null
        }
      }
    }
    const { harness } = harnessWith({
      definitions: [slowDefinition],
      providerGateways: slowGateway,
      toolGateway: { list: () => [slowTool] }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.slow',
      idempotencyKey: 'k-slow'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('unknown_outcome')
    expect(settled.errorCode).toBe('TOOL_TIMEOUT')
  })

  it('maps a tool-reported timeout on an external effect to unknown_outcome', async () => {
    const timingOut = defineTool(
      {
        id: 'test.tool_timeout',
        version: '1.0.0',
        description: 'tool reports its own timeout',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'external',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async () => {
        throw new AgentRuntimeError('TOOL_TIMEOUT')
      }
    )
    const workflow: AgentDefinition = {
      ...definition,
      id: 'test.timeout_workflow',
      kind: 'workflow',
      allowedTools: ['test.tool_timeout'],
      outputSchema: z.unknown(),
      toolWorkflow: [{ toolId: 'test.tool_timeout', input: {} }],
      limits: { maxWallTimeMs: 30_000 }
    }
    const { harness } = harnessWith({
      definitions: [workflow],
      toolGateway: { list: () => [timingOut] }
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.timeout_workflow',
      provider: null,
      idempotencyKey: 'k-tool-reported-timeout'
    })
    const settled = await harness.awaitTerminal(run.id)

    expect(settled.status).toBe('unknown_outcome')
    expect(settled.errorCode).toBe('TOOL_TIMEOUT')
  })
})

describe('run streaming and resume verification', () => {
  it('stops streaming when the subscriber signal aborts', async () => {
    const bus: AgentEventBus = {
      async *subscribe() {
        await new Promise<void>(() => undefined)
      }
    }
    const { harness, runs } = harnessWith({ eventBus: bus })
    runs.set('arun_abort_wait', runRecord({ id: 'arun_abort_wait', status: 'waiting_user' }))
    const controller = new AbortController()
    const items: AgentStreamItem[] = []
    const collected = (async () => {
      for await (const item of harness.subscribe('arun_abort_wait', 0, controller.signal)) {
        items.push(item)
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    await collected
    expect(items).toEqual([])
    expect((await harness.getRun('arun_abort_wait'))?.status).toBe('waiting_user')
  })

  it('replays durable events and ends with the terminal status', async () => {
    const { harness } = harnessWith()
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-subscribe' })
    await harness.awaitTerminal(run.id)

    const items: AgentStreamItem[] = []
    for await (const item of harness.subscribe(run.id, 0)) items.push(item)
    const durable = items.filter(
      (item): item is Extract<AgentStreamItem, { kind: 'durable' }> => item.kind === 'durable'
    )
    expect(durable.map((item) => item.event.kind)).toContain('proposal')
    expect(items.at(-1)).toEqual({ kind: 'status', status: 'completed' })
    const seqs = durable.map((item) => item.event.seq)
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right))

    const replay: AgentStreamItem[] = []
    for await (const item of harness.subscribe(run.id, 1)) replay.push(item)
    expect(replay[0]).toMatchObject({ kind: 'durable', event: { seq: 2 } })
  })

  it('restarts a queued run on resume', async () => {
    const { harness, runs } = harnessWith()
    const queued = runRecord({
      id: 'arun_resume_start',
      status: 'queued',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(queued.id, queued)
    const resumed = await harness.resume(queued.id)
    expect(resumed.id).toBe(queued.id)
    const settled = await harness.awaitTerminal(queued.id)
    expect(settled.status).toBe('completed')
  })

  it('forwards live events without relying on the bus for terminal status', async () => {
    const live: AgentStreamItem = {
      kind: 'live',
      event: {
        runId: 'arun_bus',
        kind: 'status',
        payload: { kind: 'status', phase: 'thinking' },
        emittedAt: 1000
      }
    }
    const bus: AgentEventBus = {
      async *subscribe() {
        yield live
        yield { kind: 'status', status: 'failed' }
      }
    }
    const { harness, runs, store } = harnessWith({ eventBus: bus })
    runs.set('arun_bus', runRecord({ id: 'arun_bus' }))
    const seen: AgentStreamItem[] = []
    const collected = (async () => {
      for await (const item of harness.subscribe('arun_bus', 0)) seen.push(item)
    })()
    await waitFor(() => seen.length > 0)
    await store.updateRun('arun_bus', { status: 'completed', finishedAt: 1000 })
    await collected
    expect(seen[0]).toEqual(live)
    expect(seen.filter((item) => item.kind === 'status')).toEqual([{ kind: 'status', status: 'completed' }])
  })

  it('detects completion that lands between polls', async () => {
    const { harness, runs, store } = harnessWith()
    runs.set('arun_gap', runRecord({ id: 'arun_gap' }))
    const items: AgentStreamItem[] = []
    const collected = (async () => {
      for await (const item of harness.subscribe('arun_gap', 0)) items.push(item)
    })()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await store.appendEvent({
      schemaVersion: 'agent-chunk/1',
      eventId: 'evt_gap',
      runId: 'arun_gap',
      parentRunId: null,
      seq: 1,
      emittedAt: 1000,
      kind: 'proposal',
      payload: {
        kind: 'proposal',
        proposalSchema: 'test-proposal/1',
        proposalHash: 'd'.repeat(64),
        payload: {}
      },
      eventHash: 'e'.repeat(64)
    })
    await store.updateRun('arun_gap', { status: 'completed', finishedAt: 1000 })
    await collected
    expect(items).toEqual([
      { kind: 'durable', event: expect.objectContaining({ seq: 1, kind: 'proposal' }) },
      { kind: 'status', status: 'completed' }
    ])
  })

  it('fails resume when the recorded base hashes no longer match', async () => {
    const { harness, runs, store } = harnessWith({
      baseVerifier: {
        async verify() {
          return ['draft']
        }
      }
    })
    const run = runRecord({ id: 'arun_resume_changed', status: 'waiting_user' })
    runs.set(run.id, run)
    const baseHashes = { draft: 'a'.repeat(64) }
    await store.appendEvent({
      schemaVersion: 'agent-chunk/1',
      eventId: 'evt_checkpoint',
      runId: run.id,
      parentRunId: null,
      seq: 1,
      emittedAt: 1000,
      kind: 'checkpoint',
      payload: {
        kind: 'checkpoint',
        checkpointId: 'cp_1',
        stepIndex: 1,
        lastSeq: 0,
        lastHash: null,
        projection: null,
        baseHashes
      },
      eventHash: hashCanonical(baseHashes)
    })

    const resumed = await harness.resume(run.id)
    expect(resumed.status).toBe('failed')
    expect(resumed.errorCode).toBe('AGENT_RESUME_BASE_CHANGED')
    expect(resumed.finishedAt).toBe(1000)
  })

  it('fails resume from waiting_approval when the recorded base changed', async () => {
    const { harness, runs, store } = harnessWith({
      baseVerifier: {
        async verify() {
          return ['binding']
        }
      }
    })
    const run = runRecord({ id: 'arun_resume_approval', status: 'waiting_approval' })
    runs.set(run.id, run)
    const baseHashes = { binding: 'c'.repeat(64) }
    await store.appendEvent({
      schemaVersion: 'agent-chunk/1',
      eventId: 'evt_checkpoint_approval',
      runId: run.id,
      parentRunId: null,
      seq: 1,
      emittedAt: 1000,
      kind: 'checkpoint',
      payload: {
        kind: 'checkpoint',
        checkpointId: 'cp_3',
        stepIndex: 1,
        lastSeq: 0,
        lastHash: null,
        projection: null,
        baseHashes
      },
      eventHash: hashCanonical(baseHashes)
    })

    const resumed = await harness.resume(run.id)
    expect(resumed.status).toBe('failed')
    expect(resumed.errorCode).toBe('AGENT_RESUME_BASE_CHANGED')
  })

  it('keeps a waiting run waiting when the base still matches', async () => {
    const { harness, runs, store } = harnessWith({
      baseVerifier: {
        async verify() {
          return []
        }
      }
    })
    const run = runRecord({ id: 'arun_resume_stable', status: 'waiting_user' })
    runs.set(run.id, run)
    const baseHashes = { draft: 'b'.repeat(64) }
    await store.appendEvent({
      schemaVersion: 'agent-chunk/1',
      eventId: 'evt_checkpoint_stable',
      runId: run.id,
      parentRunId: null,
      seq: 1,
      emittedAt: 1000,
      kind: 'checkpoint',
      payload: {
        kind: 'checkpoint',
        checkpointId: 'cp_2',
        stepIndex: 1,
        lastSeq: 0,
        lastHash: null,
        projection: null,
        baseHashes
      },
      eventHash: hashCanonical(baseHashes)
    })

    const resumed = await harness.resume(run.id)
    expect(resumed.status).toBe('waiting_user')
    expect(resumed.errorCode).toBeNull()
  })

  it('fails resume from a persisted checkpoint when the base hashes no longer match', async () => {
    const { harness, runs, store, events } = harnessWith({
      baseVerifier: {
        async verify() {
          return ['draft']
        }
      }
    })
    try {
      const baseHashes = { draft: 'd'.repeat(64) }
      const run = runRecord({
        id: 'arun_resume_base',
        status: 'waiting_user',
        provider: { connectionId: 'conn_1', modelId: 'm' },
        baseHashes
      })
      runs.set(run.id, run)
      await store.appendEvent({
        schemaVersion: 'agent-chunk/1',
        eventId: 'evt_checkpoint_base',
        runId: run.id,
        parentRunId: null,
        seq: 1,
        emittedAt: 1000,
        kind: 'checkpoint',
        payload: {
          kind: 'checkpoint',
          checkpointId: 'cp_base',
          stepIndex: 1,
          lastSeq: 0,
          lastHash: null,
          projection: null,
          baseHashes
        },
        eventHash: hashCanonical(baseHashes)
      })

      const resumed = await harness.resume(run.id)
      expect(resumed.status).toBe('failed')
      expect(resumed.errorCode).toBe('AGENT_RESUME_BASE_CHANGED')

      const durable = events.get(run.id) ?? []
      const errorEvent = durable.find((event) => event.kind === 'error')
      expect(errorEvent?.payload).toEqual({
        kind: 'error',
        code: 'AGENT_RESUME_BASE_CHANGED',
        retryable: false,
        details: { changed: ['draft'] }
      })
      const afterFailure = durable.slice(durable.indexOf(errorEvent!) + 1)
      expect(afterFailure.some((event) => event.kind === 'user.message')).toBe(false)
      expect(afterFailure.some((event) => event.kind === 'tool.call.requested')).toBe(false)
      expect(afterFailure.some((event) => event.kind === 'checkpoint')).toBe(false)
      await expect(
        harness.answerUser(run.id, { answers: [{ questionId: 'q1', value: 'yes' }] })
      ).rejects.toMatchObject({
        code: 'AGENT_RUN_NOT_ACTIVE',
        details: { runId: run.id, status: 'failed' }
      })
    } finally {
      await harness.close()
    }
  })

  it('persists one base-change error for concurrent resumes', async () => {
    const { harness, runs, store, events } = harnessWith({
      baseVerifier: {
        async verify() {
          return ['draft']
        }
      }
    })
    const run = runRecord({ id: 'arun_resume_concurrent', status: 'waiting_user' })
    runs.set(run.id, run)
    const baseHashes = { draft: 'e'.repeat(64) }
    await store.appendEvent({
      schemaVersion: 'agent-chunk/1',
      eventId: 'evt_checkpoint_concurrent',
      runId: run.id,
      parentRunId: null,
      seq: 1,
      emittedAt: 1000,
      kind: 'checkpoint',
      payload: {
        kind: 'checkpoint',
        checkpointId: 'cp_4',
        stepIndex: 1,
        lastSeq: 0,
        lastHash: null,
        projection: null,
        baseHashes
      },
      eventHash: hashCanonical(baseHashes)
    })

    const [first, second] = await Promise.all([harness.resume(run.id), harness.resume(run.id)])
    expect(first.status).toBe('failed')
    expect(second.status).toBe('failed')
    const durable = events.get(run.id) ?? []
    const errors = durable.filter(
      (event) =>
        event.kind === 'error' && (event.payload as { code?: string }).code === 'AGENT_RESUME_BASE_CHANGED'
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]?.payload).toMatchObject({ details: { changed: ['draft'] } })
    const seqs = durable.map((event) => event.seq)
    expect(seqs).toEqual([...new Set(seqs)])
  })
})

describe('resume durable history verification', () => {
  function historyEvents(
    imageHash: string,
    mimeType: AgentImagePart['mimeType'] = 'image/png',
    systemHash = hashCanonical('sys'),
    systemPolicyVersion?: string
  ): EventBody[] {
    const contextHash = 'a'.repeat(64)
    const toolSchemaHash = hashCanonical([])
    const request = {
      connectionId: 'conn_1',
      modelId: 'm',
      maxTokens: 100,
      responseFormat: 'json' as const,
      systemHash,
      ...(systemPolicyVersion === undefined ? {} : { systemPolicyVersion }),
      contextHash
    }
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages([
        {
          role: 'user',
          text: 'hi',
          images: [{ assetId: 'ast_1', mimeType, hash: imageHash, data: Buffer.alloc(0) }]
        }
      ]),
      toolSchemaHash
    })
    return [
      {
        kind: 'user.message' as const,
        payload: {
          kind: 'user.message',
          message: {
            text: 'hi',
            images: [{ assetId: 'ast_1', mimeType, hash: imageHash }]
          },
          source: 'input',
          contextHash
        }
      },
      {
        kind: 'assistant.message' as const,
        payload: {
          kind: 'assistant.message',
          text: 'call',
          toolCalls: [{ id: 'c1', name: 't', argumentsJson: '{}' }],
          requestHash,
          toolSchemaHash,
          request
        }
      },
      {
        kind: 'tool.result' as const,
        payload: { kind: 'tool.result', callId: 'c1', result: { value: 1 } }
      }
    ]
  }

  async function appendHistory(
    store: AgentRunStore,
    runId: string,
    imageHash: string,
    mimeType: AgentImagePart['mimeType'] = 'image/png',
    systemHash = hashCanonical('sys'),
    systemPolicyVersion?: string
  ): Promise<void> {
    await appendChainedEvents(
      store,
      runId,
      historyEvents(imageHash, mimeType, systemHash, systemPolicyVersion)
    )
  }

  it('continues a resumed run from the rebuilt durable history', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store } = harnessWith({ providerGateways: gateway })
    const run = runRecord({
      id: 'arun_resume_history',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendHistory(store, run.id, hashCanonical('ast_1'))

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.errorCode).toBeNull()
    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(1)
    const messages = calls[0]!.messages
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(messages[1]).toMatchObject({ role: 'user', text: 'hi' })
    expect(messages[1]!.images?.[0]).toMatchObject({
      assetId: 'ast_1',
      mimeType: 'image/png',
      hash: hashCanonical('ast_1'),
      data: expect.any(Buffer)
    })
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      text: 'call',
      toolCalls: [{ id: 'c1', name: 't', argumentsJson: '{}' }]
    })
    expect(messages[3]).toEqual({ role: 'tool', toolCallId: 'c1', text: '{"value":1}' })
  })

  it('fails resume when a persisted image no longer matches its hash', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({ providerGateways: gateway })
    const run = runRecord({
      id: 'arun_resume_bad_image',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendHistory(store, run.id, 'f'.repeat(64))

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(calls).toHaveLength(0)
    const error = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({ kind: 'error', code: 'AGENT_REPLAY_INVALID' })
  })

  it('fails resume when the resolved image media type differs from the record', async () => {
    const { harness, runs, store } = harnessWith()
    const run = runRecord({
      id: 'arun_resume_image_type',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendHistory(store, run.id, hashCanonical('ast_1'), 'image/webp')

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
  })

  it('fails resume when the definition system policy changed', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const mutableDefinition: AgentDefinition = { ...definition, id: 'test.mutable' }
    const { harness, runs, store } = harnessWith({
      definitions: [mutableDefinition],
      providerGateways: gateway
    })
    const run = runRecord({
      id: 'arun_resume_system_changed',
      status: 'running',
      definitionId: mutableDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendHistory(store, run.id, hashCanonical('ast_1'))
    mutableDefinition.systemPolicy = 'changed'

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_SYSTEM_POLICY_CHANGED')
    expect(calls).toHaveLength(0)
  })

  it('resumes when the definition declares a new system policy version', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const mutableDefinition: AgentDefinition = {
      ...definition,
      id: 'test.mutable.version',
      systemPolicyVersion: '1.0.0'
    }
    const { harness, runs, store } = harnessWith({
      definitions: [mutableDefinition],
      providerGateways: gateway
    })
    const run = runRecord({
      id: 'arun_resume_system_version',
      status: 'running',
      definitionId: mutableDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    // 记录时的版本与 hash 对应旧提示词；显式升版本表示变更是兼容的。
    await appendHistory(store, run.id, hashCanonical('ast_1'), 'image/png', hashCanonical('sys'), '1.0.0')
    mutableDefinition.systemPolicy = 'changed'
    mutableDefinition.systemPolicyVersion = '2.0.0'

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.messages.find((message) => message.role === 'system')?.text).toBe('changed')
  })

  it('blocks resume when a durable event no longer matches the recorded request', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({ providerGateways: gateway })
    const run = runRecord({
      id: 'arun_resume_tampered',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendHistory(store, run.id, hashCanonical('ast_1'))
    const durable = events.get(run.id) ?? []
    const userEvent = durable.find((event) => event.kind === 'user.message')!
    ;(userEvent.payload as { message: { text: string } }).message.text = 'tampered'
    sealEventChain(durable)

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(calls).toHaveLength(0)
  })

  it('rejects resume when a durable event hash breaks the chain', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({ providerGateways: gateway })
    const run = runRecord({
      id: 'arun_chain_hash',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendHistory(store, run.id, hashCanonical('ast_1'))
    const assistant = (events.get(run.id) ?? []).find((event) => event.kind === 'assistant.message')!
    assistant.eventHash = 'f'.repeat(64)

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(calls).toHaveLength(0)
    const error = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_REPLAY_INVALID',
      retryable: false,
      details: { seq: 2 }
    })
    expect(error?.seq).toBe(4)
  })

  it('rejects resume when a middle event is missing from the chain', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({ providerGateways: gateway })
    const run = runRecord({
      id: 'arun_chain_gap',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendHistory(store, run.id, hashCanonical('ast_1'))
    ;(events.get(run.id) ?? []).splice(1, 1)

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(calls).toHaveLength(0)
    const error = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_REPLAY_INVALID',
      retryable: false,
      details: { seq: 3 }
    })
  })

  it('rejects resume of a tool workflow run whose chain is broken', async () => {
    const { harness, runs, store, events } = harnessWith()
    const run = runRecord({
      id: 'arun_chain_workflow',
      status: 'running',
      definitionId: 'test.workflow',
      provider: null
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, [
      {
        kind: 'tool.call.requested',
        payload: {
          kind: 'tool.call.requested',
          call: { id: 'wf_1', name: 'test.workflow.step', argumentsJson: '{}' }
        }
      },
      { kind: 'tool.result', payload: { kind: 'tool.result', callId: 'wf_1', result: { ok: true } } }
    ])
    const first = (events.get(run.id) ?? [])[0]!
    first.eventHash = 'f'.repeat(64)

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    const error = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_REPLAY_INVALID',
      retryable: false,
      details: { seq: 1 }
    })
  })
})

describe('checkpoint budget and watermark recovery', () => {
  function checkpointEvent(overrides: Record<string, unknown> = {}): EventBody {
    return {
      kind: 'checkpoint' as const,
      payload: {
        kind: 'checkpoint',
        checkpointId: 'cp_seed_1',
        stepIndex: 1,
        lastSeq: 0,
        lastHash: null,
        projection: null,
        baseHashes: {},
        budget: { steps: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
        snapshotRefHash: null,
        ...overrides
      }
    }
  }

  function gatewayOf(calls: ProviderChatInput[]): AgentProviderGateway {
    return {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
  }

  it('continues budget counters from the last checkpoint', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, runs, store, events } = harnessWith({ providerGateways: gatewayOf(calls) })
    const run = runRecord({
      id: 'arun_checkpoint_budget',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, [checkpointEvent()])

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(1)
    const checkpoints = (events.get(run.id) ?? []).filter((event) => event.kind === 'checkpoint')
    const last = checkpoints.at(-1)?.payload as { budget: { steps: number } }
    // 恢复后只再调用一次模型；计数从检查点继续，若被归零这里会是 1。
    expect(last.budget.steps).toBe(2)
  })

  it('fails resume when the checkpoint watermark is beyond the durable tail', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, runs, store, events } = harnessWith({ providerGateways: gatewayOf(calls) })
    const run = runRecord({
      id: 'arun_checkpoint_truncated',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, [checkpointEvent({ lastSeq: 5 })])

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(calls).toHaveLength(0)
    const error = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'CHECKPOINT_WATERMARK_AHEAD', checkpointSeq: 5, tail: 1 }
    })
  })

  it('fails resume when the checkpoint snapshot commitment differs from the run reference', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, runs, store, events } = harnessWith({ providerGateways: gatewayOf(calls) })
    const run = runRecord({
      id: 'arun_checkpoint_snapshot',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' },
      snapshotRef: { artifactId: 'a'.repeat(64), hash: 'a'.repeat(64) }
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, [checkpointEvent({ snapshotRefHash: 'b'.repeat(64) })])

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(calls).toHaveLength(0)
    const error = (events.get(run.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'CHECKPOINT_SNAPSHOT_MISMATCH' }
    })
  })
})

describe('resume compaction continuity', () => {
  const resumeDefinition: AgentDefinition = {
    ...definition,
    id: 'test.compactionResume',
    allowedTools: ['test.blob'],
    limits: { maxWallTimeMs: 60_000, contextBudgetTokens: 1050 }
  }

  function resumeBlobTool(): ToolHandle {
    return defineTool(
      {
        id: 'test.blob',
        version: '1.0.0',
        description: '大结果',
        inputSchema: z.object({ index: z.number() }),
        outputSchema: z.object({ blob: z.string() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 20_000,
        concurrency: 'safe'
      },
      async ({ index }) => ({ blob: (index >= 6 ? 'y' : 'x').repeat(index >= 6 ? 800 : 20) })
    )
  }

  function blobCalls(first: number, count: number): ProviderToolCall[] {
    return Array.from({ length: count }, (_, offset) => {
      const index = first + offset
      return { id: `c${index}`, name: 'test.blob', argumentsJson: JSON.stringify({ index }) }
    })
  }

  /** 重启前的部分事件：一步里产生了五条小工具结果，请求 hash 只覆盖该用户消息。 */
  function partialEvents(): EventBody[] {
    const contextHash = 'a'.repeat(64)
    const toolSchemaHash = hashCanonical([])
    const request = {
      connectionId: 'conn_1',
      modelId: 'm',
      maxTokens: 12_000,
      responseFormat: 'json' as const,
      systemHash: hashCanonical(resumeDefinition.systemPolicy),
      contextHash
    }
    const calls = blobCalls(1, 5)
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages([{ role: 'user', text: 'hi' }]),
      toolSchemaHash
    })
    return [
      {
        kind: 'checkpoint' as const,
        payload: {
          kind: 'checkpoint',
          checkpointId: 'cp_1_0',
          stepIndex: 1,
          lastSeq: 0,
          lastHash: null,
          projection: null,
          baseHashes: {},
          budget: { steps: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
          snapshotRefHash: null
        }
      },
      {
        kind: 'user.message' as const,
        payload: {
          kind: 'user.message',
          message: { text: 'hi', images: [] },
          source: 'input',
          contextHash
        }
      },
      {
        kind: 'assistant.message' as const,
        payload: {
          kind: 'assistant.message',
          text: '',
          toolCalls: calls,
          requestHash,
          toolSchemaHash,
          request
        }
      },
      ...calls.map((call) => ({
        kind: 'tool.result' as const,
        payload: {
          kind: 'tool.result' as const,
          callId: call.id,
          result: { ok: true, output: { blob: 'x'.repeat(20) } }
        }
      }))
    ]
  }

  it('compacts tool results recorded before the restart together with new ones', async () => {
    const providerCalls: ProviderChatInput[] = []
    const responses: ProviderChatResult[] = [
      { text: '', toolCalls: blobCalls(6, 4), usage: null, providerRequestId: null },
      { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    ]
    const gateway: AgentProviderGateway = {
      async chat(input) {
        providerCalls.push(input)
        const next = responses.shift()
        if (!next) throw new Error('no more mock responses')
        return next
      }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [resumeDefinition],
      toolGateway: { list: () => [resumeBlobTool()] },
      providerGateways: gateway
    })
    const run = runRecord({
      id: 'arun_resume_compaction',
      status: 'running',
      definitionId: resumeDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, partialEvents())

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)
    const durable = events.get(run.id) ?? []
    expect(durable.find((event) => event.kind === 'error')?.payload).toBeUndefined()
    expect(settled.status).toBe('completed')
    const compaction = durable.find((event) => event.kind === 'context.compacted')?.payload as
      | { fromSeq: number; toSeq: number; replacedCallIds: string[] }
      | undefined
    expect(compaction).toBeDefined()
    // 重启前的五条结果仍按原 seq 进入候选，与新结果一起参与同一份最近窗口。
    expect(compaction!.replacedCallIds).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'])
    const oldResults = durable.filter((event) => event.kind === 'tool.result').slice(0, 5)
    expect(compaction!.fromSeq).toBe(oldResults[0]!.seq)
    expect(compaction!.toSeq).toBe(oldResults[4]!.seq)

    const finalRequest = providerCalls.at(-1)!
    const toolMessages = finalRequest.messages.filter((message) => message.role === 'tool')
    expect(toolMessages.map((message) => message.toolCallId)).toEqual([
      'c1',
      'c2',
      'c3',
      'c4',
      'c5',
      'c6',
      'c7',
      'c8',
      'c9'
    ])
    expect(toolMessages.slice(0, 5).every((message) => message.text.includes('compacted'))).toBe(true)
    expect(toolMessages.slice(5).every((message) => message.text.includes('yyyy'))).toBe(true)
    // 压缩事件与恢复后请求的 hash 可复算：同一份折叠历史既用于记录也用于重放。
    expect(verifyReplay(durable, [])).toEqual({ ok: true })
  })
})

describe('session prefix hardening', () => {
  it('excludes a prior run that completed after the current run was created', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store } = harnessWith({ providerGateways: gateway })
    const prior = runRecord({
      id: 'arun_late_prior',
      sessionId: 'asess_prefix_late',
      status: 'completed',
      createdAt: 1000,
      finishedAt: 3000
    })
    const current = runRecord({
      id: 'arun_late_current',
      sessionId: 'asess_prefix_late',
      status: 'running',
      createdAt: 2000,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendChainedEvents(store, prior.id, [
      {
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: 'late prior', images: [] },
          source: 'input',
          contextHash: 'b'.repeat(64)
        }
      }
    ])

    await harness.resume(current.id)
    const settled = await harness.awaitTerminal(current.id)
    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.messages.some((message) => message.text === 'late prior')).toBe(false)
  })

  it('fails resume closed when a prior prefix run has a broken event chain', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({ providerGateways: gateway })
    const prior = runRecord({
      id: 'arun_tampered_prior',
      sessionId: 'asess_prefix_tampered',
      status: 'completed',
      createdAt: 1000,
      finishedAt: 1500
    })
    const current = runRecord({
      id: 'arun_tampered_current',
      sessionId: 'asess_prefix_tampered',
      status: 'running',
      createdAt: 2000,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendChainedEvents(store, prior.id, [
      {
        kind: 'user.message',
        payload: {
          kind: 'user.message',
          message: { text: 'prior turn', images: [] },
          source: 'input',
          contextHash: 'b'.repeat(64)
        }
      }
    ])
    const priorEvents = events.get(prior.id) ?? []
    priorEvents[0]!.eventHash = 'f'.repeat(64)

    await harness.resume(current.id)
    const settled = await harness.awaitTerminal(current.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(calls).toHaveLength(0)
    const error = (events.get(current.id) ?? []).find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { priorRunId: prior.id }
    })
  })

  it('excludes completed tool_workflow runs from the session prefix', async () => {
    const calls: ProviderChatInput[] = []
    const gateway: AgentProviderGateway = {
      async chat(input) {
        calls.push(input)
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store } = harnessWith({ providerGateways: gateway })
    const prior = runRecord({
      id: 'arun_workflow_prior',
      sessionId: 'asess_prefix_workflow',
      status: 'completed',
      createdAt: 1000,
      finishedAt: 1500,
      definitionId: 'test.workflow',
      provider: null
    })
    const current = runRecord({
      id: 'arun_workflow_current',
      sessionId: 'asess_prefix_workflow',
      status: 'running',
      createdAt: 2000,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(prior.id, prior)
    runs.set(current.id, current)
    await appendChainedEvents(store, prior.id, [
      {
        kind: 'tool.call.requested',
        payload: {
          kind: 'tool.call.requested',
          call: { id: 'wf_1', name: 'test.workflow.step', argumentsJson: '{}' }
        }
      },
      {
        kind: 'tool.result',
        payload: { kind: 'tool.result', callId: 'wf_1', result: { ok: true } }
      }
    ])

    await harness.resume(current.id)
    const settled = await harness.awaitTerminal(current.id)
    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(1)
    // 工作流前缀若被重建，它的工具结果会成为无主调用并让本 run 直接失败。
    expect(calls[0]!.messages.filter((message) => message.role === 'tool')).toHaveLength(0)
  })
})

describe('prepared tool call gate', () => {
  it('refuses to execute a forged prepared call outside the loop', async () => {
    let executions = 0
    const guarded = defineTool(
      {
        id: 'test.gate',
        version: '1.0.0',
        description: '门禁工具',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'workspace-write',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async (input) => {
        executions += 1
        return input
      }
    )
    const registry = createToolRegistry()
    registry.register(guarded)
    // 伪造调用没有经过 prepare，注册表无法把对象映射回真实工具，必须拒绝执行。
    const forged = {
      toolId: 'test.gate',
      toolVersion: '1.0.0',
      sideEffect: 'workspace-write' as const,
      approval: 'never' as const,
      proof: 'none' as const,
      scope: undefined,
      parsedInput: { value: 1 },
      inputHash: 'a'.repeat(64),
      schemaHash: 'b'.repeat(64)
    }
    const outcome = await registry.executePrepared(forged, {
      runId: 'arun_forged',
      callId: 'call_forged',
      signal: new AbortController().signal,
      clock: { now: () => 1000 },
      budget: { remainingContextTokens: 1024 }
    })
    expect(outcome).toEqual({ ok: false, code: 'TOOL_PREPARED_INVALID' })
    expect(executions).toBe(0)
  })

  it('keeps registry construction out of the package entry', () => {
    const source = readFileSync(fileURLToPath(new URL('../../index.ts', import.meta.url)), 'utf8')
    expect(source).not.toMatch(/createToolRegistry/)
    expect(source).not.toMatch(/executePrepared/)
    expect(Object.keys(packageEntry)).not.toContain('createToolRegistry')
    expect(Object.keys(packageEntry)).not.toContain('executePrepared')
  })
})

const coordinatorDefinition: CoordinatorAgentDefinition = {
  ...definition,
  id: 'test.coordinator',
  kind: 'coordinator',
  allowedTools: ['orchestration.dispatch'],
  orchestration: {
    name: 'test.coordinator',
    allowedChildDefinitionIds: ['test.model', 'test.large-child', 'test.skill', 'test.coordinator'],
    nodeQuotas: { agent: 2 },
    maxDepth: 2,
    maxNodes: 2,
    maxConcurrentReadOnly: 2
  },
  limits: {
    maxWallTimeMs: 60_000,
    tokenBudget: 100_000
  }
}

const strictCoordinatorDefinition: CoordinatorAgentDefinition = {
  ...coordinatorDefinition,
  childFailurePolicy: 'fail_workflow'
}

const degradedCoordinatorDefinition: CoordinatorAgentDefinition = {
  ...coordinatorDefinition,
  childFailurePolicy: 'continue_degraded'
}

const artifactCoordinatorDefinition: CoordinatorAgentDefinition = {
  ...coordinatorDefinition,
  id: 'test.artifact.coordinator',
  allowedTools: ['orchestration.dispatch', 'artifact.read']
}

const largeChildDefinition: AgentDefinition = {
  ...definition,
  id: 'test.large-child',
  outputSchema: z.object({ blob: z.string() }),
  proposalSchema: 'test-large-proposal/1',
  limits: { maxWallTimeMs: 60_000 }
}

const budgetCoordinatorDefinition: AgentDefinition = {
  ...coordinatorDefinition,
  limits: {
    maxWallTimeMs: 60_000,
    tokenBudget: 1
  }
}

const externalCoordinatorDefinition: AgentDefinition = {
  ...coordinatorDefinition,
  id: 'test.external.coordinator',
  orchestration: {
    name: 'test.external.coordinator',
    allowedChildDefinitionIds: ['test.model'],
    nodeQuotas: { external_agent: 1 },
    maxDepth: 2,
    maxNodes: 2,
    maxConcurrentReadOnly: 2
  }
}

const externalBudgetCoordinatorDefinition: AgentDefinition = {
  ...externalCoordinatorDefinition,
  id: 'test.external.budget',
  limits: {
    ...externalCoordinatorDefinition.limits,
    maxBudgetUsd: 0.5
  }
}

const recoveryCoordinatorDefinition: AgentDefinition = {
  ...coordinatorDefinition,
  id: 'test.recovery.coordinator',
  orchestration: {
    name: 'test.recovery.coordinator',
    allowedChildDefinitionIds: ['test.model'],
    nodeQuotas: { agent: 1, external_agent: 1 },
    maxDepth: 2,
    maxNodes: 2,
    maxConcurrentReadOnly: 2
  }
}

function externalRegistryOf(adapter: ExternalAgentAdapter): ExternalAgentRegistry {
  return {
    get(id) {
      if (id !== adapter.id) return null
      return { adapter, outputSchema: z.object({ ok: z.boolean() }), resultSchema: 'external-result/1' }
    }
  }
}

function blockingGateway(): AgentProviderGateway {
  return {
    async chat(input) {
      await new Promise<void>((_resolve, reject) => {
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

function orchestrationHarness(options: {
  definitions?: AgentDefinition[]
  providerGateways: AgentProviderGateway
  skillStore?: SkillStore
  externalAgents?: ExternalAgentRegistry
  artifacts?: ArtifactStore
}) {
  const { store, runs, events, approvals, proofs, invocations, childResults } = memoryStore()
  const statuses = new Map<string, AgentRunStatus[]>()
  const sink: EventSink = {
    async appendDurable(event) {
      await store.appendEvent(event)
    },
    appendLive() {},
    publishStatus(runId, status) {
      const list = statuses.get(runId) ?? []
      list.push(status)
      statuses.set(runId, list)
    }
  }
  const harness = createAgentHarness(
    deps({
      definitions: options.definitions ?? [definition, coordinatorDefinition],
      providerGateways: options.providerGateways,
      runStore: store,
      eventSink: sink,
      ...(options.skillStore ? { skillStore: options.skillStore } : {}),
      ...(options.externalAgents ? { externalAgents: options.externalAgents } : {}),
      ...(options.artifacts ? { artifacts: options.artifacts } : {})
    })
  )
  return { harness, store, runs, events, approvals, proofs, invocations, childResults, statuses }
}

async function startCoordinator(
  harness: AgentHarness,
  definitionId = 'test.coordinator'
): Promise<AgentRunRecord> {
  const parent = await harness.createRun({
    definitionId,
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 't1' },
    context: {},
    provider: { connectionId: 'conn_1', modelId: 'm' },
    idempotencyKey: `coord-${Math.random()}`
  })
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await harness.getRun(parent.id))?.status === 'running') return parent
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('coordinator did not start')
}

function childRequest(parentRunId: string, callId: string, overrides: Record<string, unknown> = {}) {
  return {
    parentRunId,
    definitionId: 'test.model',
    definitionVersion: '1.0.0',
    task: '分析',
    context: {},
    label: 'analyst',
    callId,
    signal: new AbortController().signal,
    ...overrides
  }
}

function dispatchArguments(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    nodeType: 'agent',
    definitionId: 'test.model',
    definitionVersion: '1.0.0',
    label: 'analyst',
    task: '分析',
    context: {},
    writesCandidate: false,
    ...overrides
  })
}

interface DispatchGatewayOptions {
  childText?: string
  childUsage?: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null }
  failChild?: boolean
}

function dispatchGateway(options: DispatchGatewayOptions = {}): AgentProviderGateway {
  let parentStep = 0
  return {
    async chat(input) {
      if (input.definitionId === 'test.model') {
        if (options.failChild) throw new AgentRuntimeError('AGENT_PROVIDER_FAILED')
        return {
          text: options.childText ?? '{"ok":true}',
          toolCalls: [],
          usage: options.childUsage ?? null,
          providerRequestId: null
        }
      }
      parentStep += 1
      if (parentStep === 1) {
        return {
          text: '',
          toolCalls: [
            { id: 'call_dispatch_1', name: 'orchestration.dispatch', argumentsJson: dispatchArguments() }
          ],
          usage: null,
          providerRequestId: null
        }
      }
      return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
    }
  }
}

function artifactDispatchGateway(input: { childText: string; artifactId: string }): AgentProviderGateway {
  let parentStep = 0
  return {
    async chat(chatInput) {
      if (chatInput.definitionId === largeChildDefinition.id) {
        return { text: input.childText, toolCalls: [], usage: null, providerRequestId: null }
      }
      parentStep += 1
      if (parentStep === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_large_child',
              name: 'orchestration.dispatch',
              argumentsJson: dispatchArguments({
                definitionId: largeChildDefinition.id
              })
            }
          ],
          usage: null,
          providerRequestId: null
        }
      }
      if (parentStep === 2) {
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
      if (parentStep === 3) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_read_child_result',
              name: 'artifact.read',
              argumentsJson: JSON.stringify({ artifactId: input.artifactId })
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

function externalDispatchGateway(): AgentProviderGateway {
  let parentStep = 0
  return {
    async chat() {
      parentStep += 1
      if (parentStep === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_external_1',
              name: 'orchestration.dispatch',
              argumentsJson: JSON.stringify({
                nodeType: 'external_agent',
                externalAgentId: 'codex',
                definitionId: 'external.codex',
                definitionVersion: '1.0.0',
                label: 'codex',
                task: '外部分析',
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

describe('child run orchestration', () => {
  it('rejects child creation when the parent run does not exist', async () => {
    const harness = createAgentHarness(deps())
    await expect(harness.createChildRun(childRequest('arun_missing', 'call_1'))).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_FOUND'
    })
  })

  it('renders declared workflow stages into context and narrows dispatch node types', async () => {
    const calls: ProviderChatInput[] = []
    const staged: CoordinatorAgentDefinition = {
      ...coordinatorDefinition,
      id: 'test.staged.coordinator',
      orchestration: {
        name: 'test.staged.coordinator',
        allowedChildDefinitionIds: ['test.model', 'test.large-child'],
        nodeQuotas: { agent: 2, validator: 1 },
        maxDepth: 2,
        maxNodes: 4,
        maxConcurrentReadOnly: 2,
        stages: [
          { definitionId: 'test.model', nodeType: 'agent', minCount: 2, maxCount: 2 },
          { definitionId: 'test.large-child', nodeType: 'validator', minCount: 1, maxCount: 1 }
        ]
      }
    }
    const { harness } = orchestrationHarness({
      definitions: [definition, largeChildDefinition, staged],
      providerGateways: {
        async chat(input) {
          calls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const run = await harness.createRun({
      definitionId: staged.id,
      definitionVersion: staged.version,
      scope: { kind: 'test', id: 't1' },
      context: {},
      provider: { connectionId: 'conn_1', modelId: 'm' },
      idempotencyKey: 'k-staged-context'
    })
    await harness.awaitTerminal(run.id)

    const user = calls[0]!.messages.find((message) => message.role === 'user')!
    expect(user.text).toContain('## workflow-stages')
    expect(user.text).toContain('test.model (agent): exactly 2')
    expect(user.text).toContain('test.large-child (validator): exactly 1')
    const dispatch = calls[0]!.tools.find((tool) => tool.name === 'orchestration.dispatch')!
    const nodeType = (
      dispatch.parametersJson as {
        properties: { nodeType: { enum: string[] } }
      }
    ).properties.nodeType
    expect(nodeType.enum).toEqual(['agent', 'validator'])
  })

  it('rejects child definitions that declare orchestration', async () => {
    const { harness } = orchestrationHarness({
      definitions: [definition, coordinatorDefinition],
      providerGateways: blockingGateway()
    })
    const parent = await startCoordinator(harness)
    await expect(
      harness.createChildRun(
        childRequest(parent.id, 'call_1', {
          definitionId: 'test.coordinator',
          definitionVersion: '1.0.0'
        })
      )
    ).rejects.toMatchObject({ code: 'AGENT_CHILD_MUST_NOT_ORCHESTRATE' })
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
  })

  it('rejects child definitions outside the coordinator allowlist', async () => {
    const outsider: AgentDefinition = { ...definition, id: 'test.outsider' }
    const { harness } = orchestrationHarness({
      definitions: [definition, coordinatorDefinition, outsider],
      providerGateways: blockingGateway()
    })
    const parent = await startCoordinator(harness)
    await expect(
      harness.createChildRun(childRequest(parent.id, 'call_1', { definitionId: outsider.id }))
    ).rejects.toMatchObject({
      code: 'AGENT_CHILD_DEFINITION_NOT_ALLOWED',
      details: { parentDefinitionId: coordinatorDefinition.id, definitionId: outsider.id }
    })
    const declared = await harness.createChildRun(childRequest(parent.id, 'call_2'))
    expect(declared.created).toBe(true)
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
    await harness.awaitTerminal(declared.runId)
  })

  it('rejects child creation under a parent without orchestration', async () => {
    const { harness, runs } = orchestrationHarness({ providerGateways: blockingGateway() })
    const root = runRecord({
      id: 'arun_plain',
      status: 'running',
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(root.id, root)
    await expect(harness.createChildRun(childRequest(root.id, 'call_1'))).rejects.toMatchObject({
      code: 'AGENT_MODE_MISMATCH',
      details: { reason: 'PARENT_NOT_ORCHESTRATING' }
    })
  })

  it('creates a child run linked to its parent while the coordinator is running', async () => {
    const { harness, store } = orchestrationHarness({ providerGateways: blockingGateway() })
    const parent = await startCoordinator(harness)
    const child = await harness.createChildRun(
      childRequest(parent.id, 'call_1', { task: '分析', label: 'analyst' })
    )
    const record = await store.getRun(child.runId)
    expect(record?.parentRunId).toBe(parent.id)
    expect(record?.depth).toBe(1)
    expect(record?.parentSessionId).toBe(parent.sessionId)
    expect(record?.sessionId).not.toBe(parent.sessionId)
    expect(record?.workflowName).toBe('test.coordinator')
    expect(record?.provider).toEqual(parent.provider)
    expect((await store.findByIdempotencyKey(`child:${parent.id}:call_1`))?.id).toBe(child.runId)
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
  })

  it('returns the same child run for a repeated dispatch call', async () => {
    const { harness, store } = orchestrationHarness({ providerGateways: blockingGateway() })
    const parent = await startCoordinator(harness)
    const first = await harness.createChildRun(childRequest(parent.id, 'call_1'))
    const repeated = await harness.createChildRun(childRequest(parent.id, 'call_1'))
    expect(first.created).toBe(true)
    expect(repeated.created).toBe(false)
    expect(repeated.runId).toBe(first.runId)
    expect(await store.listChildRuns(parent.id)).toHaveLength(1)
    const other = await harness.createChildRun(childRequest(parent.id, 'call_2'))
    expect(other.runId).not.toBe(first.runId)
    expect(await store.listChildRuns(parent.id)).toHaveLength(2)
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
    await harness.awaitTerminal(first.runId)
    await harness.awaitTerminal(other.runId)
  })

  it('cascade-interrupts active children when the parent is interrupted', async () => {
    const { harness } = orchestrationHarness({ providerGateways: blockingGateway() })
    const parent = await startCoordinator(harness)
    const child = await harness.createChildRun(
      childRequest(parent.id, 'call_1', { task: 'long task', label: 'child' })
    )
    await harness.interrupt(parent.id)
    const settledChild = await harness.awaitTerminal(child.runId)
    expect(settledChild.status).toBe('cancelled')
    const settledParent = await harness.awaitTerminal(parent.id)
    expect(settledParent.status).toBe('cancelled')
  })

  it('enters waiting_child while a child is active and returns to running when it settles', async () => {
    let releaseChild: () => void = () => undefined
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve
    })
    let parentStep = 0
    const gateway: AgentProviderGateway = {
      async chat(input) {
        if (input.definitionId === 'test.model') {
          await childGate
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
        parentStep += 1
        if (parentStep === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'call_dispatch_1', name: 'orchestration.dispatch', argumentsJson: dispatchArguments() }
            ],
            usage: null,
            providerRequestId: null
          }
        }
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, statuses, store } = orchestrationHarness({
      definitions: [definition, strictCoordinatorDefinition],
      providerGateways: gateway
    })
    const parent = await harness.createRun({
      ...modelInput,
      definitionId: 'test.coordinator',
      idempotencyKey: 'k-waiting-child'
    })
    await waitForStatus(harness, parent.id, 'waiting_child')
    const children = await store.listChildRuns(parent.id)
    expect(children).toHaveLength(1)
    releaseChild()
    const settled = await harness.awaitTerminal(parent.id)
    expect(settled.status).toBe('completed')
    const sequence = statuses.get(parent.id) ?? []
    const waitingIndex = sequence.indexOf('waiting_child')
    expect(waitingIndex).toBeGreaterThan(0)
    expect(sequence.slice(0, waitingIndex)).toContain('running')
    expect(sequence.slice(waitingIndex + 1)).toContain('running')
  })

  it('names a root coordinator run after its workflow', async () => {
    const { harness } = orchestrationHarness({ providerGateways: blockingGateway() })
    const parent = await startCoordinator(harness)
    expect((await harness.getRun(parent.id))?.workflowName).toBe('test.coordinator')
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
  })

  it('keeps the parent waiting_child when a sibling registers while the previous child settles', async () => {
    const base = memoryStore()
    const statuses = new Map<string, AgentRunStatus[]>()
    const sink: EventSink = {
      async appendDurable(event) {
        await base.store.appendEvent(event)
      },
      appendLive() {},
      publishStatus(runId, status) {
        const list = statuses.get(runId) ?? []
        list.push(status)
        statuses.set(runId, list)
      }
    }
    let parentId = ''
    let pauseParentRunning = false
    let reachedWindow: () => void = () => undefined
    const windowReached = new Promise<void>((resolve) => {
      reachedWindow = resolve
    })
    let releaseWindow: () => void = () => undefined
    const windowGate = new Promise<void>((resolve) => {
      releaseWindow = resolve
    })
    const store: AgentRunStore = {
      ...base.store,
      async updateRun(id, patch) {
        if (pauseParentRunning && id === parentId && patch.status === 'running') {
          pauseParentRunning = false
          reachedWindow()
          await windowGate
        }
        return base.store.updateRun(id, patch)
      }
    }
    let childChats = 0
    let releaseA: () => void = () => undefined
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    let signalChildAStarted: () => void = () => undefined
    const childAStarted = new Promise<void>((resolve) => {
      signalChildAStarted = resolve
    })
    let releaseB: () => void = () => undefined
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    let signalChildBStarted: () => void = () => undefined
    const childBStarted = new Promise<void>((resolve) => {
      signalChildBStarted = resolve
    })
    const gateway: AgentProviderGateway = {
      async chat(input) {
        if (input.definitionId === 'test.model') {
          childChats += 1
          if (childChats === 1) {
            signalChildAStarted()
            await gateA
          } else {
            signalChildBStarted()
            await gateB
          }
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
        await new Promise<void>((_resolve, reject) => {
          if (input.signal.aborted) {
            reject(new Error('aborted'))
            return
          }
          input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        throw new Error('unreachable')
      }
    }
    const harness = createAgentHarness(
      deps({
        definitions: [definition, coordinatorDefinition],
        providerGateways: gateway,
        runStore: store,
        eventSink: sink
      })
    )
    const parent = await startCoordinator(harness)
    parentId = parent.id
    const childA = await harness.createChildRun(childRequest(parent.id, 'call_a'))
    await childAStarted
    pauseParentRunning = true
    releaseA()
    await windowReached
    const pendingB = harness.createChildRun(childRequest(parent.id, 'call_b'))
    await waitFor(async () => (await base.store.listChildRuns(parent.id)).length === 2)
    releaseWindow()
    const childB = await pendingB
    await childBStarted
    expect((await harness.getRun(parent.id))?.status).toBe('waiting_child')
    expect(statuses.get(parent.id)?.at(-1)).toBe('waiting_child')
    releaseB()
    await harness.awaitTerminal(childB.runId)
    await waitForStatus(harness, parent.id, 'running')
    expect(statuses.get(parent.id)?.at(-1)).toBe('running')
    await harness.awaitTerminal(childA.runId)
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
  })

  it('cancels a half-created child and unwedges the parent when registration fails', async () => {
    const base = memoryStore()
    const sink: EventSink = {
      async appendDurable(event) {
        await base.store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    let parentId = ''
    let armFailure = true
    let failNextParentRead = false
    const store: AgentRunStore = {
      ...base.store,
      async getRun(id) {
        if (failNextParentRead && id === parentId) {
          failNextParentRead = false
          throw new Error('parent read failed')
        }
        return base.store.getRun(id)
      },
      async updateRun(id, patch) {
        await base.store.updateRun(id, patch)
        if (armFailure && id === parentId && patch.status === 'waiting_child') {
          armFailure = false
          failNextParentRead = true
        }
      }
    }
    const gateway: AgentProviderGateway = {
      async chat(input) {
        if (input.definitionId === 'test.model') {
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
        await new Promise<void>((_resolve, reject) => {
          if (input.signal.aborted) {
            reject(new Error('aborted'))
            return
          }
          input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        throw new Error('unreachable')
      }
    }
    const harness = createAgentHarness(
      deps({
        definitions: [definition, coordinatorDefinition],
        providerGateways: gateway,
        runStore: store,
        eventSink: sink
      })
    )
    const parent = await startCoordinator(harness)
    parentId = parent.id
    await expect(harness.createChildRun(childRequest(parent.id, 'call_fail'))).rejects.toThrow(
      'parent read failed'
    )
    const failed = await base.store.listChildRuns(parent.id)
    expect(failed).toHaveLength(1)
    expect(failed[0]?.status).toBe('cancelled')
    expect((await harness.getRun(parent.id))?.status).toBe('running')
    // 活跃集合已清空：后续子 run 收敛后父 run 必须能回到 running，而不是停在等待态。
    const healthy = await harness.createChildRun(childRequest(parent.id, 'call_ok'))
    expect((await harness.awaitTerminal(healthy.runId)).status).toBe('completed')
    await waitForStatus(harness, parent.id, 'running')
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
  })

  it('does not append a second child result when the same call id retries the dispatch', async () => {
    let parentStep = 0
    const gateway: AgentProviderGateway = {
      async chat(input) {
        if (input.definitionId === 'test.model') {
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
        parentStep += 1
        if (parentStep <= 2) {
          return {
            text: '',
            toolCalls: [
              { id: 'call_retry', name: 'orchestration.dispatch', argumentsJson: dispatchArguments() }
            ],
            usage: null,
            providerRequestId: null
          }
        }
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, store, events, childResults } = orchestrationHarness({
      definitions: [definition, coordinatorDefinition],
      providerGateways: gateway
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.coordinator',
      idempotencyKey: 'k-dispatch-retry'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const children = await store.listChildRuns(run.id)
    expect(children).toHaveLength(1)
    expect(childResults).toHaveLength(1)
    expect(toolResults(events, run.id)).toMatchObject([
      { ok: true, output: { childRunId: children[0]!.id, status: 'pending' } },
      { ok: true, output: { childRunId: children[0]!.id, status: 'pending' } }
    ])
  })

  it('cancels a child created after its parent was cancelled', async () => {
    let release: () => void = () => undefined
    const stubbornGateway: AgentProviderGateway = {
      async chat(input) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        if (input.signal.aborted) throw new Error('aborted')
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, store, events } = orchestrationHarness({ providerGateways: stubbornGateway })
    const parent = await startCoordinator(harness)
    await harness.interrupt(parent.id)
    const child = await harness.createChildRun(childRequest(parent.id, 'call_late'))
    expect((await store.getRun(child.runId))?.status).toBe('cancelled')
    expect(events.get(child.runId) ?? []).toHaveLength(0)
    release()
    const settled = await harness.awaitTerminal(parent.id)
    expect(settled.status).toBe('cancelled')
  })

  it('rejects child creation once the parent is terminal', async () => {
    const { harness } = orchestrationHarness({ providerGateways: blockingGateway() })
    const parent = await startCoordinator(harness)
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
    await expect(harness.createChildRun(childRequest(parent.id, 'call_late'))).rejects.toMatchObject({
      code: 'AGENT_RUN_NOT_ACTIVE'
    })
  })

  it('runs dispatch through the registered tool and records the child result', async () => {
    const { harness, store, events, childResults } = orchestrationHarness({
      definitions: [definition, coordinatorDefinition],
      providerGateways: dispatchGateway()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.coordinator',
      idempotencyKey: 'k-dispatch-tool'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(settled.output).toMatchObject({ kind: 'proposal', payload: { ok: true } })
    const children = await store.listChildRuns(run.id)
    expect(children).toHaveLength(1)
    const child = children[0]!
    expect(child.output).toMatchObject({ kind: 'child_result', payload: { ok: true } })
    const childEvents = events.get(child.id) ?? []
    expect(childEvents.some((event) => event.kind === 'child.result')).toBe(true)
    expect(childEvents.some((event) => event.kind === 'proposal')).toBe(false)
    expect(childResults).toHaveLength(1)
    expect(childResults[0]).toMatchObject({
      workflowRunId: run.id,
      childRunId: child.id,
      definitionId: 'test.model',
      resultSchema: 'test-proposal/1',
      resultHash: hashCanonical({ ok: true }),
      payload: { ok: true },
      novelty: 'new'
    })
    expect(childResults[0]!.id.startsWith('agentChildResult_')).toBe(true)
    expect(toolResults(events, run.id)).toMatchObject([
      { ok: true, output: { childRunId: child.id, status: 'pending' } }
    ])
    expect(childNoticeEvent(events, run.id)?.payload).toMatchObject({
      childCallIds: ['call_dispatch_1']
    })
  })

  it('lets the parent read an oversized child result through artifact.read', async () => {
    const output = { blob: 'x'.repeat(33_000) }
    const childText = JSON.stringify(output)
    const artifactId = sha256Hex(Buffer.from(childText, 'utf8'))
    const stored = new Map<string, { mediaType: string; bytes: Uint8Array; grants: Set<string> }>()
    const artifacts: ArtifactStore = {
      async put(record) {
        const id = sha256Hex(record.bytes)
        const existing = stored.get(id)
        stored.set(id, {
          mediaType: existing?.mediaType ?? record.mediaType,
          bytes: existing?.bytes ?? record.bytes,
          grants: new Set([...(existing?.grants ?? []), record.runId, ...(record.grantRunIds ?? [])])
        })
        return { artifactId: id, hash: id }
      },
      async get(id, runId) {
        const entry = stored.get(id)
        if (!entry?.grants.has(runId)) return null
        return { mediaType: entry.mediaType, bytes: entry.bytes }
      }
    }
    const { harness, events, childResults } = orchestrationHarness({
      definitions: [largeChildDefinition, artifactCoordinatorDefinition],
      providerGateways: artifactDispatchGateway({ childText, artifactId }),
      artifacts
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: artifactCoordinatorDefinition.id,
      idempotencyKey: 'k-artifact-child-result'
    })

    const settled = await harness.awaitTerminal(run.id)

    expect(settled.status).toBe('completed')
    expect(toolResults(events, run.id)).toMatchObject([
      { ok: true, output: { status: 'pending' } },
      {
        ok: true,
        output: {
          mediaType: 'application/json',
          text: childText
        }
      }
    ])
    expect(childResults[0]?.payload).toMatchObject({ truncated: true, artifactId })
    expect(JSON.stringify(childNoticeEvent(events, run.id)?.payload)).toContain(`artifact=${artifactId}`)
  })

  it('bridges an external_agent dispatch without persisting a child run or child result', async () => {
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        return { externalRunId: 'xrun_harness' }
      },
      async awaitTerminal() {
        return { status: 'completed', output: { ok: true }, costUsd: 0.1, durationMs: 5 }
      },
      async interrupt() {
        throw new Error('a completed external run must not be interrupted')
      }
    }
    const externalAgents: ExternalAgentRegistry = {
      get(id) {
        if (id !== 'codex') return null
        return { adapter, outputSchema: z.object({ ok: z.boolean() }), resultSchema: 'external-result/1' }
      }
    }
    const { harness, store, events, childResults } = orchestrationHarness({
      definitions: [definition, externalCoordinatorDefinition],
      providerGateways: externalDispatchGateway(),
      externalAgents
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.external.coordinator',
      idempotencyKey: 'k-external-agent'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    // 外部 run 没有 agent_runs 行：既不产生子 run，也不写 child result。
    expect(await store.listChildRuns(run.id)).toHaveLength(0)
    expect(childResults).toHaveLength(0)
    const durable = events.get(run.id) ?? []
    expect(durable.some((event) => event.kind === 'child.result')).toBe(false)
    const summaries = durable.filter((event) => event.kind === 'external_agent.summary')
    expect(summaries).toHaveLength(1)
    expect(summaries[0]?.payload).toEqual({
      kind: 'external_agent.summary',
      summary: {
        externalRunId: 'xrun_harness',
        status: 'completed',
        outputHash: hashCanonical({ ok: true }),
        costUsd: 0.1,
        durationMs: 5,
        audit: 'summary_only'
      }
    })
    expect(toolResults(events, run.id)).toMatchObject([
      {
        ok: true,
        output: {
          childRunId: 'xrun_harness',
          status: 'completed',
          resultSchema: 'external-result/1',
          novelty: 'new'
        }
      }
    ])
  })

  it('charges external cost into the workflow rolloutBudget', async () => {
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        return { externalRunId: 'xrun_budget' }
      },
      async awaitTerminal() {
        return { status: 'completed', output: { ok: true }, costUsd: 1, durationMs: 5 }
      },
      async interrupt() {}
    }
    const { harness, events } = orchestrationHarness({
      definitions: [definition, externalBudgetCoordinatorDefinition],
      providerGateways: externalDispatchGateway(),
      externalAgents: externalRegistryOf(adapter)
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.external.budget',
      idempotencyKey: 'k-external-budget'
    })
    const settled = await harness.awaitTerminal(run.id)
    // 外部成本记入共享账本后，下一个记账边界中止 run。
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_BUDGET_ROLLOUT_BUDGET')
    expect(settled.output).toBeNull()
    expect((events.get(run.id) ?? []).some((event) => event.kind === 'budget.exhausted')).toBe(true)
    expect((events.get(run.id) ?? []).some((event) => event.kind === 'external_agent.summary')).toBe(true)
  })

  it('charges external cost when the output is not serializable', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        return { externalRunId: 'xrun_cyclic' }
      },
      async awaitTerminal() {
        return { status: 'completed', output: cyclic, costUsd: 1, durationMs: 5 }
      },
      async interrupt() {}
    }
    const externalAgents: ExternalAgentRegistry = {
      get(id) {
        if (id !== 'codex') return null
        return { adapter, outputSchema: z.unknown(), resultSchema: 'external-result/1' }
      }
    }
    const { harness, events } = orchestrationHarness({
      definitions: [definition, externalBudgetCoordinatorDefinition],
      providerGateways: externalDispatchGateway(),
      externalAgents
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.external.budget',
      idempotencyKey: 'k-external-cyclic-budget'
    })
    const settled = await harness.awaitTerminal(run.id)

    // 摘要照常计费：即便输出不能序列化，成本也必须耗尽预算并中止 run。
    expect(settled).toMatchObject({ status: 'failed', errorCode: 'AGENT_BUDGET_ROLLOUT_BUDGET' })
    expect(settled.output).toBeNull()
    const summaries = (events.get(run.id) ?? []).filter((event) => event.kind === 'external_agent.summary')
    expect(summaries).toHaveLength(1)
    expect(summaries[0]?.payload).toEqual({
      kind: 'external_agent.summary',
      summary: {
        externalRunId: 'xrun_cyclic',
        status: 'failed',
        outputHash: null,
        costUsd: 1,
        durationMs: 5,
        audit: 'summary_only'
      }
    })
  })

  it('rebuilds external novelty from durable summaries on resume', async () => {
    let steps = 0
    const gateway: AgentProviderGateway = {
      async chat() {
        steps += 1
        if (steps === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'call_seed_external',
                name: 'orchestration.dispatch',
                argumentsJson: JSON.stringify({
                  nodeType: 'external_agent',
                  externalAgentId: 'codex',
                  definitionId: 'external.codex',
                  definitionVersion: '1.0.0',
                  label: 'codex',
                  task: '外部分析',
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
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        return { externalRunId: 'xrun_seeded' }
      },
      async awaitTerminal() {
        return { status: 'completed', output: { ok: true }, costUsd: null, durationMs: 2 }
      },
      async interrupt() {}
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [definition, externalCoordinatorDefinition],
      providerGateways: gateway,
      externalAgents: externalRegistryOf(adapter)
    })
    const parent = runRecord({
      id: 'arun_external_history',
      status: 'running',
      definitionId: externalCoordinatorDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(parent.id, parent)
    await appendChainedEvents(store, parent.id, [
      {
        kind: 'external_agent.summary',
        payload: {
          kind: 'external_agent.summary',
          summary: {
            externalRunId: 'xrun_prior',
            status: 'completed',
            outputHash: hashCanonical({ ok: true }),
            costUsd: null,
            durationMs: 2
          }
        }
      }
    ])

    await harness.resume(parent.id)
    const settled = await harness.awaitTerminal(parent.id)

    expect(settled.status).toBe('completed')
    expect(steps).toBe(2)
    const result = (events.get(parent.id) ?? []).find(
      (event) =>
        event.kind === 'tool.result' && (event.payload as { callId?: string }).callId === 'call_seed_external'
    )
    expect(result?.payload).toMatchObject({ result: { ok: true, output: { novelty: 'duplicate' } } })
    await harness.close()
  })

  it('blocks the proposal when a child failed under fail_workflow', async () => {
    const { harness, store, events } = orchestrationHarness({
      definitions: [definition, strictCoordinatorDefinition],
      providerGateways: dispatchGateway({ failChild: true })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.coordinator',
      idempotencyKey: 'k-fail-workflow'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_CHILD_FAILED')
    expect(settled.output).toBeNull()
    const children = await store.listChildRuns(run.id)
    expect(children.map((child) => child.status)).toEqual(['failed'])
    const durable = events.get(run.id) ?? []
    expect(durable.some((event) => event.kind === 'proposal')).toBe(false)
    const error = durable.find((event) => event.kind === 'error')
    expect(error?.payload).toMatchObject({
      kind: 'error',
      code: 'AGENT_CHILD_FAILED',
      retryable: false,
      details: {
        children: [{ runId: children[0]!.id, status: 'failed', errorCode: 'AGENT_PROVIDER_FAILED' }]
      }
    })
  })

  it('continues degraded and carries degradedBy into the proposal payload', async () => {
    const { harness, store, events } = orchestrationHarness({
      definitions: [definition, degradedCoordinatorDefinition],
      providerGateways: dispatchGateway({ failChild: true })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.coordinator',
      idempotencyKey: 'k-continue-degraded'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const child = (await store.listChildRuns(run.id))[0]!
    expect(settled.output).toMatchObject({
      kind: 'proposal',
      degradedBy: [child.id],
      payload: { ok: true, degradedBy: [child.id] }
    })
    const proposal = (events.get(run.id) ?? []).find((event) => event.kind === 'proposal')
    expect(proposal?.payload).toMatchObject({
      kind: 'proposal',
      payload: { ok: true, degradedBy: [child.id] },
      proposalHash: hashCanonical({ ok: true, degradedBy: [child.id] })
    })
  })

  it('propagates rolloutBudget exhaustion from a child into a degraded coordinator output', async () => {
    const { harness, events } = orchestrationHarness({
      definitions: [definition, budgetCoordinatorDefinition],
      providerGateways: dispatchGateway({
        childUsage: { inputTokens: 1, outputTokens: 1, costUsd: null }
      })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.coordinator',
      idempotencyKey: 'k-shared-budget'
    })
    const settled = await harness.awaitTerminal(run.id)
    // 子任务耗尽共享账本后，协调者在下一个记账边界中止 run。
    expect(settled).toMatchObject({ status: 'failed', errorCode: 'AGENT_BUDGET_ROLLOUT_BUDGET' })
    expect((events.get(run.id) ?? []).some((event) => event.kind === 'budget.exhausted')).toBe(true)
  })
})

const skillManifest = {
  schemaVersion: 'skill-manifest/1',
  id: 'layer-helper',
  version: '1.0.0',
  title: '图层助手',
  instructions: 'instructions.md',
  references: ['references/roles.md'],
  resources: [],
  allowedTools: ['layer.read', 'skill.read_reference', 'skill.read_instructions'],
  limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
}

const skillFiles: SkillFile[] = [
  { path: 'instructions.md', text: '# 图层助手\n按角色判断图层归属。', bytes: null },
  { path: 'references/roles.md', text: 'roles', bytes: null }
]

function skillStoreOf(
  options: {
    manifest?: unknown
    missing?: boolean
    fail?: boolean
    instructions?: string
    extraPath?: string
  } = {}
): SkillStore {
  const files = [
    ...(options.instructions === undefined
      ? skillFiles
      : skillFiles.map((file) =>
          file.path === 'instructions.md' ? { ...file, text: options.instructions! } : file
        )),
    ...(options.extraPath === undefined
      ? []
      : [{ path: options.extraPath, text: 'extra', bytes: null } satisfies SkillFile])
  ]
  return {
    async readManifest() {
      if (options.fail === true) throw new Error('skill store unavailable')
      if (options.missing === true) return null
      return { manifest: options.manifest ?? skillManifest, files }
    },
    async listVersions() {
      return ['1.0.0']
    }
  }
}

/** 每次读取按顺序返回一份新内容：模拟绑定时与循环开始时磁盘内容不同。 */
function scriptedSkillStore(texts: string[]): {
  store: SkillStore
  markPendingCalls: Array<{ id: string; version: string; hash: string }>
} {
  let reads = 0
  const markPendingCalls: Array<{ id: string; version: string; hash: string }> = []
  return {
    markPendingCalls,
    store: {
      async readManifest() {
        const text = texts[Math.min(reads, texts.length - 1)]!
        reads += 1
        return {
          manifest: skillManifest,
          files: skillFiles.map((file) => (file.path === 'instructions.md' ? { ...file, text } : file))
        }
      },
      async listVersions() {
        return ['1.0.0']
      },
      async markPending(id, version, hash) {
        markPendingCalls.push({ id, version, hash })
      }
    }
  }
}

interface FakeApproval {
  hash: string
  status: 'active' | 'pending_reapproval'
}

const approvalKey = 'layer-helper@1.0.0'

/** 带内存审批账本的来源：与真实磁盘 store 相同，运行需要绑定与账本同时有效。 */
function approvalSkillStore(initialApproval: FakeApproval | null = null): {
  store: SkillStore
  approvals: Map<string, FakeApproval>
  markPendingCalls: Array<{ id: string; version: string; hash: string }>
} {
  const approvals = new Map<string, FakeApproval>()
  if (initialApproval) approvals.set(approvalKey, initialApproval)
  const markPendingCalls: Array<{ id: string; version: string; hash: string }> = []
  return {
    approvals,
    markPendingCalls,
    store: {
      ...skillStoreOf(),
      async readApproval() {
        return approvals.get(approvalKey) ?? null
      },
      async activate(_ref, hash) {
        approvals.set(approvalKey, { hash, status: 'active' })
      },
      async markPending(id, version, hash) {
        markPendingCalls.push({ id, version, hash })
        approvals.set(approvalKey, { hash, status: 'pending_reapproval' })
      }
    }
  }
}

const skillRef = { id: 'layer-helper', version: '1.0.0' }

function skillDefinitionOf(overrides: Partial<SingleAgentDefinition> = {}): SingleAgentDefinition {
  return {
    ...definition,
    id: 'test.skill',
    allowedTools: ['layer.read'],
    skills: [skillRef],
    limits: { maxWallTimeMs: 60_000 },
    ...overrides
  }
}

function chatGateway(
  respond: (turn: number) => { text: string; toolCalls: ProviderToolCall[] },
  calls: ProviderChatInput[] = []
): AgentProviderGateway {
  let turn = 0
  return {
    async chat(input) {
      calls.push(input)
      turn += 1
      return { ...respond(turn), usage: null, providerRequestId: null }
    }
  }
}

const readReferenceCall: ProviderToolCall = {
  id: 'call_read',
  name: 'skill.read_reference',
  argumentsJson: JSON.stringify({ skillId: 'layer-helper', path: 'references/roles.md' })
}

describe('skill loading and reference tool', () => {
  it('loads bound skills into the user context and audits the load', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [skillDefinitionOf()],
      providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls),
      skillStore: skillStoreOf()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-context'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const durable = events.get(run.id) ?? []
    const loads = durable.filter((event) => event.kind === 'skill.loaded')
    expect(loads).toHaveLength(1)
    const payload = loads[0]!.payload as {
      skills: Array<{ id: string; version: string; hash: string; status: string }>
      rejected: unknown[]
    }
    expect(payload.skills).toEqual([
      {
        id: 'layer-helper',
        version: '1.0.0',
        hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        status: 'active'
      }
    ])
    expect(payload.rejected).toEqual([])
    const kinds = durable.map((event) => event.kind)
    expect(kinds.indexOf('skill.loaded')).toBeLessThan(kinds.indexOf('user.message'))

    const system = calls[0]!.messages.find((message) => message.role === 'system')!
    expect(system.text).toBe('sys')
    expect(system.text).not.toContain('按角色判断图层归属')
    const user = calls[0]!.messages.find((message) => message.role === 'user')!
    expect(user.text).toContain('# 图层助手')
    expect(user.text).toContain('使用 skill.read_instructions 读取指令正文')
    expect(user.text).not.toContain('按角色判断图层归属')
  })

  it('audits undeclared skill files without exposing their content', async () => {
    const { harness, events } = harnessWith({
      definitions: [skillDefinitionOf()],
      skillStore: skillStoreOf({ extraPath: 'references/extra.md' })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-ignored'
    })
    expect((await harness.awaitTerminal(run.id)).status).toBe('completed')
    const payload = (events.get(run.id) ?? []).find((event) => event.kind === 'skill.loaded')!.payload as {
      ignored: Array<{ id: string; version: string; path: string }>
    }
    expect(payload.ignored).toEqual([{ id: 'layer-helper', version: '1.0.0', path: 'references/extra.md' }])
  })

  it('records a binding for every active skill at run creation', async () => {
    const { harness, skillBindings } = harnessWith({
      definitions: [skillDefinitionOf()],
      skillStore: skillStoreOf()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-binding'
    })
    expect(skillBindings).toHaveLength(1)
    expect(skillBindings[0]).toMatchObject({
      runId: run.id,
      skillId: 'layer-helper',
      skillVersion: '1.0.0',
      skillHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      status: 'active',
      createdAt: 1000
    })
    expect(skillBindings[0]!.id).toMatch(/^skillBinding_/)
    expect((await harness.awaitTerminal(run.id)).status).toBe('completed')
  })

  it('creates a run with skill refs even when no skill store is configured', async () => {
    const { harness, events, skillBindings } = harnessWith({
      definitions: [skillDefinitionOf()]
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-store-missing'
    })
    expect(skillBindings).toEqual([])
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const payload = (events.get(run.id) ?? []).find((event) => event.kind === 'skill.loaded')!.payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toEqual([{ id: 'layer-helper', version: '1.0.0', reason: 'SKILL_INVALID' }])
  })

  it('rejects a tool-bearing skill when the definition allows no tools', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [skillDefinitionOf({ allowedTools: [] })],
      providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls),
      skillStore: skillStoreOf()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-excluded'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const payload = (events.get(run.id) ?? []).find((event) => event.kind === 'skill.loaded')!.payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toEqual([
      expect.objectContaining({ id: 'layer-helper', reason: 'SKILL_TOOL_NOT_ALLOWED' })
    ])
    const user = calls[0]!.messages.find((message) => message.role === 'user')!
    expect(user.text).not.toContain('按角色判断图层归属')
  })

  it('registers read_reference when allowed and serves declared references', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [skillDefinitionOf({ allowedTools: ['layer.read', 'skill.read_reference'] })],
      providerGateways: chatGateway(
        (turn) =>
          turn === 1 ? { text: '', toolCalls: [readReferenceCall] } : { text: '{"ok":true}', toolCalls: [] },
        calls
      ),
      skillStore: skillStoreOf()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-read'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(calls[0]!.tools.map((tool) => tool.name)).toContain('skill.read_reference')
    expect(toolResults(events, run.id)).toEqual([
      { ok: true, output: { text: 'roles', truncated: false, bytes: 5 } }
    ])
  })

  it('does not expose read_reference without the definition whitelist', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [skillDefinitionOf()],
      providerGateways: chatGateway(
        (turn) =>
          turn === 1 ? { text: '', toolCalls: [readReferenceCall] } : { text: '{"ok":true}', toolCalls: [] },
        calls
      ),
      skillStore: skillStoreOf()
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-read-denied'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(calls[0]!.tools.map((tool) => tool.name)).not.toContain('skill.read_reference')
    expect(toolResults(events, run.id)).toEqual([{ ok: false, code: 'TOOL_NOT_FOUND', detail: null }])
  })

  it('keeps no-skill runs free of skill chunks and skill tools', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [
        {
          ...definition,
          allowedTools: ['skill.read_reference'],
          limits: { ...definition.limits }
        }
      ],
      providerGateways: chatGateway(
        (turn) =>
          turn === 1 ? { text: '', toolCalls: [readReferenceCall] } : { text: '{"ok":true}', toolCalls: [] },
        calls
      )
    })
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-no-skill' })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect((events.get(run.id) ?? []).some((event) => event.kind === 'skill.loaded')).toBe(false)
    // 唯一可见的是 Harness 注入的结果读取工具；Skill 元工具没有加载来源。
    expect(calls[0]!.tools.map((tool) => tool.name)).toEqual(['agent.tool_result.read'])
    expect(toolResults(events, run.id)).toEqual([{ ok: false, code: 'TOOL_NOT_FOUND', detail: null }])
  })

  it('fails a skillsRequired run before the provider when any skill is rejected', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [skillDefinitionOf({ skillsRequired: true })],
      providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls),
      skillStore: skillStoreOf({ manifest: { ...skillManifest, allowedTools: ['admin.shell'] } })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-required'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('SKILL_PENDING_REAPPROVAL')
    expect(calls).toHaveLength(0)
    const durable = events.get(run.id) ?? []
    const payload = durable.find((event) => event.kind === 'skill.loaded')!.payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toMatchObject([
      { id: 'layer-helper', version: '1.0.0', reason: 'SKILL_TOOL_NOT_ALLOWED' }
    ])
    const kinds = durable.map((event) => event.kind)
    expect(kinds.indexOf('skill.loaded')).toBeLessThan(kinds.indexOf('error'))
  })

  it('fails a skillsRequired run with SKILL_INVALID when the store errors', async () => {
    const calls: ProviderChatInput[] = []
    const { harness } = harnessWith({
      definitions: [skillDefinitionOf({ skillsRequired: true })],
      providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls),
      skillStore: skillStoreOf({ fail: true })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-required-store-error'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('SKILL_INVALID')
    expect(calls).toHaveLength(0)
  })

  it('continues without skills when a non-required load fails', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, events } = harnessWith({
      definitions: [skillDefinitionOf()],
      providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls),
      skillStore: skillStoreOf({ fail: true })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-optional-store-error'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(calls).toHaveLength(1)
    const payload = (events.get(run.id) ?? []).find((event) => event.kind === 'skill.loaded')!.payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toEqual([{ id: 'layer-helper', version: '1.0.0', reason: 'SKILL_INVALID' }])
    const user = calls[0]!.messages.find((message) => message.role === 'user')!
    expect(user.text).not.toContain('按角色判断图层归属')
  })
})

describe('skill reapproval gate', () => {
  it('excludes a skill changed after binding, marks it pending and keeps the run alive', async () => {
    const { store, markPendingCalls } = scriptedSkillStore(['# 旧内容', '# 新内容'])
    const calls: ProviderChatInput[] = []
    const { harness, events, skillBindings } = harnessWith({
      definitions: [skillDefinitionOf()],
      providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls),
      skillStore: store
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-hash-changed'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(skillBindings).toHaveLength(1)
    const payload = (events.get(run.id) ?? []).find((event) => event.kind === 'skill.loaded')!.payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string; detail?: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toMatchObject([
      { id: 'layer-helper', version: '1.0.0', reason: 'SKILL_HASH_CHANGED' }
    ])

    const changed = await createSkillRuntime({ store: skillStoreOf({ instructions: '# 新内容' }) }).load([
      skillRef
    ])
    // 审计同时记录绑定与当前 hash，漂移原因可直接从事件核对。
    expect(payload.rejected[0]!.detail).toContain(skillBindings[0]!.skillHash)
    expect(payload.rejected[0]!.detail).toContain(changed.skills[0]!.hash)
    expect(markPendingCalls).toEqual([
      { id: 'layer-helper', version: '1.0.0', hash: changed.skills[0]!.hash }
    ])
    // 绑定保留创建 run 时的 hash 快照，不随后续标记改写。
    expect(skillBindings[0]!.skillHash).not.toBe(changed.skills[0]!.hash)
    const user = calls[0]!.messages.find((message) => message.role === 'user')!
    expect(user.text).not.toContain('旧内容')
    expect(user.text).not.toContain('新内容')
  })

  it('fails a skillsRequired run before the provider when a bound skill changed', async () => {
    const { store } = scriptedSkillStore(['# 旧内容', '# 新内容'])
    const calls: ProviderChatInput[] = []
    const { harness, events, skillBindings } = harnessWith({
      definitions: [skillDefinitionOf({ skillsRequired: true })],
      providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls),
      skillStore: store
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-hash-changed-required'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('SKILL_PENDING_REAPPROVAL')
    expect(calls).toHaveLength(0)
    const durable = events.get(run.id) ?? []
    const payload = durable.find((event) => event.kind === 'skill.loaded')!.payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string; detail?: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toMatchObject([
      { id: 'layer-helper', version: '1.0.0', reason: 'SKILL_HASH_CHANGED' }
    ])
    const changed = await createSkillRuntime({ store: skillStoreOf({ instructions: '# 新内容' }) }).load([
      skillRef
    ])
    expect(payload.rejected[0]!.detail).toContain(skillBindings[0]!.skillHash)
    expect(payload.rejected[0]!.detail).toContain(changed.skills[0]!.hash)
    const kinds = durable.map((event) => event.kind)
    expect(kinds.indexOf('skill.loaded')).toBeLessThan(kinds.indexOf('error'))
  })

  it('excludes a skill whose binding is already pending reapproval', async () => {
    const base = memoryStore()
    const sink: EventSink = {
      async appendDurable(event) {
        await base.store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    const runStore: AgentRunStore = {
      ...base.store,
      async recordSkillBinding(record) {
        await base.store.recordSkillBinding({ ...record, status: 'pending_reapproval' })
      }
    }
    const markPendingCalls: Array<{ id: string; version: string; hash: string }> = []
    const store: SkillStore = {
      ...skillStoreOf(),
      async markPending(id, version, hash) {
        markPendingCalls.push({ id, version, hash })
      }
    }
    const calls: ProviderChatInput[] = []
    const harness = createAgentHarness(
      deps({
        definitions: [skillDefinitionOf()],
        runStore,
        eventSink: sink,
        skillStore: store,
        providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls)
      })
    )
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-binding-pending'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    const payload = (base.events.get(run.id) ?? []).find((event) => event.kind === 'skill.loaded')!
      .payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string; detail?: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toMatchObject([
      { id: 'layer-helper', version: '1.0.0', reason: 'SKILL_PENDING_REAPPROVAL' }
    ])
    // 待重审绑定同样带两侧 hash，事件可核对漂移。
    expect(payload.rejected[0]!.detail).toContain(base.skillBindings[0]!.skillHash)
    expect(payload.rejected[0]!.detail).toContain('currentHash=')
    expect(markPendingCalls).toEqual([])
    const user = calls[0]!.messages.find((message) => message.role === 'user')!
    expect(user.text).not.toContain('按角色判断图层归属')
    await harness.close()
  })

  it('does not bind a skill outside the definition tool whitelist', async () => {
    const { harness, skillBindings } = harnessWith({
      definitions: [skillDefinitionOf()],
      skillStore: skillStoreOf({ manifest: { ...skillManifest, allowedTools: ['other.tool'] } })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-tool-unbound'
    })
    expect(skillBindings).toEqual([])
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
  })

  it('fails closed when an approval-aware store has no binding for the run', async () => {
    const { store, approvals } = approvalSkillStore()
    const base = memoryStore()
    const sink: EventSink = {
      async appendDurable(event) {
        await base.store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    // 模拟绑定写入缺失：授权存在但 run 没有绑定，循环必须拒绝加载而不是无授权运行。
    const runStore: AgentRunStore = {
      ...base.store,
      async recordSkillBinding() {}
    }
    const calls: ProviderChatInput[] = []
    const harness = createAgentHarness(
      deps({
        definitions: [skillDefinitionOf()],
        runStore,
        eventSink: sink,
        skillStore: store,
        providerGateways: chatGateway(() => ({ text: '{"ok":true}', toolCalls: [] }), calls)
      })
    )
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.skill',
      idempotencyKey: 'k-skill-unbound-approval'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    // 首次使用激活仍然发生，但没有绑定就不能加载。
    expect(approvals.get(approvalKey)?.status).toBe('active')
    const payload = (base.events.get(run.id) ?? []).find((event) => event.kind === 'skill.loaded')!
      .payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toMatchObject([
      { id: 'layer-helper', version: '1.0.0', reason: 'SKILL_PENDING_REAPPROVAL' }
    ])
    const user = calls[0]!.messages.find((message) => message.role === 'user')!
    expect(user.text).not.toContain('按角色判断图层归属')
    await harness.close()
  })

  it('binds and gates a child run skill definition', async () => {
    const current = await createSkillRuntime({ store: skillStoreOf() }).load([skillRef])
    const { store, markPendingCalls } = approvalSkillStore({ hash: 'f'.repeat(64), status: 'active' })
    const childDefinition = skillDefinitionOf({ skillsRequired: true })
    const {
      harness,
      store: runStore,
      events
    } = orchestrationHarness({
      definitions: [definition, coordinatorDefinition, childDefinition],
      providerGateways: blockingGateway(),
      skillStore: store
    })
    const parent = await startCoordinator(harness)
    const child = await harness.createChildRun(
      childRequest(parent.id, 'call_skill', {
        definitionId: 'test.skill',
        definitionVersion: '1.0.0',
        task: 'skill task'
      })
    )
    const settled = await harness.awaitTerminal(child.runId)
    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('SKILL_PENDING_REAPPROVAL')
    expect(await runStore.listSkillBindings(child.runId)).toMatchObject([
      {
        skillId: 'layer-helper',
        skillVersion: '1.0.0',
        skillHash: current.skills[0]!.hash,
        status: 'pending_reapproval'
      }
    ])
    expect(markPendingCalls).toEqual([
      { id: 'layer-helper', version: '1.0.0', hash: current.skills[0]!.hash }
    ])
    const payload = (events.get(child.runId) ?? []).find((event) => event.kind === 'skill.loaded')!
      .payload as {
      skills: unknown[]
      rejected: Array<{ id: string; version: string; reason: string }>
    }
    expect(payload.skills).toEqual([])
    expect(payload.rejected).toMatchObject([
      { id: 'layer-helper', version: '1.0.0', reason: 'SKILL_PENDING_REAPPROVAL' }
    ])
    await harness.interrupt(parent.id)
    await harness.awaitTerminal(parent.id)
  })
})

describe('controlled resume of interrupted tool calls', () => {
  const readAgentDefinition: AgentDefinition = {
    ...definition,
    id: 'test.read.agent',
    allowedTools: ['test.read'],
    limits: { maxWallTimeMs: 60_000 }
  }

  const sideEffectAgentDefinition: AgentDefinition = {
    ...definition,
    id: 'test.side-effecting.agent',
    allowedTools: ['test.side.effecting'],
    limits: { maxWallTimeMs: 60_000 }
  }

  function readingTool(onExecute: () => void) {
    return defineTool(
      {
        id: 'test.read',
        version: '1.0.0',
        description: '只读工具',
        inputSchema: z.object({ n: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async (input) => {
        onExecute()
        return { value: input.n }
      }
    )
  }

  function sideEffectingTool(onExecute: () => void) {
    return defineTool(
      {
        id: 'test.side.effecting',
        version: '1.0.0',
        description: '有副作用工具',
        inputSchema: z.object({ n: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'workspace-write',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async (input) => {
        onExecute()
        return { value: input.n }
      }
    )
  }

  /**
   * 崩溃点的事件前缀：一轮已持久化的对话停在 started 调用上。
   * requestHash 按重放规则复算，确保恢复先通过严格历史校验再进入重放。
   */
  function interruptedEvents(call: ProviderToolCall, ...additionalCalls: ProviderToolCall[]): EventBody[] {
    const calls = [call, ...additionalCalls]
    const contextHash = 'a'.repeat(64)
    const toolSchemaHash = hashCanonical([])
    const request = {
      connectionId: 'conn_1',
      modelId: 'm',
      maxTokens: 100,
      responseFormat: 'json' as const,
      systemHash: hashCanonical(definition.systemPolicy),
      contextHash
    }
    const requestHash = hashCanonical({
      ...request,
      messages: serializableMessages([{ role: 'user', text: 'hi' }]),
      toolSchemaHash
    })
    const started: EventBody[] = []
    for (const entry of calls) {
      started.push(
        { kind: 'tool.call.requested', payload: { kind: 'tool.call.requested', call: entry } },
        {
          kind: 'tool.call.prepared',
          payload: {
            kind: 'tool.call.prepared',
            callId: entry.id,
            inputHash: hashCanonical(JSON.parse(entry.argumentsJson)),
            schemaHash: 'c'.repeat(64)
          }
        },
        { kind: 'tool.call.started', payload: { kind: 'tool.call.started', callId: entry.id } }
      )
    }
    return [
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
          toolCalls: calls,
          requestHash,
          toolSchemaHash,
          request
        }
      },
      ...started
    ]
  }

  async function seedStartedInvocation(
    store: AgentRunStore,
    runId: string,
    call: ProviderToolCall,
    input: unknown
  ): Promise<void> {
    await store.recordToolCall({
      id: `inv_${call.id}`,
      runId,
      toolId: call.name,
      toolVersion: '1.0.0',
      callId: call.id,
      inputHash: hashCanonical(input),
      outputHash: null,
      status: 'started',
      errorCode: null,
      policyRule: null,
      startedAt: 1000,
      finishedAt: null
    })
  }

  it('re-executes an interrupted read-only call and continues the loop', async () => {
    let executed = 0
    let chatCalls = 0
    const gateway: AgentProviderGateway = {
      async chat() {
        chatCalls += 1
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [readAgentDefinition],
      providerGateways: gateway,
      toolGateway: { list: () => [readingTool(() => (executed += 1))] }
    })
    const call: ProviderToolCall = {
      id: 'call_read',
      name: 'test.read',
      argumentsJson: JSON.stringify({ n: 1 })
    }
    const run = runRecord({
      id: 'arun_resume_read',
      status: 'running',
      definitionId: readAgentDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, interruptedEvents(call))
    await seedStartedInvocation(store, run.id, call, { n: 1 })

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)

    expect(settled.status).toBe('completed')
    expect(executed).toBe(1)
    expect(chatCalls).toBe(1)
    const durable = events.get(run.id) ?? []
    const startedIndex = durable.findIndex((event) => event.kind === 'tool.call.started')
    const resultIndex = durable.findIndex(
      (event) => event.kind === 'tool.result' && (event.payload as { callId?: string }).callId === 'call_read'
    )
    expect(startedIndex).toBeGreaterThanOrEqual(0)
    expect(resultIndex).toBeGreaterThan(startedIndex)
    expect(durable[resultIndex]?.payload).toMatchObject({
      kind: 'tool.result',
      callId: 'call_read',
      result: { ok: true, output: { value: 1 } }
    })
    expect(
      durable.some(
        (event) =>
          event.kind === 'tool.call.completed' &&
          (event.payload as { callId?: string }).callId === 'call_read'
      )
    ).toBe(true)
    // 重放只补链尾，不插入新的用户消息：started 到 result 之间只有调用自身的记录。
    expect(durable.slice(startedIndex + 1, resultIndex).some((event) => event.kind === 'user.message')).toBe(
      false
    )
    const rows = await store.listToolCalls(run.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      status: 'succeeded',
      outputHash: hashCanonical({ value: 1 }),
      finishedAt: 1000
    })
    await harness.close()
  })

  it('replays a dangling dispatch and reuses the completed child', async () => {
    let chatCalls = 0
    const gateway: AgentProviderGateway = {
      async chat() {
        chatCalls += 1
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events, childResults } = harnessWith({
      definitions: [coordinatorDefinition, definition],
      providerGateways: gateway
    })
    const parent = runRecord({
      id: 'arun_resume_dispatch',
      status: 'waiting_child',
      definitionId: coordinatorDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(parent.id, parent)
    const childContext = { task: '分析', label: 'analyst' }
    const child = await store.createRun({
      id: 'arun_child_completed',
      sessionId: 'asess_child',
      parentRunId: parent.id,
      parentSessionId: parent.sessionId,
      depth: 1,
      workflowName: coordinatorDefinition.orchestration?.name ?? null,
      definitionId: 'test.model',
      definitionVersion: '1.0.0',
      scope: parent.scope,
      inputHash: hashCanonical({
        definitionId: 'test.model',
        definitionVersion: '1.0.0',
        scope: parent.scope,
        context: childContext
      }),
      context: childContext,
      baseHashes: {},
      provider: { connectionId: 'conn_1', modelId: 'm' },
      idempotencyKey: `child:${parent.id}:call_dispatch`,
      createdAt: 500
    })
    await store.updateRun(child.id, {
      status: 'completed',
      output: {
        kind: 'child_result',
        resultSchema: 'test-proposal/1',
        resultHash: hashCanonical({ ok: true }),
        payload: { ok: true }
      },
      finishedAt: 600
    })
    const call: ProviderToolCall = {
      id: 'call_dispatch',
      name: 'orchestration.dispatch',
      argumentsJson: dispatchArguments()
    }
    await appendChainedEvents(store, parent.id, interruptedEvents(call))
    await seedStartedInvocation(store, parent.id, call, JSON.parse(call.argumentsJson))

    await harness.resume(parent.id)
    const settled = await harness.awaitTerminal(parent.id)

    expect(settled.status).toBe('completed')
    // 子 run 按 callId 幂等复用：不创建第二个子 run，也不重复落子结果。
    expect(await store.listChildRuns(parent.id)).toHaveLength(1)
    expect(childResults).toHaveLength(0)
    expect(chatCalls).toBe(1)
    const durable = events.get(parent.id) ?? []
    const result = durable.find(
      (event) =>
        event.kind === 'tool.result' && (event.payload as { callId?: string }).callId === 'call_dispatch'
    )
    expect(result?.payload).toMatchObject({
      kind: 'tool.result',
      callId: 'call_dispatch',
      result: {
        ok: true,
        output: {
          childRunId: child.id,
          definitionId: 'test.model',
          status: 'completed',
          output: { ok: true },
          novelty: 'new'
        }
      }
    })
    const rows = await store.listToolCalls(parent.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'succeeded' })
    await harness.close()
  })

  it('closes a dangling external dispatch with an interrupted result instead of replaying it', async () => {
    let chatCalls = 0
    const gateway: AgentProviderGateway = {
      async chat() {
        chatCalls += 1
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    let starts = 0
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        starts += 1
        return { externalRunId: 'xrun_replayed' }
      },
      async awaitTerminal() {
        return { status: 'completed', output: { ok: true }, costUsd: null, durationMs: 1 }
      },
      async interrupt() {}
    }
    const { harness, runs, store, events, childResults } = harnessWith({
      definitions: [definition, recoveryCoordinatorDefinition],
      providerGateways: gateway,
      externalAgents: externalRegistryOf(adapter)
    })
    const parent = runRecord({
      id: 'arun_resume_external_batch',
      status: 'waiting_child',
      definitionId: recoveryCoordinatorDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(parent.id, parent)
    const childContext = { task: '分析', label: 'analyst' }
    const child = await store.createRun({
      id: 'arun_child_batch',
      sessionId: 'asess_child',
      parentRunId: parent.id,
      parentSessionId: parent.sessionId,
      depth: 1,
      workflowName: recoveryCoordinatorDefinition.orchestration?.name ?? null,
      definitionId: 'test.model',
      definitionVersion: '1.0.0',
      scope: parent.scope,
      inputHash: hashCanonical({
        definitionId: 'test.model',
        definitionVersion: '1.0.0',
        scope: parent.scope,
        context: childContext
      }),
      context: childContext,
      baseHashes: {},
      provider: { connectionId: 'conn_1', modelId: 'm' },
      idempotencyKey: `child:${parent.id}:call_child`,
      createdAt: 500
    })
    await store.updateRun(child.id, {
      status: 'completed',
      output: {
        kind: 'child_result',
        resultSchema: 'test-proposal/1',
        resultHash: hashCanonical({ ok: true }),
        payload: { ok: true }
      },
      finishedAt: 600
    })
    const externalCall: ProviderToolCall = {
      id: 'call_external',
      name: 'orchestration.dispatch',
      argumentsJson: JSON.stringify({
        nodeType: 'external_agent',
        externalAgentId: 'codex',
        definitionId: 'external.codex',
        definitionVersion: '1.0.0',
        label: 'codex',
        task: '外部分析',
        context: {},
        writesCandidate: false
      })
    }
    const childCall: ProviderToolCall = {
      id: 'call_child',
      name: 'orchestration.dispatch',
      argumentsJson: dispatchArguments()
    }
    await appendChainedEvents(store, parent.id, [
      ...interruptedEvents(externalCall, childCall),
      {
        kind: 'external_agent.summary',
        payload: {
          kind: 'external_agent.summary',
          summary: {
            externalRunId: 'xrun_live',
            status: 'completed',
            outputHash: hashCanonical({ external: true }),
            costUsd: 0.2,
            durationMs: 3
          }
        }
      }
    ])
    await seedStartedInvocation(store, parent.id, externalCall, JSON.parse(externalCall.argumentsJson))
    await seedStartedInvocation(store, parent.id, childCall, JSON.parse(childCall.argumentsJson))

    await harness.resume(parent.id)
    const settled = await harness.awaitTerminal(parent.id)

    expect(settled.status).toBe('completed')
    // 外部派发的 start 没有幂等键：不重放，不再次启动外部运行。
    expect(starts).toBe(0)
    expect(chatCalls).toBe(1)
    expect(await store.listChildRuns(parent.id)).toHaveLength(1)
    expect(childResults).toHaveLength(0)
    const durable = events.get(parent.id) ?? []
    const externalResult = durable.find(
      (event) =>
        event.kind === 'tool.result' && (event.payload as { callId?: string }).callId === 'call_external'
    )
    expect(externalResult?.payload).toMatchObject({
      kind: 'tool.result',
      callId: 'call_external',
      result: { ok: false, code: 'AGENT_RUN_INTERRUPTED', detail: null }
    })
    const childResult = durable.find(
      (event) =>
        event.kind === 'tool.result' && (event.payload as { callId?: string }).callId === 'call_child'
    )
    expect(childResult?.payload).toMatchObject({
      kind: 'tool.result',
      callId: 'call_child',
      result: {
        ok: true,
        output: { childRunId: child.id, status: 'completed', definitionId: 'test.model', novelty: 'new' }
      }
    })
    // 中断补齐不产生摘要：唯一一条摘要是崩溃前已落库的那条。
    expect(durable.filter((event) => event.kind === 'external_agent.summary')).toHaveLength(1)
    const rows = await store.listToolCalls(parent.id)
    expect(rows.find((row) => row.callId === 'call_external')).toMatchObject({
      status: 'failed',
      errorCode: 'AGENT_RUN_INTERRUPTED'
    })
    expect(rows.find((row) => row.callId === 'call_child')).toMatchObject({ status: 'succeeded' })
    await harness.close()
  })

  it('does not re-execute a side-effect interruption', async () => {
    let executed = 0
    const { harness, runs, store, events } = harnessWith({
      definitions: [sideEffectAgentDefinition],
      toolGateway: { list: () => [sideEffectingTool(() => (executed += 1))] }
    })
    const call: ProviderToolCall = {
      id: 'call_side',
      name: 'test.side.effecting',
      argumentsJson: JSON.stringify({ n: 1 })
    }
    const run = runRecord({
      id: 'arun_resume_side',
      status: 'running',
      definitionId: sideEffectAgentDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, interruptedEvents(call))
    await seedStartedInvocation(store, run.id, call, { n: 1 })

    await harness.resume(run.id)
    await waitForStatus(harness, run.id, 'failed')

    // 有副作用调用不可重放：工具不执行，也没有 completed/result 被补写。
    expect(executed).toBe(0)
    const durable = events.get(run.id) ?? []
    expect(durable.some((event) => event.kind === 'tool.call.completed')).toBe(false)
    expect(durable.some((event) => event.kind === 'tool.result')).toBe(false)
    expect((await harness.getRun(run.id))?.errorCode).toBe('AGENT_REPLAY_INVALID')
    await harness.close()
  })

  it('moves the run to unknown_outcome when a recovered dispatch times out', async () => {
    const dispatchTool = defineTool(
      {
        id: 'orchestration.dispatch',
        version: '1.0.0',
        description: 'times out during controlled replay',
        inputSchema: z.unknown(),
        outputSchema: z.unknown(),
        sideEffect: 'external',
        approval: 'never',
        timeoutMs: 5,
        maxOutputBytes: 65_536,
        concurrency: 'safe'
      },
      async () => new Promise<never>(() => undefined)
    )
    const gateway: AgentProviderGateway = {
      async chat() {
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [coordinatorDefinition, definition],
      providerGateways: gateway,
      toolGateway: { list: () => [dispatchTool] }
    })
    const parent = runRecord({
      id: 'arun_resume_dispatch_timeout',
      status: 'waiting_child',
      definitionId: coordinatorDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(parent.id, parent)
    const call: ProviderToolCall = {
      id: 'call_dispatch_timeout',
      name: 'orchestration.dispatch',
      argumentsJson: dispatchArguments()
    }
    await appendChainedEvents(store, parent.id, interruptedEvents(call))
    await seedStartedInvocation(store, parent.id, call, JSON.parse(call.argumentsJson))

    await harness.resume(parent.id)
    const settled = await harness.awaitTerminal(parent.id)

    expect(settled).toMatchObject({
      status: 'unknown_outcome',
      errorCode: 'TOOL_TIMEOUT'
    })
    const durable = events.get(parent.id) ?? []
    expect(durable.some((event) => event.kind === 'tool.result')).toBe(false)
    expect(
      durable.some(
        (event) => event.kind === 'error' && (event.payload as { code?: unknown }).code === 'TOOL_TIMEOUT'
      )
    ).toBe(true)
    expect((await store.listToolCalls(parent.id))[0]).toMatchObject({
      status: 'failed',
      errorCode: 'TOOL_TIMEOUT'
    })
    await harness.close()
  })

  it('continues with a failed result when re-execution fails', async () => {
    let executed = 0
    let chatCalls = 0
    const failingReadTool = defineTool(
      {
        id: 'test.read',
        version: '1.0.0',
        description: '失败的只读工具',
        inputSchema: z.object({ n: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        sideEffect: 'read',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async () => {
        executed += 1
        throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED')
      }
    )
    const gateway: AgentProviderGateway = {
      async chat() {
        chatCalls += 1
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [readAgentDefinition],
      providerGateways: gateway,
      toolGateway: { list: () => [failingReadTool] }
    })
    const call: ProviderToolCall = {
      id: 'call_fail',
      name: 'test.read',
      argumentsJson: JSON.stringify({ n: 1 })
    }
    const run = runRecord({
      id: 'arun_resume_tool_failed',
      status: 'running',
      definitionId: readAgentDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    runs.set(run.id, run)
    await appendChainedEvents(store, run.id, interruptedEvents(call))
    await seedStartedInvocation(store, run.id, call, { n: 1 })

    await harness.resume(run.id)
    const settled = await harness.awaitTerminal(run.id)

    // 工具失败只进入本次结果，不作为整轮 run 的失败原因。
    expect(settled.status).toBe('completed')
    expect(executed).toBe(1)
    expect(chatCalls).toBe(1)
    const result = (events.get(run.id) ?? []).find(
      (event) => event.kind === 'tool.result' && (event.payload as { callId?: string }).callId === 'call_fail'
    )
    expect(result?.payload).toMatchObject({
      result: { ok: false, code: 'TOOL_EXECUTION_BLOCKED', detail: null }
    })
    const rows = await store.listToolCalls(run.id)
    expect(rows[0]).toMatchObject({ status: 'failed', errorCode: 'TOOL_EXECUTION_BLOCKED' })
    await harness.close()
  })
})

describe('artifact.read builtin', () => {
  const ARTIFACT_ID = 'a'.repeat(64)

  function artifactDefinition(allowedTools: string[]): AgentDefinition {
    return {
      ...definition,
      id: 'test.artifact',
      kind: 'workflow',
      allowedTools,
      outputSchema: z.unknown(),
      toolWorkflow: [{ toolId: 'artifact.read', input: { artifactId: ARTIFACT_ID } }],
      limits: { maxWallTimeMs: 30_000 }
    }
  }

  function artifactStore(entries: Map<string, { mediaType: string; bytes: Uint8Array }>): ArtifactStore {
    return {
      async put() {
        throw new Error('put is not used by artifact.read tests')
      },
      async get(artifactId) {
        return entries.get(artifactId) ?? null
      }
    }
  }

  async function runArtifact(harness: AgentHarness, key: string): Promise<AgentRunRecord> {
    const run = await harness.createRun({
      definitionId: 'test.artifact',
      definitionVersion: '1.0.0',
      scope: { kind: 'test', id: 't1' },
      context: {},
      provider: null,
      idempotencyKey: key
    })
    return harness.awaitTerminal(run.id)
  }

  it('returns text when the definition whitelists the tool', async () => {
    const artifacts = artifactStore(
      new Map([[ARTIFACT_ID, { mediaType: 'text/plain', bytes: new TextEncoder().encode('hello') }]])
    )
    const harness = createAgentHarness(
      deps({ definitions: [artifactDefinition(['artifact.read'])], artifacts })
    )

    const settled = await runArtifact(harness, 'artifact-read-ok')

    expect(settled.status).toBe('completed')
    expect(settled.output?.kind).toBe('proposal')
    expect(settled.output?.kind === 'proposal' ? settled.output.payload : null).toEqual({
      mediaType: 'text/plain',
      text: 'hello'
    })
    await harness.close()
  })

  it('is not callable when the definition omits it from the whitelist', async () => {
    const artifacts = artifactStore(
      new Map([[ARTIFACT_ID, { mediaType: 'text/plain', bytes: new TextEncoder().encode('hello') }]])
    )
    const harness = createAgentHarness(deps({ definitions: [artifactDefinition([])], artifacts }))

    const settled = await runArtifact(harness, 'artifact-read-not-allowed')

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('AGENT_TOOL_NOT_ALLOWED')
    await harness.close()
  })

  it('is not registered when the harness has no artifact store', async () => {
    const harness = createAgentHarness(deps({ definitions: [artifactDefinition(['artifact.read'])] }))

    const settled = await runArtifact(harness, 'artifact-read-no-store')

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_NOT_FOUND')
    await harness.close()
  })
})

describe('host tool hooks', () => {
  it('executes host tool hooks through the harness', async () => {
    const hook = { onPostExecute: vi.fn(async () => undefined) }
    const echo = defineTool(
      {
        id: 'test.hook',
        version: '1.0.0',
        description: 'hook',
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async () => ({ ok: true })
    )
    let turn = 0
    const gateway: AgentProviderGateway = {
      async chat() {
        turn += 1
        return turn === 1
          ? {
              text: '',
              toolCalls: [{ id: 'call_hook', name: 'test.hook', argumentsJson: '{}' }],
              usage: null,
              providerRequestId: null
            }
          : { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const hookDefinition: AgentDefinition = { ...definition, id: 'test.hook', allowedTools: ['test.hook'] }
    const { harness } = harnessWith({
      definitions: [hookDefinition],
      toolGateway: { list: () => [echo] },
      providerGateways: gateway,
      toolHooks: [hook]
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.hook',
      idempotencyKey: 'k-host-hook'
    })
    await harness.awaitTerminal(run.id)

    expect(hook.onPostExecute).toHaveBeenCalledWith(
      expect.objectContaining({ toolId: 'test.hook', output: { ok: true } }),
      expect.objectContaining({ runId: run.id })
    )
  })
})

describe('host completion guard', () => {
  it('runs the host completion guard for every run and fails closed', async () => {
    const guard = vi.fn(async () => ({ ok: false as const, code: 'HOST_GUARD' }))
    const { harness } = harnessWith({ completionGuard: guard })
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-host-guard' })

    const settled = await harness.awaitTerminal(run.id)

    expect(settled).toMatchObject({ status: 'failed', errorCode: 'HOST_GUARD' })
    expect(guard).toHaveBeenCalledWith(
      expect.objectContaining({ run: expect.objectContaining({ id: run.id }) })
    )
  })

  it('fails closed when the host guard throws', async () => {
    const { harness } = harnessWith({
      completionGuard: async () => {
        throw new Error('guard exploded')
      }
    })
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'k-host-guard-throw' })

    const settled = await harness.awaitTerminal(run.id)

    expect(settled).toMatchObject({ status: 'failed', errorCode: 'AGENT_COMPLETION_GUARD_FAILED' })
  })

  it('combines the orchestration guard with the host guard', async () => {
    const guard = vi.fn(async () => ({ ok: false as const, code: 'HOST_GUARD' }))
    const { harness } = harnessWith({
      definitions: [definition, coordinatorDefinition],
      completionGuard: guard
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: coordinatorDefinition.id,
      idempotencyKey: 'k-host-coordinator-guard'
    })

    const settled = await harness.awaitTerminal(run.id)

    expect(settled).toMatchObject({ status: 'failed', errorCode: 'HOST_GUARD' })
  })
})

describe('async child dispatch', () => {
  it('keeps fanOut dispatches pending and waits for every child before completing', async () => {
    let parentStep = 0
    const gateway: AgentProviderGateway = {
      async chat(input) {
        if (input.definitionId === definition.id) {
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
        parentStep += 1
        if (parentStep === 1) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'call_fan_a',
                name: 'orchestration.dispatch',
                argumentsJson: dispatchArguments({ label: 'a' })
              },
              {
                id: 'call_fan_b',
                name: 'orchestration.dispatch',
                argumentsJson: dispatchArguments({ label: 'b' })
              }
            ],
            usage: null,
            providerRequestId: null
          }
        }
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    }
    const { harness, store, events, childResults } = orchestrationHarness({
      definitions: [definition, coordinatorDefinition],
      providerGateways: gateway
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: coordinatorDefinition.id,
      idempotencyKey: 'k-fan-out'
    })

    const settled = await harness.awaitTerminal(run.id)

    expect(settled.status).toBe('completed')
    expect(await store.listChildRuns(run.id)).toHaveLength(2)
    expect(childResults).toHaveLength(2)
    expect(toolResults(events, run.id)).toMatchObject([
      { ok: true, output: { status: 'pending' } },
      { ok: true, output: { status: 'pending' } }
    ])
    expect(childNoticeEvent(events, run.id)?.payload).toMatchObject({
      childCallIds: ['call_fan_a', 'call_fan_b']
    })
  })
})

describe('session compaction request sharing', () => {
  const summary = {
    schemaVersion: 'agent-session-summary/1',
    summary: '用户完成了眼睛高光调整。',
    openQuestions: [],
    nextStep: null
  }

  it('shares one provider request for the same session source hash', async () => {
    const calls: ProviderChatInput[] = []
    const { harness, store } = harnessWith({
      definitions: [compactParentDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat(input) {
          calls.push(input)
          await new Promise((resolve) => setTimeout(resolve, 5))
          return { text: JSON.stringify(summary), toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const { run, projection } = await seededProjection(harness, store)

    const [first, second] = await Promise.all([
      harness.compactSessionIfNeeded(run, { ...projection, estimatedTokens: 100 }),
      harness.compactSessionIfNeeded(run, { ...projection, estimatedTokens: 100 })
    ])

    expect(calls).toHaveLength(1)
    expect(first).toMatchObject({ summary: summary.summary })
    expect(second).toBe(first)
  })

  it('repairs one invalid summary response before committing', async () => {
    let call = 0
    const { harness, store } = harnessWith({
      definitions: [compactParentDefinition, sessionSummaryDefinition],
      providerGateways: {
        async chat() {
          call += 1
          return {
            text: call === 1 ? 'not json' : JSON.stringify(summary),
            toolCalls: [],
            usage: null,
            providerRequestId: null
          }
        }
      }
    })
    const { run, projection } = await seededProjection(harness, store)

    const memory = await harness.compactSessionIfNeeded(run, { ...projection, estimatedTokens: 100 })

    expect(call).toBe(2)
    expect(memory).toMatchObject({ summary: summary.summary })
    expect(await store.getSessionMemoryFailureCount(run.sessionId)).toBe(0)
  })
})

async function appendSessionText(
  store: AgentRunStore,
  runId: string,
  text: string,
  tag: string
): Promise<void> {
  await appendChainedEvents(store, runId, [
    {
      kind: 'user.message',
      payload: {
        kind: 'user.message',
        message: { text, images: [] },
        source: 'input',
        contextHash: hashCanonical(tag)
      }
    }
  ])
}

function historyRun(
  id: string,
  sessionId: string,
  createdAt: number,
  extra: Partial<AgentRunRecord> = {}
): AgentRunRecord {
  return runRecord({
    id,
    sessionId,
    status: 'completed',
    context: { intent: id, targetLayerIds: [] },
    createdAt,
    finishedAt: createdAt + 1,
    ...extra
  })
}

describe('bounded session history trimming', () => {
  it('trims older history runs when the session prefix exceeds the resolved context budget', async () => {
    const mainCalls: ProviderChatInput[] = []
    const compactingDefinition: AgentDefinition = {
      ...definition,
      id: 'test.session.bounded_trim',
      limits: { maxWallTimeMs: 60_000, contextBudgetTokens: 400 }
    }
    const { harness, runs, store, events } = harnessWith({
      definitions: [definition, compactingDefinition],
      providerGateways: {
        async chat(input) {
          mainCalls.push(input)
          return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
        }
      }
    })
    const sessionId = 'asess_bounded_trim'
    await store.ensureSession({
      id: sessionId,
      surface: 'test.session',
      scope: { kind: 'testSession', id: sessionId },
      title: '新会话',
      titleSource: 'auto',
      state: emptyAgentSessionState(),
      createdAt: 1
    })
    const older = historyRun('arun_trim_older', sessionId, 10)
    const newer = historyRun('arun_trim_newer', sessionId, 20)
    const current = historyRun('arun_trim_current', sessionId, 30, {
      status: 'running',
      definitionId: compactingDefinition.id,
      provider: { connectionId: 'conn_1', modelId: 'm' }
    })
    for (const run of [older, newer, current]) runs.set(run.id, run)
    await appendSessionText(store, older.id, 'a'.repeat(4000), 'older')
    await appendSessionText(store, newer.id, 'b'.repeat(400), 'newer')
    await harness.resume(current.id)
    expect((await harness.awaitTerminal(current.id)).status).toBe('completed')
    const truncated = (events.get(current.id) ?? []).find((event) => event.kind === 'context.truncated')
      ?.payload as { sections?: Array<{ sectionId: string; reason: string; dropped: number }> } | undefined
    expect(truncated?.sections).toEqual([
      expect.objectContaining({ sectionId: 'session-history', reason: 'history_trimmed', dropped: 1 })
    ])
    const serialized = JSON.stringify(mainCalls[0]?.messages)
    expect(serialized).not.toContain('aaaa')
    expect(serialized).toContain('bbbb')
  })
})
