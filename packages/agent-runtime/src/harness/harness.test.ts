import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { hashCanonical, type AgentRunStatus } from '@agent2live/contracts'
import { createAgentHarness, type AgentHarness, type HarnessDeps } from './harness'
import type {
  AgentDefinition,
  AgentEventBus,
  AgentProviderGateway,
  AgentRunRecord,
  AgentRunStore,
  AgentStreamItem,
  EventSink,
  NewAgentRunRecord,
  PendingApproval,
  PersistedAgentEvent
} from '../contracts'
import { defineTool } from '../tools/definition'

const definition: AgentDefinition = {
  id: 'test.model',
  version: '1.0.0',
  executionMode: 'model',
  systemPolicy: 'sys',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }),
  proposalSchema: 'test-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 2, maxWallTimeMs: 60_000, maxToolCalls: 0 }
}

const workflowDefinition: AgentDefinition = {
  ...definition,
  id: 'test.workflow',
  executionMode: 'tool_workflow',
  toolWorkflow: []
}

function memoryStore() {
  const runs = new Map<string, AgentRunRecord>()
  const events = new Map<string, PersistedAgentEvent[]>()
  const byKey = new Map<string, string>()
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
    async recordToolCall() {},
    async createApproval() {},
    async resolveApproval() {},
    async findPendingApproval() {
      return null
    }
  }
  return { store, runs, events }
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
  it('creates and completes a model run', async () => {
    const harness = createAgentHarness(deps())
    const run = await harness.createRun(modelInput)
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(settled.output?.kind).toBe('proposal')
  })

  it('returns the existing run for a repeated idempotency key', async () => {
    const harness = createAgentHarness(deps())
    const first = await harness.createRun(modelInput)
    await harness.awaitTerminal(first.id)
    const second = await harness.createRun(modelInput)
    expect(second.id).toBe(first.id)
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
      code: 'AGENT_MODE_MISMATCH'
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

  it('rejects steer on a terminal run', async () => {
    const harness = createAgentHarness(deps())
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'key-3' })
    await harness.awaitTerminal(run.id)
    await expect(harness.steer(run.id, '继续')).rejects.toMatchObject({ code: 'AGENT_RUN_NOT_ACTIVE' })
  })

  it('returns a terminal run as-is on resume', async () => {
    const harness = createAgentHarness(deps())
    const run = await harness.createRun({ ...modelInput, idempotencyKey: 'key-4' })
    const settled = await harness.awaitTerminal(run.id)
    const resumed = await harness.resume(run.id)
    expect(resumed.id).toBe(settled.id)
    expect(resumed.status).toBe('completed')
  })
})

function harnessWith(overrides: Partial<HarnessDeps> = {}) {
  const { store, runs, events } = memoryStore()
  const sink: EventSink = {
    async appendDurable(event) {
      await store.appendEvent(event)
    },
    appendLive() {},
    publishStatus() {}
  }
  const harness = createAgentHarness(deps({ runStore: store, eventSink: sink, ...overrides }))
  return { harness, store, runs, events }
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
  limits: { maxSteps: 4, maxWallTimeMs: 60_000, maxToolCalls: 2 }
}

