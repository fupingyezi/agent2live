import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { hashCanonical, sha256Hex, type AgentRunStatus } from '@agent2live/contracts'
import { createAgentHarness, type AgentHarness } from './harness'
import {
  AgentRuntimeError,
  type AgentDefinition,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type ArtifactStore,
  type EventSink,
  type NewAgentRunRecord,
  type PendingApproval,
  type PersistedAgentEvent,
  type SnapshotProvider,
  type ToolCallRecord
} from '../contracts'
import { verifyEventChain, verifyReplay } from '../replay/rebuild'
import { defineTool } from '../tools/definition'

const snapshot = { document: { id: 'doc_1', title: 'fixture' }, materials: ['a', 'b'] }

const baseHashes = { document: 'c'.repeat(64) }

const definition: AgentDefinition = {
  id: 'fixture.closure',
  version: '1.0.0',
  executionMode: 'model',
  systemPolicy: 'fixture system',
  allowedTools: ['fixture.echo'],
  outputSchema: z.object({ echo: z.string() }),
  proposalSchema: 'fixture-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 4, maxWallTimeMs: 60_000, maxToolCalls: 2 }
}

const runRequest = {
  definitionId: 'fixture.closure',
  definitionVersion: '1.0.0',
  scope: { kind: 'fixture', id: 'f1' },
  context: { documentId: 'doc_1' },
  provider: { connectionId: 'conn_1', modelId: 'model_1' },
  idempotencyKey: 'closure-1'
}

function memoryStore() {
  const runs = new Map<string, AgentRunRecord>()
  const events = new Map<string, PersistedAgentEvent[]>()
  const byKey = new Map<string, string>()
  const approvals: PendingApproval[] = []
  const invocations: ToolCallRecord[] = []
  const statusAdvances: ToolCallRecord['status'][] = []
  const store: AgentRunStore = {
    async createRun(record: NewAgentRunRecord) {
      runs.set(record.id, {
        ...record,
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
    async updateRun(id, patch) {
      const current = runs.get(id)
      if (!current) throw new Error('missing run')
      runs.set(id, { ...current, ...patch })
    },
    async appendEvent(event) {
      const list = events.get(event.runId) ?? []
      list.push(event)
      events.set(event.runId, list)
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
    async createApproval(record) {
      approvals.push(record)
    },
    async resolveApproval(id, decision) {
      const target = approvals.find((record) => record.id === id)
      if (!target) return
      target.status = decision
      target.resolvedAt = 1000
    },
    async findPendingApproval(runId) {
      return approvals.find((record) => record.runId === runId && record.status === 'pending') ?? null
    }
  }
  return { store, runs, events, approvals, invocations, statusAdvances }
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

function proposalGateway(): AgentProviderGateway {
  let turn = 0
  return {
    async chat() {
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

function setup(options: { withArtifacts?: boolean } = {}) {
  const memory = memoryStore()
  const artifacts = memoryArtifacts()
  const executions = { count: 0 }
  const snapshotCalls: Array<{ scope: { kind: string; id: string }; context: Record<string, unknown> }> = []
  const snapshots: SnapshotProvider = {
    async resolve(scope, context) {
      snapshotCalls.push({ scope, context })
      return { snapshot, baseHashes }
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
    providerGateways: proposalGateway(),
    runStore: memory.store,
    eventSink: sink,
    clock: { now: () => 1000 },
    ids: { next: (kind) => `${kind}_${++idCounter}` },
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
    ...(options.withArtifacts === false ? {} : { artifacts: artifacts.store })
  })
  return { harness, memory, artifacts, executions, snapshotCalls }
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
    const { harness, memory, artifacts, executions, snapshotCalls } = setup()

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
    expect(memory.statusAdvances).toEqual(['prepared', 'pending_approval', 'started', 'succeeded'])
    expect(memory.invocations.filter((record) => record.callId === 'call_echo')).toMatchObject([
      { status: 'succeeded', policyRule: 'policy.require_approval' }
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

  it('fails a resumed run whose snapshot artifact is missing', async () => {
    const { harness, memory } = setup()
    const missing = 'd'.repeat(64)
    memory.runs.set('arun_missing_snapshot', {
      id: 'arun_missing_snapshot',
      sessionId: 'asess_missing_snapshot',
      parentRunId: null,
      definitionId: definition.id,
      definitionVersion: definition.version,
      scope: runRequest.scope,
      status: 'queued',
      inputHash: hashCanonical({}),
      context: runRequest.context,
      baseHashes,
      snapshotRef: { artifactId: missing, hash: missing },
      provider: runRequest.provider,
      output: null,
      errorCode: null,
      createdAt: 0,
      finishedAt: null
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
