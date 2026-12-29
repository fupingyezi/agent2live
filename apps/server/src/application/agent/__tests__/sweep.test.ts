import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentRunStatus } from '@agent2live/contracts'
import {
  LEASE_TTL_MS,
  createChunkEmitter,
  verifyEventChain,
  type AgentChunkBody,
  type AgentRunRecord,
  type IdGenerator,
  type PersistedAgentEvent,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import { type SandboxBackend } from '../../sandbox/backend'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import type { AssetService } from '../../../platform/services/assets'
import type { ProviderConnectionService } from '../../../domains/provider'
import type { ProviderInvocationService } from '../../../domains/provider'
import type { ProviderRegistry } from '../../../domains/provider'
import { createAgentRuntime } from '../adapter'
import { createAgentStore } from '../store'
import { sweepInterruptedRuns, type InterruptionCommit, type SweepStore } from '../sweep'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => void> = []

const clock = { now: () => 5000 }

let eventSeq = 0

const ids: IdGenerator = { next: () => `aevt_${++eventSeq}` }

interface RunPatch {
  status?: AgentRunStatus
  errorCode?: string | null
  finishedAt?: number | null
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function runRecord(
  id: string,
  status: AgentRunStatus,
  lease: { owner: string | null; expiresAt: number | null } = { owner: null, expiresAt: null }
): AgentRunRecord {
  return {
    id,
    sessionId: 'ases_1',
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: 'prompt.reverse',
    definitionVersion: '1.0.0',
    scope: { kind: 'artProject', id: 'artp_1' },
    status,
    inputHash: 'a'.repeat(64),
    context: {},
    baseHashes: {},
    provider: { connectionId: 'conn_1', modelId: 'm' },
    output: null,
    errorCode: null,
    createdAt: 1000,
    finishedAt: null,
    leaseOwner: lease.owner,
    leaseExpiresAt: lease.expiresAt
  }
}

function fakeStore(runs: AgentRunRecord[], events: Map<string, PersistedAgentEvent[]> = new Map()) {
  const ops: string[] = []
  const appended: PersistedAgentEvent[] = []
  const updates: Array<{ id: string; patch: RunPatch }> = []
  const published: Array<{ runId: string; status: AgentRunStatus }> = []
  const store: SweepStore = {
    async listNonTerminalRuns() {
      return runs
    },
    async getRun(id) {
      return runs.find((run) => run.id === id) ?? null
    },
    async readEvents(runId, afterSeq) {
      return (events.get(runId) ?? []).filter((event) => event.seq > afterSeq)
    },
    async commitInterruption(commit: InterruptionCommit) {
      const run = runs.find((candidate) => candidate.id === commit.runId)
      if (!run || run.status !== commit.expectedStatus) return false
      const current = events.get(run.id) ?? []
      const last = current[current.length - 1]
      if ((last?.seq ?? 0) !== commit.expectedLastSeq) return false
      if ((last?.eventHash ?? null) !== commit.expectedLastHash) return false
      ops.push('append')
      appended.push(commit.event)
      events.set(run.id, [...current, commit.event])
      ops.push('update')
      updates.push({
        id: run.id,
        patch: {
          status: commit.status,
          errorCode: commit.errorCode,
          finishedAt: commit.finishedAt
        }
      })
      run.status = commit.status
      return true
    },
    async appendDurable(event) {
      ops.push('append')
      appended.push(event)
      events.set(event.runId, [...(events.get(event.runId) ?? []), event])
    },
    appendLive: () => undefined,
    publishStatus(runId, status) {
      ops.push('publish')
      published.push({ runId, status })
    }
  }
  return { store, ops, appended, updates, published }
}

async function buildEvents(runId: string, bodies: AgentChunkBody[]): Promise<PersistedAgentEvent[]> {
  const events: PersistedAgentEvent[] = []
  let generated = 0
  const emitter = createChunkEmitter({
    runId,
    parentRunId: null,
    clock: { now: () => 2000 },
    ids: { next: () => `aevt_boot_${++generated}` },
    sink: {
      appendDurable: async (event) => {
        events.push(event)
      },
      appendLive: () => undefined,
      publishStatus: () => undefined
    }
  })
  for (const body of bodies) await emitter.emit(body)
  return events
}

function resolver(entries: Record<string, ToolSideEffect>) {
  return (toolId: string) => entries[toolId] ?? null
}

describe('sweepInterruptedRuns', () => {
  it('converges a side-effecting interruption with an audit event before the status change', async () => {
    const events = await buildEvents('arun_1', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const { store, ops, appended, updates, published } = fakeStore(
      [runRecord('arun_1', 'running')],
      new Map([['arun_1', events]])
    )

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids
    })

    expect(results).toEqual([{ runId: 'arun_1', decision: 'unknown_outcome' }])
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      runId: 'arun_1',
      seq: 3,
      kind: 'error',
      payload: {
        kind: 'error',
        code: 'AGENT_RUN_INTERRUPTED',
        retryable: false,
        details: { decision: 'unknown_outcome' }
      }
    })
    expect(verifyEventChain([...events, appended[0]!])).toEqual({ ok: true })
    expect(updates).toEqual([
      {
        id: 'arun_1',
        patch: { status: 'unknown_outcome', errorCode: 'AGENT_RUN_INTERRUPTED', finishedAt: 5000 }
      }
    ])
    expect(published).toEqual([{ runId: 'arun_1', status: 'unknown_outcome' }])
    expect(ops).toEqual(['append', 'update', 'publish'])
  })

  it('keeps resumable and waiting runs untouched', async () => {
    const events = await buildEvents('arun_read', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'docs.read', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const { store, appended, updates, published } = fakeStore(
      [
        runRecord('arun_read', 'running'),
        runRecord('arun_user', 'waiting_user'),
        runRecord('arun_child', 'waiting_child'),
        runRecord('arun_queued', 'queued')
      ],
      new Map([['arun_read', events]])
    )

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'docs.read': 'read' }),
      clock,
      ids
    })

    expect(results).toEqual([
      { runId: 'arun_read', decision: 'resume' },
      { runId: 'arun_user', decision: 'waiting_user' },
      { runId: 'arun_child', decision: 'waiting_child' },
      { runId: 'arun_queued', decision: 'resume' }
    ])
    expect(appended).toEqual([])
    expect(updates).toEqual([])
    expect(published).toEqual([])
  })

  it('converges waiting_approval without deciding the pending approval', async () => {
    const { store, appended, updates } = fakeStore([runRecord('arun_appr', 'waiting_approval')])

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: () => null,
      clock,
      ids,
      now: () => 7777
    })

    expect(results).toEqual([{ runId: 'arun_appr', decision: 'unknown_outcome' }])
    expect(appended[0]?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_RUN_INTERRUPTED',
      retryable: false,
      details: { decision: 'unknown_outcome' }
    })
    expect(updates).toEqual([
      {
        id: 'arun_appr',
        patch: { status: 'unknown_outcome', errorCode: 'AGENT_RUN_INTERRUPTED', finishedAt: 7777 }
      }
    ])
  })

  it('converges runs with a broken event chain without trusting recorded calls', async () => {
    const events = await buildEvents('arun_1', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'docs.read', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    // 删除首个事件制造 seq 缺口：记录本身指向只读调用，但链不可信时不能据此恢复。
    const tampered = events.slice(1)
    const { store, appended, updates } = fakeStore(
      [runRecord('arun_1', 'running')],
      new Map([['arun_1', tampered]])
    )

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'docs.read': 'read' }),
      clock,
      ids
    })

    expect(results).toEqual([{ runId: 'arun_1', decision: 'unknown_outcome', reason: 'EVENT_CHAIN_INVALID' }])
    expect(appended).toHaveLength(1)
    expect(appended[0]?.seq).toBe(3)
    expect(appended[0]?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_RUN_INTERRUPTED',
      retryable: false,
      details: { decision: 'unknown_outcome', reason: 'EVENT_CHAIN_INVALID', seq: 2 }
    })
    expect(updates).toHaveLength(1)
  })

  it('fails a chain-invalid queued run because it cannot enter unknown_outcome', async () => {
    const events = await buildEvents('arun_queued', [
      { kind: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
      { kind: 'usage', usage: { inputTokens: 2, outputTokens: 2 } }
    ])
    const { store, appended, updates } = fakeStore(
      [runRecord('arun_queued', 'queued')],
      new Map([['arun_queued', events.slice(1)]])
    )

    const results = await sweepInterruptedRuns({ store, sideEffectOf: () => null, clock, ids })

    expect(results).toEqual([{ runId: 'arun_queued', decision: 'failed', reason: 'EVENT_CHAIN_INVALID' }])
    expect(appended[0]?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_REPLAY_INVALID',
      retryable: false,
      details: { decision: 'failed', reason: 'EVENT_CHAIN_INVALID', seq: 2 }
    })
    expect(updates).toEqual([
      { id: 'arun_queued', patch: { status: 'failed', errorCode: 'AGENT_REPLAY_INVALID', finishedAt: 5000 } }
    ])
  })

  it('propagates audit write failures before any status change', async () => {
    const { store, updates, published } = fakeStore([runRecord('arun_appr', 'waiting_approval')])
    store.commitInterruption = async () => {
      throw new Error('disk full')
    }

    await expect(sweepInterruptedRuns({ store, sideEffectOf: () => null, clock, ids })).rejects.toThrow(
      'disk full'
    )
    expect(updates).toEqual([])
    expect(published).toEqual([])
  })

  it('skips runs whose lease is still live under another worker', async () => {
    const { store, appended, updates, published } = fakeStore([
      runRecord('arun_live', 'running', { owner: 'worker-b', expiresAt: 9000 }),
      runRecord('arun_appr', 'waiting_approval', { owner: 'worker-b', expiresAt: 9000 })
    ])

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: () => null,
      clock,
      ids,
      ownerId: 'worker-a'
    })

    expect(results).toEqual([])
    expect(appended).toEqual([])
    expect(updates).toEqual([])
    expect(published).toEqual([])
  })

  it('converges side-effecting runs whose lease expired', async () => {
    const events = await buildEvents('arun_lost', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const { store, appended, updates } = fakeStore(
      [runRecord('arun_lost', 'running', { owner: 'worker-b', expiresAt: 4000 })],
      new Map([['arun_lost', events]])
    )

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'worker-a'
    })

    expect(results).toEqual([{ runId: 'arun_lost', decision: 'unknown_outcome' }])
    expect(appended[0]?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_RUN_INTERRUPTED',
      retryable: false,
      details: { decision: 'unknown_outcome', leaseExpired: true }
    })
    expect(updates).toEqual([
      {
        id: 'arun_lost',
        patch: { status: 'unknown_outcome', errorCode: 'AGENT_RUN_INTERRUPTED', finishedAt: 5000 }
      }
    ])
  })

  it('leaves read-only and waiting runs of expired leases non-terminal', async () => {
    const events = await buildEvents('arun_read', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'docs.read', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const { store, appended, updates } = fakeStore(
      [
        runRecord('arun_read', 'running', { owner: 'worker-b', expiresAt: 4000 }),
        runRecord('arun_user', 'waiting_user', { owner: 'worker-b', expiresAt: 4000 }),
        runRecord('arun_child', 'waiting_child', { owner: 'worker-b', expiresAt: 4000 })
      ],
      new Map([['arun_read', events]])
    )

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'docs.read': 'read' }),
      clock,
      ids,
      ownerId: 'worker-a'
    })

    expect(results).toEqual([
      { runId: 'arun_read', decision: 'resume' },
      { runId: 'arun_user', decision: 'waiting_user' },
      { runId: 'arun_child', decision: 'waiting_child' }
    ])
    expect(appended).toEqual([])
    expect(updates).toEqual([])
  })

  it('treats a lease still owned by this process as a crash residual', async () => {
    const events = await buildEvents('arun_residual', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const { store, appended, updates } = fakeStore(
      [runRecord('arun_residual', 'running', { owner: 'worker-a', expiresAt: 9000 })],
      new Map([['arun_residual', events]])
    )

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'worker-a',
      startupLeaseInterpretation: 'treatAsStale'
    })

    expect(results).toEqual([{ runId: 'arun_residual', decision: 'unknown_outcome' }])
    // 租约尚未过期，审计不标记 leaseExpired。
    expect(appended[0]?.payload).toEqual({
      kind: 'error',
      code: 'AGENT_RUN_INTERRUPTED',
      retryable: false,
      details: { decision: 'unknown_outcome' }
    })
    expect(updates).toHaveLength(1)
  })

  it('keeps unexpired own leases live in periodic mode but residual at startup', async () => {
    const events = await buildEvents('arun_running', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const seed = () => [
      runRecord('arun_running', 'running', { owner: 'worker-a', expiresAt: 9000 }),
      runRecord('arun_appr', 'waiting_approval', { owner: 'worker-a', expiresAt: 9000 })
    ]

    const periodic = fakeStore(seed(), new Map([['arun_running', events]]))
    const liveResults = await sweepInterruptedRuns({
      store: periodic.store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'worker-a',
      startupLeaseInterpretation: 'treatAsActive'
    })
    // 运行期扫描看到的是本进程仍存活的循环：既不收敛也不写审计。
    expect(liveResults).toEqual([])
    expect(periodic.appended).toEqual([])
    expect(periodic.updates).toEqual([])
    expect(periodic.published).toEqual([])

    const startup = fakeStore(seed(), new Map([['arun_running', events]]))
    const residualResults = await sweepInterruptedRuns({
      store: startup.store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'worker-a',
      startupLeaseInterpretation: 'treatAsStale'
    })
    expect(residualResults).toEqual([
      { runId: 'arun_running', decision: 'unknown_outcome' },
      { runId: 'arun_appr', decision: 'unknown_outcome' }
    ])
    expect(startup.updates).toHaveLength(2)
  })

  it('skips a run whose lease appears after the list snapshot', async () => {
    const events = await buildEvents('arun_race_lease', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const { store, appended, updates, published } = fakeStore(
      [runRecord('arun_race_lease', 'running')],
      new Map([['arun_race_lease', events]])
    )
    const readEvents = store.readEvents.bind(store)
    store.readEvents = async (runId, afterSeq) => {
      // 列表快照之后、读取事件之前，另一个 worker 取得了未过期租约。
      const run = await store.getRun(runId)
      if (run) {
        run.leaseOwner = 'worker-b'
        run.leaseExpiresAt = 9000
      }
      return readEvents(runId, afterSeq)
    }

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'worker-a'
    })

    expect(results).toEqual([])
    expect(appended).toEqual([])
    expect(updates).toEqual([])
    expect(published).toEqual([])
  })

  it('skips a run that became terminal in the same window and still processes the rest', async () => {
    const events = await buildEvents('arun_race_terminal', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    const { store, appended, updates } = fakeStore(
      [runRecord('arun_race_terminal', 'running'), runRecord('arun_race_other', 'waiting_approval')],
      new Map([['arun_race_terminal', events]])
    )
    const readEvents = store.readEvents.bind(store)
    store.readEvents = async (runId, afterSeq) => {
      // 扫描读到的事件属于已收敛的 run：重读必须跳过它而不是重复收敛。
      const run = await store.getRun(runId)
      if (run && runId === 'arun_race_terminal') {
        run.status = 'completed'
        run.finishedAt = 6000
      }
      return readEvents(runId, afterSeq)
    }

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'worker-a'
    })

    expect(results).toEqual([{ runId: 'arun_race_other', decision: 'unknown_outcome' }])
    expect(appended.map((event) => event.runId)).toEqual(['arun_race_other'])
    expect(updates.map((update) => update.id)).toEqual(['arun_race_other'])
  })

  it('continues the sweep when a converge loses the state transition race', async () => {
    const { store, appended, updates } = fakeStore([
      runRecord('arun_race_state', 'waiting_approval'),
      runRecord('arun_race_next', 'waiting_approval')
    ])
    const commitInterruption = store.commitInterruption.bind(store)
    store.commitInterruption = async (commit) => {
      if (commit.runId === 'arun_race_state') return false
      return commitInterruption(commit)
    }

    const results = await sweepInterruptedRuns({ store, sideEffectOf: () => null, clock, ids })

    // 状态迁移竞态只跳过当前 run：下一个 run 仍按正常路径收敛。
    expect(results).toEqual([{ runId: 'arun_race_next', decision: 'unknown_outcome' }])
    expect(appended.map((event) => event.runId)).toEqual(['arun_race_next'])
    expect(updates.map((update) => update.id)).toEqual(['arun_race_next'])
  })

  it('converges expired own leases in both sweep modes', async () => {
    for (const startupLeaseInterpretation of ['treatAsActive', 'treatAsStale'] as const) {
      const events = await buildEvents('arun_expired', [
        { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
        { kind: 'tool.call.started', callId: 'c1' }
      ])
      const { store, updates } = fakeStore(
        [runRecord('arun_expired', 'running', { owner: 'worker-a', expiresAt: 4000 })],
        new Map([['arun_expired', events]])
      )

      const results = await sweepInterruptedRuns({
        store,
        sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
        clock,
        ids,
        ownerId: 'worker-a',
        startupLeaseInterpretation
      })

      expect(results).toEqual([{ runId: 'arun_expired', decision: 'unknown_outcome' }])
      expect(updates).toHaveLength(1)
    }
  })
})