function askGatewayOf(input: unknown): AgentProviderGateway {
  let step = 0
  return {
    async chat() {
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

function toolResults(events: Map<string, PersistedAgentEvent[]>, runId: string): unknown[] {
  return (events.get(runId) ?? [])
    .filter((event) => event.kind === 'tool.result')
    .map((event) => (event.payload as { result: unknown }).result)
}

function runRecord(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: 'arun_manual',
    sessionId: 'asess_manual',
    parentRunId: null,
    definitionId: 'test.model',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 't1' },
    status: 'running',
    inputHash: hashCanonical('input'),
    context: {},
    provider: null,
    output: null,
    errorCode: null,
    createdAt: 0,
    finishedAt: null,
    ...overrides
  }
}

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
    const { harness, events } = harnessWith({
      definitions: [askDefinition],
      providerGateways: askGatewayOf({
        questions: [{ id: 'q1', prompt: '继续？', type: 'confirm' }],
        timeoutMs: 1000
      })
    })
    const run = await harness.createRun({
      ...modelInput,
      definitionId: 'test.ask',
      idempotencyKey: 'k-ask-timeout'
    })
    const settled = await harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')
    expect(toolResults(events, run.id)).toEqual([{ ok: false, code: 'AGENT_ASK_TIMED_OUT', detail: null }])
  })

  it('records approvals and resumes the run after a decision', async () => {
    const { store, runs } = memoryStore()
    const approvals: PendingApproval[] = []
    const recordingStore: AgentRunStore = {
      ...store,
      async createApproval(record) {
        approvals.push(record)
      },
      async resolveApproval(id, decision) {
        const target = approvals.find((record) => record.id === id)
        if (!target) return
        target.status = decision
        target.resolvedAt = 1000
      }
    }
    const sink: EventSink = {
      async appendDurable(event) {
        await store.appendEvent(event)
      },
      appendLive() {},
      publishStatus() {}
    }
    const harness = createAgentHarness(deps({ runStore: recordingStore, eventSink: sink }))
    const run = runRecord({ id: 'arun_approval' })
    runs.set(run.id, run)

    const pending = harness.approvalGate.request({
      runId: run.id,
      toolCallRecordId: 'atc_1',
      toolId: 'test.always',
      inputHash: hashCanonical('input'),
      signal: new AbortController().signal
    })
    await waitForStatus(harness, run.id, 'waiting_approval')
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({
      runId: run.id,
      toolCallRecordId: 'atc_1',
      toolId: 'test.always',
      status: 'pending'
    })
    await harness.decideApproval(approvals[0]!.id, 'approved')
    await expect(pending).resolves.toBe('approved')
    await waitForStatus(harness, run.id, 'running')
    expect(approvals[0]!.status).toBe('approved')
  })

  it('rejects decisions for approvals that are not pending', async () => {
    const { harness } = harnessWith()
    await expect(harness.decideApproval('missing', 'approved')).rejects.toMatchObject({
      code: 'AGENT_APPROVAL_NOT_FOUND'
    })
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
      limits: { maxSteps: 3, maxWallTimeMs: 60_000, maxToolCalls: 2 }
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
})

describe('run streaming and resume verification', () => {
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

  it('streams live events from the event bus until a terminal status', async () => {
    const items: AgentStreamItem[] = [
      {
        kind: 'live',
        event: {
          runId: 'arun_bus',
          kind: 'status',
          payload: { kind: 'status', phase: 'thinking' },
          emittedAt: 1000
        }
      },
      { kind: 'status', status: 'completed' }
    ]
    const bus: AgentEventBus = {
      async *subscribe() {
        for (const item of items) yield item
      }
    }
    const { harness, runs } = harnessWith({ eventBus: bus })
    runs.set('arun_bus', runRecord({ id: 'arun_bus' }))
    const seen: AgentStreamItem[] = []
    for await (const item of harness.subscribe('arun_bus', 0)) seen.push(item)
    expect(seen).toEqual(items)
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
      payload: { kind: 'checkpoint', checkpointId: 'cp_1', baseHashes },
      eventHash: hashCanonical(baseHashes)
    })

    const resumed = await harness.resume(run.id)
    expect(resumed.status).toBe('failed')
    expect(resumed.errorCode).toBe('AGENT_RESUME_BASE_CHANGED')
    expect(resumed.finishedAt).toBe(1000)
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
      payload: { kind: 'checkpoint', checkpointId: 'cp_2', baseHashes },
      eventHash: hashCanonical(baseHashes)
    })

    const resumed = await harness.resume(run.id)
    expect(resumed.status).toBe('waiting_user')
    expect(resumed.errorCode).toBeNull()
  })
})