describe('sweepInterruptedRuns with the real store', () => {
  it('does not persist an interruption event when the CAS event tail is stale', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-cas-'))
    const db = openDatabase(join(dir, 'sweep-cas.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const store = createAgentStore({ db, clock })
    await store.createRun({
      id: 'arun_cas',
      sessionId: 'ases_cas',
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artp_1' },
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'sweep-cas',
      createdAt: 1000
    })
    await store.updateRun('arun_cas', { status: 'running' })
    const [event] = await buildEvents('arun_cas', [
      {
        kind: 'error',
        code: 'AGENT_RUN_INTERRUPTED',
        retryable: false,
        details: { decision: 'unknown_outcome' }
      }
    ])

    const committed = await store.commitInterruption({
      runId: 'arun_cas',
      expectedStatus: 'running',
      expectedLastSeq: 0,
      expectedLastHash: 'f'.repeat(64),
      event: event!,
      status: 'unknown_outcome',
      errorCode: 'AGENT_RUN_INTERRUPTED',
      finishedAt: 5000
    })

    expect(committed).toBe(false)
    expect(await store.readEvents('arun_cas', 0)).toEqual([])
    expect(await store.getRun('arun_cas')).toMatchObject({ status: 'running', errorCode: null })
  })

  it('fails a chain-invalid waiting_user run once instead of retrying every startup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-store-'))
    const db = openDatabase(join(dir, 'sweep-store.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const store = createAgentStore({ db, clock })
    await store.createRun({
      id: 'arun_wait',
      sessionId: 'ases_wait',
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artp_1' },
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'sweep-wait',
      createdAt: 1000
    })
    await store.updateRun('arun_wait', { status: 'running' })
    await store.updateRun('arun_wait', { status: 'waiting_user' })
    // 只写第二条事件：seq 从 2 开始，链在首条就不可验证。
    const bootEvents = await buildEvents('arun_wait', [
      { kind: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
      { kind: 'usage', usage: { inputTokens: 2, outputTokens: 2 } }
    ])
    await store.appendDurable(bootEvents[1]!)

    const results = await sweepInterruptedRuns({ store, sideEffectOf: () => null, clock, ids })

    expect(results).toEqual([{ runId: 'arun_wait', decision: 'failed', reason: 'EVENT_CHAIN_INVALID' }])
    const run = await store.getRun('arun_wait')
    expect(run?.status).toBe('failed')
    expect(run?.errorCode).toBe('AGENT_REPLAY_INVALID')
    expect(run?.finishedAt).toBe(5000)
    const events = await store.readEvents('arun_wait', 0)
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({
      kind: 'error',
      seq: 3,
      payload: {
        code: 'AGENT_REPLAY_INVALID',
        retryable: false,
        details: { decision: 'failed', reason: 'EVENT_CHAIN_INVALID', seq: 2 }
      }
    })

    const secondPass = await sweepInterruptedRuns({ store, sideEffectOf: () => null, clock, ids })
    expect(secondPass).toEqual([])
    expect(await store.readEvents('arun_wait', 0)).toHaveLength(2)
    expect((await store.getRun('arun_wait'))?.status).toBe('failed')
  })

  it('converges a side-effecting run left behind by an expired lease', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-lease-'))
    const db = openDatabase(join(dir, 'sweep-lease.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const store = createAgentStore({ db, clock })
    await store.createRun({
      id: 'arun_crash',
      sessionId: 'ases_crash',
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artp_1' },
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'sweep-lease-crash',
      createdAt: 1000
    })
    await store.updateRun('arun_crash', { status: 'running' })
    const events = await buildEvents('arun_crash', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    for (const event of events) await store.appendDurable(event)
    // 存储时钟是 5000：4000 到期的租约属于失联进程。
    await store.acquireLease('arun_crash', 'crashed-worker', 4000)

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'boot'
    })

    expect(results).toEqual([{ runId: 'arun_crash', decision: 'unknown_outcome' }])
    const run = await store.getRun('arun_crash')
    expect(run?.status).toBe('unknown_outcome')
    expect(run?.errorCode).toBe('AGENT_RUN_INTERRUPTED')
    expect(run?.finishedAt).toBe(5000)
    const persisted = await store.readEvents('arun_crash', 0)
    expect(persisted[2]).toMatchObject({
      kind: 'error',
      payload: {
        code: 'AGENT_RUN_INTERRUPTED',
        details: { decision: 'unknown_outcome', leaseExpired: true }
      }
    })
  })

  it('leaves another worker’s live lease alone until it expires', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-held-'))
    const db = openDatabase(join(dir, 'sweep-held.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    let now = 5000
    const sweepClock = { now: () => now }
    const store = createAgentStore({ db, clock: sweepClock })
    await store.createRun({
      id: 'arun_held',
      sessionId: 'ases_held',
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artp_1' },
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'sweep-lease-held',
      createdAt: 1000
    })
    await store.updateRun('arun_held', { status: 'running' })
    const events = await buildEvents('arun_held', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    for (const event of events) await store.appendDurable(event)
    await store.acquireLease('arun_held', 'other-worker', 9000)

    const live = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock: sweepClock,
      ids,
      ownerId: 'boot'
    })
    expect(live).toEqual([])
    expect((await store.getRun('arun_held'))?.status).toBe('running')

    // 时间推进过 TTL 后租约过期：原持有者不能靠续约复活，下一轮扫描可收敛该 run。
    now = 20_000
    expect(await store.renewLease('arun_held', 'other-worker', 30_000)).toBe(false)
    const expired = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock: sweepClock,
      ids,
      ownerId: 'boot'
    })
    expect(expired).toEqual([{ runId: 'arun_held', decision: 'unknown_outcome' }])
    expect((await store.getRun('arun_held'))?.status).toBe('unknown_outcome')
  })

  it('converges crash residuals that still carry this process’s lease', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-residual-'))
    const db = openDatabase(join(dir, 'sweep-residual.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const store = createAgentStore({ db, clock })
    await store.createRun({
      id: 'arun_residual',
      sessionId: 'ases_residual',
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artp_1' },
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'sweep-lease-residual',
      createdAt: 1000
    })
    await store.updateRun('arun_residual', { status: 'running' })
    const events = await buildEvents('arun_residual', [
      { kind: 'tool.call.requested', call: { id: 'c1', name: 'psd.patch', argumentsJson: '{}' } },
      { kind: 'tool.call.started', callId: 'c1' }
    ])
    for (const event of events) await store.appendDurable(event)
    await store.acquireLease('arun_residual', 'boot', 9000)

    const results = await sweepInterruptedRuns({
      store,
      sideEffectOf: resolver({ 'psd.patch': 'workspace-write' }),
      clock,
      ids,
      ownerId: 'boot',
      startupLeaseInterpretation: 'treatAsStale'
    })

    expect(results).toEqual([{ runId: 'arun_residual', decision: 'unknown_outcome' }])
    expect((await store.getRun('arun_residual'))?.status).toBe('unknown_outcome')
  })
})

describe('createAgentRuntime sweep wiring', () => {
  it('exposes a fail-closed resolver and converges seeded runs when swept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-'))
    const db = openDatabase(join(dir, 'sweep.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    let generated = 0
    const sandbox: SandboxBackend = {
      async availability() {
        return {
          available: false,
          backend: 'unavailable',
          profileVersion: 'test/1',
          reason: 'test host'
        }
      },
      async run() {
        return {
          ok: false,
          code: 'SANDBOX_UNAVAILABLE',
          detail: 'test host',
          durationMs: 0,
          exitCode: null,
          signal: null
        }
      }
    }
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: {} as unknown as AssetService
      },
      clock,
      sandbox,
      ids: { next: () => `aevt_wired_${++generated}` }
    })
    await bundle.store.createRun({
      id: 'arun_boot',
      sessionId: 'ases_boot',
      parentRunId: null,
      parentSessionId: null,
      depth: 0,
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artp_1' },
      inputHash: 'a'.repeat(64),
      context: {},
      baseHashes: {},
      provider: null,
      idempotencyKey: 'sweep-1',
      createdAt: 1000
    })
    await bundle.store.updateRun('arun_boot', { status: 'running' })
    const emitter = createChunkEmitter({
      runId: 'arun_boot',
      parentRunId: null,
      clock,
      ids,
      sink: bundle.store
    })
    await emitter.emit({
      kind: 'tool.call.requested',
      call: { id: 'c1', name: 'unregistered.tool', argumentsJson: '{}' }
    })
    await emitter.emit({ kind: 'tool.call.started', callId: 'c1' })

    expect(bundle.sideEffectOf('unregistered.tool')).toBeNull()
    await bundle.sweep()

    const run = await bundle.store.getRun('arun_boot')
    expect(run?.status).toBe('unknown_outcome')
    expect(run?.errorCode).toBe('AGENT_RUN_INTERRUPTED')
    expect(run?.finishedAt).toBe(5000)
    const events = await bundle.store.readEvents('arun_boot', 0)
    expect(events).toHaveLength(3)
    expect(events[2]).toMatchObject({
      kind: 'error',
      seq: 3,
      payload: {
        code: 'AGENT_RUN_INTERRUPTED',
        retryable: false,
        details: { decision: 'unknown_outcome' }
      }
    })
    expect(verifyEventChain(events)).toEqual({ ok: true })
  })

  it('reaches leases that were still live during the startup sweep', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    try {
      const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-periodic-'))
      const db = openDatabase(join(dir, 'sweep-periodic.sqlite'))
      migrate(db, migrations)
      cleanups.push(() => db.close())
      let generated = 0
      const sandbox: SandboxBackend = {
        async availability() {
          return {
            available: false,
            backend: 'unavailable',
            profileVersion: 'test/1',
            reason: 'test host'
          }
        },
        async run() {
          return {
            ok: false,
            code: 'SANDBOX_UNAVAILABLE',
            detail: 'test host',
            durationMs: 0,
            exitCode: null,
            signal: null
          }
        }
      }
      const bundle = createAgentRuntime({
        db,
        dataDir: dir,
        services: {
          providerRegistry: {} as unknown as ProviderRegistry,
          providerConnections: {} as unknown as ProviderConnectionService,
          providerInvocations: {} as unknown as ProviderInvocationService,
          assets: {} as unknown as AssetService
        },
        clock: { now: () => Date.now() },
        sandbox,
        ids: { next: () => `aevt_periodic_${++generated}` }
      })
      await bundle.store.createRun({
        id: 'arun_periodic',
        sessionId: 'ases_periodic',
        parentRunId: null,
        parentSessionId: null,
        depth: 0,
        definitionId: 'prompt.reverse',
        definitionVersion: '1.0.0',
        scope: { kind: 'artProject', id: 'artp_1' },
        inputHash: 'a'.repeat(64),
        context: {},
        baseHashes: {},
        provider: null,
        idempotencyKey: 'sweep-periodic',
        createdAt: 1000
      })
      await bundle.store.updateRun('arun_periodic', { status: 'running' })
      const emitter = createChunkEmitter({
        runId: 'arun_periodic',
        parentRunId: null,
        clock: { now: () => Date.now() },
        ids,
        sink: bundle.store
      })
      await emitter.emit({
        kind: 'tool.call.requested',
        call: { id: 'c1', name: 'unregistered.tool', argumentsJson: '{}' }
      })
      await emitter.emit({ kind: 'tool.call.started', callId: 'c1' })
      // 崩溃进程的租约在启动扫描时仍然存活，因此启动扫描必须跳过它。
      await bundle.store.acquireLease('arun_periodic', 'crashed-worker', 30_000)
      await bundle.sweep()
      expect((await bundle.store.getRun('arun_periodic'))?.status).toBe('running')

      const stop = bundle.startLeaseSweep()
      expect(vi.getTimerCount()).toBe(1)
      // 过 TTL 后租约过期，周期扫描接管收敛。
      await vi.advanceTimersByTimeAsync(LEASE_TTL_MS)
      await vi.advanceTimersByTimeAsync(0)
      expect((await bundle.store.getRun('arun_periodic'))?.status).toBe('unknown_outcome')
      stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not converge live own leases on periodic ticks', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    try {
      const dir = mkdtempSync(join(tmpdir(), 'agent-sweep-live-own-'))
      const db = openDatabase(join(dir, 'sweep-live-own.sqlite'))
      migrate(db, migrations)
      cleanups.push(() => db.close())
      let generated = 0
      const sandbox: SandboxBackend = {
        async availability() {
          return {
            available: false,
            backend: 'unavailable',
            profileVersion: 'test/1',
            reason: 'test host'
          }
        },
        async run() {
          return {
            ok: false,
            code: 'SANDBOX_UNAVAILABLE',
            detail: 'test host',
            durationMs: 0,
            exitCode: null,
            signal: null
          }
        }
      }
      const bundle = createAgentRuntime({
        db,
        dataDir: dir,
        services: {
          providerRegistry: {} as unknown as ProviderRegistry,
          providerConnections: {} as unknown as ProviderConnectionService,
          providerInvocations: {} as unknown as ProviderInvocationService,
          assets: {} as unknown as AssetService
        },
        clock: { now: () => Date.now() },
        sandbox,
        ownerId: 'boot',
        ids: { next: () => `aevt_live_own_${++generated}` }
      })
      // 侧效应工具执行中的 running run。
      await bundle.store.createRun({
        id: 'arun_live_side',
        sessionId: 'ases_live_side',
        parentRunId: null,
        parentSessionId: null,
        depth: 0,
        definitionId: 'prompt.reverse',
        definitionVersion: '1.0.0',
        scope: { kind: 'artProject', id: 'artp_1' },
        inputHash: 'a'.repeat(64),
        context: {},
        baseHashes: {},
        provider: null,
        idempotencyKey: 'sweep-live-side',
        createdAt: 1000
      })
      await bundle.store.updateRun('arun_live_side', { status: 'running' })
      const emitter = createChunkEmitter({
        runId: 'arun_live_side',
        parentRunId: null,
        clock: { now: () => Date.now() },
        ids,
        sink: bundle.store
      })
      await emitter.emit({
        kind: 'tool.call.requested',
        call: { id: 'c1', name: 'unregistered.tool', argumentsJson: '{}' }
      })
      await emitter.emit({ kind: 'tool.call.started', callId: 'c1' })
      // 等待人工审批的 run。
      await bundle.store.createRun({
        id: 'arun_live_appr',
        sessionId: 'ases_live_appr',
        parentRunId: null,
        parentSessionId: null,
        depth: 0,
        definitionId: 'prompt.reverse',
        definitionVersion: '1.0.0',
        scope: { kind: 'artProject', id: 'artp_1' },
        inputHash: 'a'.repeat(64),
        context: {},
        baseHashes: {},
        provider: null,
        idempotencyKey: 'sweep-live-appr',
        createdAt: 1000
      })
      await bundle.store.updateRun('arun_live_appr', { status: 'running' })
      await bundle.store.updateRun('arun_live_appr', { status: 'waiting_approval' })
      // 两条租约都属于本进程且尚未过期：周期扫描必须把它们当作存活循环。
      await bundle.store.acquireLease('arun_live_side', 'boot', 120_000)
      await bundle.store.acquireLease('arun_live_appr', 'boot', 120_000)
      const eventsBefore = await bundle.store.readEvents('arun_live_side', 0)

      const stop = bundle.startLeaseSweep()
      await vi.advanceTimersByTimeAsync(LEASE_TTL_MS)
      await vi.advanceTimersByTimeAsync(0)
      expect((await bundle.store.getRun('arun_live_side'))?.status).toBe('running')
      expect((await bundle.store.getRun('arun_live_appr'))?.status).toBe('waiting_approval')
      expect(await bundle.store.readEvents('arun_live_side', 0)).toHaveLength(eventsBefore.length)
      stop()

      // 启动扫描的残留语义仍可把它们当作上次进程留下的租约收敛。
      await bundle.sweep()
      expect((await bundle.store.getRun('arun_live_side'))?.status).toBe('unknown_outcome')
      expect((await bundle.store.getRun('arun_live_appr'))?.status).toBe('unknown_outcome')
    } finally {
      vi.useRealTimers()
    }
  })
})
