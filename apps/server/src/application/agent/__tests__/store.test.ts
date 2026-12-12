import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emptyAgentSessionState } from '@agent2live/contracts'
import type {
  AgentStreamItem,
  AgentRunStore,
  LiveAgentEvent,
  NewAgentRunRecord,
  PersistedAgentEvent
} from '@agent2live/agent-runtime'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { createAgentStore } from '../store'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => void> = []

type SessionStore = ReturnType<typeof createAgentStore> &
  Required<Pick<AgentRunStore, 'createSession' | 'listSessions' | 'archiveSession'>>

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function setupWithDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-store-'))
  const db = openDatabase(join(dir, 'store.sqlite'))
  migrate(db, migrations)
  cleanups.push(() => db.close())
  return {
    db,
    store: createAgentStore({ db, clock: { now: () => 5000 } }) as SessionStore
  }
}

function setup() {
  return setupWithDatabase().store
}

const runRecord = {
  id: 'arun_01A',
  sessionId: 'ases_01A',
  parentRunId: null,
  parentSessionId: null,
  depth: 0,
  definitionId: 'prompt.reverse',
  definitionVersion: '1.0.0',
  scope: { kind: 'artProject', id: 'artp_01A' },
  inputHash: 'a'.repeat(64),
  context: { draftId: 'pd_1' },
  baseHashes: {},
  provider: { connectionId: 'conn_1', modelId: 'm' },
  idempotencyKey: 'job-1',
  createdAt: 1000
}

describe('agent session state', () => {
  it('creates multiple sessions and only lists those with user messages', async () => {
    const { db, store } = setupWithDatabase()
    const record = (id: string, title: string) => ({
      id,
      surface: 'live2d.psd',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      title,
      titleSource: 'auto' as const,
      state: emptyAgentSessionState(),
      createdAt: 100
    })
    const first = await store.createSession(record('ases_a', '调整眼睛'), 'create-a')
    const second = await store.createSession(record('ases_b', '整理头发'), 'create-b')
    expect([first.created, second.created]).toEqual([true, true])

    const filter = {
      surface: 'live2d.psd',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      includeArchived: false,
      limit: 20
    }
    expect(await store.listSessions(filter)).toEqual([])

    const appendUserMessage = (sessionId: string, runId: string, eventId: string): Promise<void> =>
      store.appendEvent({
        schemaVersion: 'agent-chunk/1',
        eventId,
        runId,
        parentRunId: null,
        seq: 1,
        eventHash: 'b'.repeat(64),
        kind: 'user.message',
        payload: { kind: 'user.message', message: { text: '调整', images: [] }, source: 'input' },
        emittedAt: 200
      })
    await store.createRun({
      ...runRecord,
      id: 'arun_a',
      sessionId: 'ases_a',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      idempotencyKey: 'run-a'
    })
    await store.createRun({
      ...runRecord,
      id: 'arun_b',
      sessionId: 'ases_b',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      idempotencyKey: 'run-b'
    })
    await appendUserMessage('ases_a', 'arun_a', 'event-a')
    await appendUserMessage('ases_b', 'arun_b', 'event-b')

    expect((await store.listSessions(filter)).map((item) => item.id)).toEqual(['ases_b', 'ases_a'])
    const replay = await store.createSession(record('ases_c', '第三项'), 'create-a')
    expect(replay).toMatchObject({ created: false, session: { id: 'ases_a' } })
    await expect(
      store.createSession(
        { ...record('ases_d', '另一份'), scope: { kind: 'live2dDocument', id: 'doc_other' } },
        'create-a'
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })

    await store.archiveSession('ases_a', 1)
    expect((await store.listSessions(filter)).map((item) => item.id)).toEqual(['ases_b'])
    expect(db.prepare('select count(*) as count from agent_sessions').get()).toEqual({ count: 2 })
  })

  it('touches session activity without advancing user state row version', async () => {
    const store = setup()
    const created = await store.createSession(
      {
        id: 'ases_touch',
        surface: 'live2d.psd',
        scope: { kind: 'live2dDocument', id: 'doc_touch' },
        title: '运行时间',
        titleSource: 'auto',
        state: emptyAgentSessionState(),
        createdAt: 100
      },
      'touch'
    )
    await store.createRun({
      ...runRecord,
      id: 'arun_touch',
      sessionId: created.session.id,
      scope: { kind: 'live2dDocument', id: 'doc_touch' },
      idempotencyKey: 'run-touch'
    })
    const running = await store.getSession(created.session.id)
    expect(running?.updatedAt).toBe(1000)
    expect(running?.rowVersion).toBe(1)
    await store.updateRun('arun_touch', { status: 'running' })
    await store.updateRun('arun_touch', { status: 'completed', finishedAt: 6000 })
    expect((await store.getSession(created.session.id))?.updatedAt).toBe(5000)
  })

  it('ensures one scoped session per surface and scope', async () => {
    const store = setup()
    const input = {
      id: 'ases_scope_a',
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      title: '新会话',
      titleSource: 'auto' as const,
      state: emptyAgentSessionState(),
      createdAt: 100
    }
    const [first, second] = await Promise.all([
      store.ensureSession(input),
      store.ensureSession({ ...input, id: 'ases_scope_b', createdAt: 200 })
    ])

    expect([first.created, second.created].sort()).toEqual([false, true])
    expect(second.session.id).toBe(first.session.id)
  })

  it('conditionally updates session state', async () => {
    const store = setup()
    const created = await store.ensureSession({
      id: 'ases_patch',
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      title: '新会话',
      titleSource: 'auto' as const,
      state: emptyAgentSessionState(),
      createdAt: 100
    })
    const updated = await store.updateSession('ases_patch', 1, {
      ...created.session.state,
      draft: '只改眼睛'
    })

    expect(updated.state.draft).toBe('只改眼睛')
    expect(updated.rowVersion).toBe(2)
    await expect(store.updateSession('ases_patch', 1, created.session.state)).rejects.toMatchObject({
      code: 'ROW_VERSION_CONFLICT'
    })
  })
})

describe('agent session memory persistence', () => {
  it('deduplicates image indexes and rejects images for missing sessions', async () => {
    const store = setup()
    await store.ensureSession({
      id: 'ases_memory_images',
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      title: '新会话',
      titleSource: 'auto' as const,
      state: emptyAgentSessionState(),
      createdAt: 100
    })
    await store.createRun({
      ...runRecord,
      id: 'arun_1',
      sessionId: 'ases_memory_images',
      idempotencyKey: 'k-session-image',
      createdAt: 150
    })
    const image = {
      sessionId: 'ases_memory_images',
      assetId: 'ast_eye_after',
      runId: 'arun_1',
      kind: 'after' as const,
      description: '眼睛高光修改后预览',
      layerIds: ['eye'],
      createdAt: 200
    }

    await store.recordSessionImages([image, image])
    expect(await store.listSessionImages(image.sessionId)).toEqual([image])
    await expect(store.recordSessionImages([{ ...image, sessionId: 'ases_missing' }])).rejects.toMatchObject({
      code: 'AGENT_SESSION_NOT_FOUND'
    })
  })

  it('commits memory only from the expected source hash and resets failures', async () => {
    const store = setup()
    await store.ensureSession({
      id: 'ases_memory',
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' },
      title: '新会话',
      titleSource: 'auto' as const,
      state: emptyAgentSessionState(),
      createdAt: 100
    })
    const memory = {
      sessionId: 'ases_memory',
      throughRunId: 'arun_1',
      sourceHash: 'a'.repeat(64),
      summary: '用户希望只调整眼睛高光。',
      openQuestions: [],
      nextStep: '等待用户确认选区。',
      facts: [
        {
          runId: 'arun_1',
          kind: 'intent' as const,
          text: '提高眼睛高光',
          layerIds: ['eye']
        }
      ],
      summaryRunId: 'arun_summary',
      tokenCount: 800,
      createdAt: 200,
      updatedAt: 200
    }

    await store.recordSessionMemoryFailure('ases_memory', 2)
    expect(await store.getSessionMemoryFailureCount('ases_memory')).toBe(2)
    expect(await store.commitSessionMemory(memory, memory.sourceHash)).toEqual(memory)
    expect(await store.getSessionMemoryFailureCount('ases_memory')).toBe(0)

    const next = { ...memory, sourceHash: 'b'.repeat(64), summaryRunId: 'arun_summary_2' }
    await store.commitSessionMemory(next, memory.sourceHash)
    await expect(store.commitSessionMemory(memory, memory.sourceHash)).rejects.toMatchObject({
      code: 'SESSION_MEMORY_SOURCE_CHANGED'
    })
  })
})

describe('createAgentStore', () => {
  it('creates and reloads runs with status patches', async () => {
    const store = setup()
    const created = await store.createRun(runRecord)
    expect(created.status).toBe('queued')
    await store.updateRun(created.id, { status: 'running' })
    expect((await store.getRun(created.id))?.status).toBe('running')
  })

  it('lists non-terminal runs in creation order', async () => {
    const store = setup()
    const seed = { ...runRecord, context: {}, baseHashes: {}, parentRunId: null }
    await store.createRun({
      ...seed,
      id: 'arun_wait',
      sessionId: 'ases_wait',
      idempotencyKey: 'k-wait',
      createdAt: 500
    })
    await store.updateRun('arun_wait', { status: 'running' })
    await store.updateRun('arun_wait', { status: 'waiting_user' })
    await store.createRun({
      ...seed,
      id: 'arun_queued',
      sessionId: 'ases_queued',
      idempotencyKey: 'k-queued',
      createdAt: 1000
    })
    await store.createRun({
      ...seed,
      id: 'arun_done',
      sessionId: 'ases_done',
      idempotencyKey: 'k-done',
      createdAt: 1500
    })
    await store.updateRun('arun_done', { status: 'running' })
    await store.updateRun('arun_done', { status: 'completed' })
    await store.createRun({
      ...seed,
      id: 'arun_cancelled',
      sessionId: 'ases_cancelled',
      idempotencyKey: 'k-cancelled',
      createdAt: 1600
    })
    await store.updateRun('arun_cancelled', { status: 'cancelled' })
    await store.createRun({
      ...seed,
      id: 'arun_failed',
      sessionId: 'ases_failed',
      idempotencyKey: 'k-failed',
      createdAt: 1700
    })
    await store.updateRun('arun_failed', { status: 'failed' })
    await store.createRun({
      ...seed,
      id: 'arun_unknown',
      sessionId: 'ases_unknown',
      idempotencyKey: 'k-unknown',
      createdAt: 1800
    })
    await store.updateRun('arun_unknown', { status: 'running' })
    await store.updateRun('arun_unknown', { status: 'unknown_outcome' })
    await store.createRun({
      ...seed,
      id: 'arun_approval',
      sessionId: 'ases_approval',
      idempotencyKey: 'k-approval',
      createdAt: 1900
    })
    await store.updateRun('arun_approval', { status: 'running' })
    await store.updateRun('arun_approval', { status: 'waiting_approval' })
    await store.createRun({
      ...seed,
      id: 'arun_child',
      sessionId: 'ases_child',
      idempotencyKey: 'k-child',
      createdAt: 1950
    })
    await store.updateRun('arun_child', { status: 'running' })
    await store.updateRun('arun_child', { status: 'waiting_child' })
    await store.createRun({
      ...seed,
      id: 'arun_running',
      sessionId: 'ases_running',
      idempotencyKey: 'k-running',
      createdAt: 2000
    })
    await store.updateRun('arun_running', { status: 'running' })

    const runs = await store.listNonTerminalRuns()
    expect(runs.map((run) => run.id)).toEqual([
      'arun_wait',
      'arun_queued',
      'arun_approval',
      'arun_child',
      'arun_running'
    ])
  })

  it('persists parent links and lists children', async () => {
    const store = setup()
    await store.createRun({ ...runRecord, id: 'arun_parent', workflowName: 'layer.analysis' })
    const child = (id: string, createdAt: number) =>
      store.createRun({
        ...runRecord,
        id,
        sessionId: `ases_${id}`,
        idempotencyKey: `k-${id}`,
        parentRunId: 'arun_parent',
        parentSessionId: 'ases_01A',
        depth: 1,
        createdAt
      })
    // 插入顺序与 created_at、id 顺序都不同：列表按 created_at 升序，同刻由 id 兜底。
    await child('arun_child_c', 300)
    await child('arun_child_b', 200)
    await child('arun_child_a', 200)
    const run = await store.getRun('arun_child_a')
    expect(run?.parentRunId).toBe('arun_parent')
    expect(run?.parentSessionId).toBe('ases_01A')
    expect(run?.depth).toBe(1)
    expect((await store.getRun('arun_parent'))?.workflowName).toBe('layer.analysis')
    const children = await store.listChildRuns('arun_parent')
    expect(children.map((entry) => entry.id)).toEqual(['arun_child_a', 'arun_child_b', 'arun_child_c'])
  })

  it('persists retry causation', async () => {
    const store = setup()
    await store.createRun({ ...runRecord, id: 'arun_cause' })
    await store.updateRun('arun_cause', { status: 'running' })
    await store.updateRun('arun_cause', { status: 'failed' })
    const retry = await store.createRun({
      ...runRecord,
      id: 'arun_retry',
      idempotencyKey: 'k-retry',
      causedByRunId: 'arun_cause'
    })
    expect(retry.causedByRunId).toBe('arun_cause')
    expect((await store.getRun('arun_cause'))?.causedByRunId).toBeNull()
    expect((await store.findByIdempotencyKey('k-retry'))?.causedByRunId).toBe('arun_cause')
  })

  it('reads sessions, session runs and root-run events in arrival order', async () => {
    const store = setup()
    const seed = (id: string, createdAt: number, overrides: Partial<NewAgentRunRecord> = {}) =>
      store.createRun({
        ...runRecord,
        id,
        sessionId: 'ases_shared',
        idempotencyKey: `k-${id}`,
        createdAt,
        ...overrides
      })
    // 插入顺序与 created_at、id 顺序都不同：run 列表按 created_at 升序，同刻由 id 兜底。
    await seed('arun_session_a', 100)
    await seed('arun_session_c', 300)
    await seed('arun_session_b', 100)
    await seed('arun_session_child', 200, { parentRunId: 'arun_session_a', depth: 1 })

    expect(await store.getSession('ases_shared')).toEqual({
      id: 'ases_shared',
      surface: null,
      scope: null,
      title: '新会话',
      titleSource: 'auto',
      state: emptyAgentSessionState(),
      rowVersion: 1,
      createdAt: 100,
      updatedAt: 300,
      archivedAt: null
    })
    expect(await store.getSession('ases_missing')).toBeNull()
    expect((await store.listSessionRuns('ases_shared')).map((run) => run.id)).toEqual([
      'arun_session_a',
      'arun_session_b',
      'arun_session_child',
      'arun_session_c'
    ])
    expect(await store.listSessionRuns('ases_missing')).toEqual([])

    const event = (runId: string, eventId: string, seq: number) => ({
      schemaVersion: 'agent-chunk/1' as const,
      eventId,
      runId,
      parentRunId: null,
      seq,
      eventHash: 'e'.repeat(64),
      kind: 'usage' as const,
      payload: { kind: 'usage', usage: { inputTokens: seq, outputTokens: 0, costUsd: null } },
      emittedAt: 1000 + seq
    })
    // rowid 是会话内唯一可比的到达序：事件交错写入时仍按插入顺序返回。
    await store.appendEvent(event('arun_session_a', 'aevt_a_1', 1))
    await store.appendEvent(event('arun_session_child', 'aevt_child_1', 1))
    await store.appendEvent(event('arun_session_c', 'aevt_c_1', 1))
    await store.appendEvent(event('arun_session_a', 'aevt_a_2', 2))
    expect((await store.listSessionEvents('ases_shared')).map((entry) => entry.eventId)).toEqual([
      'aevt_a_1',
      'aevt_c_1',
      'aevt_a_2'
    ])
    expect(await store.listSessionEvents('ases_missing')).toEqual([])
  })

  it('appends child results in arrival order', async () => {
    const store = setup()
    await store.createRun({ ...runRecord, id: 'arun_parent' })
    await store.createRun({
      ...runRecord,
      id: 'arun_child',
      idempotencyKey: 'child-1',
      parentRunId: 'arun_parent',
      parentSessionId: 'ases_01A',
      depth: 1
    })
    const append = (id: string, createdAt: number) =>
      store.appendChildResult({
        id,
        workflowRunId: 'arun_parent',
        childRunId: 'arun_child',
        definitionId: 'analyst',
        resultSchema: 'layer-analysis-result/1',
        resultHash: 'a'.repeat(64),
        payload: { edges: 1 },
        novelty: 'new',
        createdAt
      })
    // created_at 由调用方提供且可以并列：到达次序由插入顺序决定，而不是时间戳或 id。
    await append('acrs_c', 300)
    await append('acrs_b', 100)
    await append('acrs_a', 100)
    const childResults = await store.listChildResults('arun_parent')
    expect(childResults.map((result) => result.id)).toEqual(['acrs_c', 'acrs_b', 'acrs_a'])
    expect(childResults[0]).toMatchObject({
      childRunId: 'arun_child',
      payload: { edges: 1 },
      resultHash: 'a'.repeat(64),
      novelty: 'new'
    })
  })

  it('round-trips null child result fields and every novelty state', async () => {
    const store = setup()
    await store.createRun({ ...runRecord, id: 'arun_parent' })
    await store.createRun({
      ...runRecord,
      id: 'arun_child',
      idempotencyKey: 'child-1',
      parentRunId: 'arun_parent',
      parentSessionId: 'ases_01A',
      depth: 1
    })
    const base = {
      workflowRunId: 'arun_parent',
      childRunId: 'arun_child',
      definitionId: 'analyst',
      resultSchema: 'layer-analysis-result/1'
    }
    await store.appendChildResult({
      ...base,
      id: 'acrs_null',
      resultHash: null,
      payload: null,
      novelty: 'duplicate',
      createdAt: 1
    })
    await store.appendChildResult({
      ...base,
      id: 'acrs_plain',
      resultHash: null,
      payload: { note: 'no hash' },
      novelty: 'not_applicable',
      createdAt: 2
    })
    const childResults = await store.listChildResults('arun_parent')
    expect(childResults).toEqual([
      { ...base, id: 'acrs_null', resultHash: null, payload: null, novelty: 'duplicate', createdAt: 1 },
      {
        ...base,
        id: 'acrs_plain',
        resultHash: null,
        payload: { note: 'no hash' },
        novelty: 'not_applicable',
        createdAt: 2
      }
    ])
  })

  it('rejects an unknown novelty at the database layer', async () => {
    const { db, store } = setupWithDatabase()
    await store.createRun({ ...runRecord, id: 'arun_parent' })
    await store.createRun({
      ...runRecord,
      id: 'arun_child',
      idempotencyKey: 'child-1',
      parentRunId: 'arun_parent',
      parentSessionId: 'ases_01A',
      depth: 1
    })
    expect(() =>
      db
        .prepare(
          `insert into agent_child_results
           (id, workflow_run_id, child_run_id, definition_id, result_schema, result_hash, payload_json,
            novelty, created_at)
           values (?, ?, ?, ?, ?, null, null, ?, 1)`
        )
        .run('acrs_bad', 'arun_parent', 'arun_child', 'analyst', 'layer-analysis-result/1', 'stale')
    ).toThrow(/CHECK/i)
  })

  it('returns no rows when every run is terminal', async () => {
    const store = setup()
    await store.createRun(runRecord)
    await store.updateRun(runRecord.id, { status: 'cancelled' })
    expect(await store.listNonTerminalRuns()).toEqual([])
  })

  it('round-trips base hashes beside the input context', async () => {
    const { db, store } = setupWithDatabase()
    const baseHashes = { draft: 'd'.repeat(64) }
    await store.createRun({ ...runRecord, baseHashes })
    const loaded = await store.getRun(runRecord.id)
    expect(loaded?.context).toEqual(runRecord.context)
    expect(loaded?.baseHashes).toEqual(baseHashes)
    const row = db.prepare('select context_json from agent_runs where id = ?').get(runRecord.id) as {
      context_json: string
    }
    expect(JSON.parse(row.context_json)).toEqual({
      input: runRecord.context,
      baseHashes,
      snapshotRef: null
    })
  })

  it('reads a wrapper without a snapshot reference as inline context', async () => {
    const { db, store } = setupWithDatabase()
    await store.createRun(runRecord)
    const hashes = { draft: 'e'.repeat(64) }
    db.prepare('update agent_runs set context_json = ? where id = ?').run(
      JSON.stringify({ input: runRecord.context, baseHashes: hashes }),
      runRecord.id
    )

    const loaded = await store.getRun(runRecord.id)
    expect(loaded?.snapshotRef).toBeNull()
    expect(loaded?.context).toEqual(runRecord.context)
    expect(loaded?.baseHashes).toEqual(hashes)
  })

  it('rejects context rows that are not wrapped', async () => {
    const { db, store } = setupWithDatabase()
    await store.createRun(runRecord)
    db.prepare('update agent_runs set context_json = ? where id = ?').run(
      JSON.stringify(runRecord.context),
      runRecord.id
    )

    await expect(store.getRun(runRecord.id)).rejects.toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'CONTEXT_JSON_INVALID' }
    })
  })

  it('rejects wrapper rows with malformed base hashes', async () => {
    const { db, store } = setupWithDatabase()
    await store.createRun(runRecord)
    db.prepare('update agent_runs set context_json = ? where id = ?').run(
      JSON.stringify({ input: runRecord.context, baseHashes: { draft: 42 } }),
      runRecord.id
    )

    await expect(store.getRun(runRecord.id)).rejects.toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'CONTEXT_JSON_INVALID' }
    })
  })

  it('round-trips snapshot references and rejects malformed references', async () => {
    const { db, store } = setupWithDatabase()
    const snapshotRef = { artifactId: 'a'.repeat(64), hash: 'b'.repeat(64) }
    await store.createRun({
      ...runRecord,
      snapshotRef,
      idempotencyKey: 'k-snapshot'
    })
    expect((await store.getRun(runRecord.id))?.snapshotRef).toEqual(snapshotRef)

    db.prepare('update agent_runs set context_json = ? where id = ?').run(
      JSON.stringify({ input: {}, baseHashes: {}, snapshotRef: { artifactId: 42 } }),
      runRecord.id
    )
    await expect(store.getRun(runRecord.id)).rejects.toMatchObject({
      code: 'AGENT_REPLAY_INVALID',
      details: { reason: 'SNAPSHOT_REF_INVALID' }
    })
  })

  it('enforces idempotency keys', async () => {
    const store = setup()
    await store.createRun(runRecord)
    expect((await store.findByIdempotencyKey('job-1'))?.id).toBe('arun_01A')
    expect(await store.findByIdempotencyKey('missing')).toBeNull()
  })

  it('appends and replays durable events in seq order', async () => {
    const store = setup()
    await store.createRun(runRecord)
    await store.appendDurable({
      schemaVersion: 'agent-chunk/1',
      eventId: 'aevt_1',
      runId: 'arun_01A',
      parentRunId: null,
      seq: 1,
      eventHash: 'b'.repeat(64),
      kind: 'tool.result',
      payload: { kind: 'tool.result', callId: 'c1', result: {} },
      emittedAt: 1001
    })
    await store.appendDurable({
      schemaVersion: 'agent-chunk/1',
      eventId: 'aevt_2',
      runId: 'arun_01A',
      parentRunId: null,
      seq: 2,
      eventHash: 'c'.repeat(64),
      kind: 'usage',
      payload: { kind: 'usage', usage: { inputTokens: 1, outputTokens: 1, costUsd: null } },
      emittedAt: 1002
    })
    const replay = await store.readEvents('arun_01A', 1)
    expect(replay.map((event) => event.seq)).toEqual([2])
    expect(replay[0]!.kind).toBe('usage')
  })

  it('locates a durable tool result by call id', async () => {
    const store = setup()
    await store.createRun(runRecord)
    for (const [seq, callId, value] of [
      [1, 'c1', 1],
      [2, 'c2', 2]
    ] as const) {
      await store.appendDurable({
        schemaVersion: 'agent-chunk/1',
        eventId: `aevt_tool_${seq}`,
        runId: 'arun_01A',
        parentRunId: null,
        seq,
        eventHash: String(seq).repeat(64),
        kind: 'tool.result',
        payload: { kind: 'tool.result', callId, result: { value } },
        emittedAt: 1000 + seq
      })
    }
    await expect(store.findToolResult('arun_01A', 'c2')).resolves.toEqual({ value: 2 })
    await expect(store.findToolResult('arun_01A', 'missing')).resolves.toBeNull()
  })

  it('round-trips checkpoint budgets and snapshot commitments', async () => {
    const store = setup()
    await store.createRun(runRecord)
    const payload = {
      kind: 'checkpoint',
      checkpointId: 'cp_1_0',
      stepIndex: 1,
      lastSeq: 0,
      lastHash: null,
      projection: null,
      baseHashes: {},
      budget: { steps: 1, toolCalls: 2, inputTokens: 3, outputTokens: 4, costUsd: 0.5 },
      snapshotRefHash: 'd'.repeat(64)
    }
    await store.appendDurable({
      schemaVersion: 'agent-chunk/1',
      eventId: 'aevt_checkpoint',
      runId: 'arun_01A',
      parentRunId: null,
      seq: 1,
      eventHash: 'e'.repeat(64),
      kind: 'checkpoint',
      payload,
      emittedAt: 1001
    })
    const events = await store.readEvents('arun_01A', 0)
    expect(events[0]?.payload).toEqual(payload)
  })

  it('rejects duplicate event seq', async () => {
    const store = setup()
    await store.createRun(runRecord)
    const event = {
      schemaVersion: 'agent-chunk/1' as const,
      eventId: 'aevt_dup',
      runId: 'arun_01A',
      parentRunId: null,
      seq: 1,
      eventHash: 'b'.repeat(64),
      kind: 'usage' as const,
      payload: { kind: 'usage', usage: { inputTokens: 0, outputTokens: 0, costUsd: null } },
      emittedAt: 1
    }
    await store.appendDurable(event)
    await expect(store.appendDurable(event)).rejects.toThrow()
  })

  it('appends parent and child events in one insertion sequence', async () => {
    const { db, store } = setupWithDatabase()
    await store.createRun({ ...runRecord, id: 'arun_parent' })
    await store.createRun({
      ...runRecord,
      id: 'arun_child',
      idempotencyKey: 'child-1',
      parentRunId: 'arun_parent',
      parentSessionId: 'ases_01A',
      depth: 1
    })
    const event = (runId: string, eventId: string, seq: number, parentRunId: string | null) => ({
      schemaVersion: 'agent-chunk/1' as const,
      eventId,
      runId,
      parentRunId,
      seq,
      eventHash: 'd'.repeat(64),
      kind: 'status' as const,
      payload: { kind: 'status', phase: 'thinking' },
      emittedAt: 1000 + seq
    })
    // 单调度器下所有 run 的事件共用同一插入序列；rowid 按到达次序严格递增。
    await store.appendEvent(event('arun_parent', 'aevt_parent_1', 1, null))
    await store.appendEvent(event('arun_child', 'aevt_child_1', 1, 'arun_parent'))
    await store.appendEvent(event('arun_parent', 'aevt_parent_2', 2, null))
    const rows = db.prepare('select rowid, event_id from agent_events order by rowid asc').all() as Array<{
      rowid: number
      event_id: string
    }>
    expect(rows.map((row) => row.event_id)).toEqual(['aevt_parent_1', 'aevt_child_1', 'aevt_parent_2'])
    expect(rows[1]!.rowid).toBeGreaterThan(rows[0]!.rowid)
    expect(rows[2]!.rowid).toBeGreaterThan(rows[1]!.rowid)
  })

  it('records tool invocations and approvals', async () => {
    const store = setup()
    await store.createRun(runRecord)
    await store.recordToolCall({
      id: 'atin_01A',
      runId: 'arun_01A',
      toolId: 'test.tool',
      toolVersion: '1.0.0',
      callId: 'c1',
      inputHash: 'd'.repeat(64),
      outputHash: null,
      status: 'started',
      errorCode: null,
      policyRule: null,
      startedAt: 1001,
      finishedAt: null
    })
    await store.createApproval({
      id: 'aapr_01A',
      runId: 'arun_01A',
      toolCallRecordId: 'atin_01A',
      toolId: 'test.tool',
      toolCallId: 'call_01A',
      status: 'pending',
      requiresProof: true,
      inputHash: 'e'.repeat(64),
      stateHash: 'f'.repeat(64),
      contentHash: '0'.repeat(64),
      createdAt: 1002,
      resolvedAt: null
    })
    const pending = await store.findPendingApproval('arun_01A')
    expect(pending).toMatchObject({
      id: 'aapr_01A',
      toolCallId: 'call_01A',
      requiresProof: true,
      inputHash: 'e'.repeat(64),
      stateHash: 'f'.repeat(64),
      contentHash: '0'.repeat(64)
    })
    expect(await store.getApproval('aapr_01A')).toMatchObject({ status: 'pending' })
    await store.resolveApproval('aapr_01A', 'approved')
    expect(await store.findPendingApproval('arun_01A')).toBeNull()
    expect((await store.getApproval('aapr_01A'))?.status).toBe('approved')
    // 兼容入口也只命中 pending 行：已决审批不会被第二次写入覆盖。
    await store.resolveApproval('aapr_01A', 'denied')
    expect((await store.getApproval('aapr_01A'))?.status).toBe('approved')
  })

  it('persists and claims bounded run inputs in submission order', async () => {
    const store = setup()
    await store.createRun(runRecord)
    for (let index = 0; index < 16; index += 1) {
      await store.enqueueRunInput({
        id: `ainp_${index}`,
        runId: runRecord.id,
        kind: index % 2 === 0 ? 'steer' : 'inject',
        text: `input-${index}`,
        createdAt: 1000 + index
      })
    }
    await expect(
      store.enqueueRunInput({
        id: 'ainp_overflow',
        runId: runRecord.id,
        kind: 'steer',
        text: 'overflow',
        createdAt: 2000
      })
    ).rejects.toMatchObject({ code: 'AGENT_INBOX_FULL' })

    const claimed = await store.claimRunInputs(runRecord.id)
    expect(claimed.map((entry) => entry.text)).toEqual(
      Array.from({ length: 16 }, (_, index) => `input-${index}`)
    )
    await expect(store.claimRunInputs(runRecord.id)).resolves.toEqual(claimed)
    await store.consumeRunInputs(
      runRecord.id,
      claimed.map((entry) => entry.id)
    )
    await expect(store.claimRunInputs(runRecord.id)).resolves.toEqual([])
    await expect(store.countQueuedRunInputs(runRecord.id)).resolves.toBe(0)
  })

  it('expires a pending approval without touching a decided one', async () => {
    const store = setup()
    await store.createRun(runRecord)
    const record = (id: string, status: 'pending' | 'approved') => ({
      id,
      runId: 'arun_01A',
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      status,
      requiresProof: false,
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      createdAt: 1,
      resolvedAt: status === 'approved' ? 4000 : null
    })
    await store.createApproval(record('aapr_expire', 'pending'))
    await store.createApproval(record('aapr_decided', 'approved'))
    await store.expireApproval('aapr_expire')
    await store.expireApproval('aapr_decided')
    expect(await store.getApproval('aapr_expire')).toMatchObject({
      status: 'expired',
      resolvedAt: 5000
    })
    expect(await store.getApproval('aapr_decided')).toMatchObject({
      status: 'approved',
      resolvedAt: 4000
    })
  })

  it('resolves a pending approval and mints its proof in one transaction', async () => {
    const { store, db } = setupWithDatabase()
    await store.createRun(runRecord)
    await store.createApproval({
      id: 'aapr_tx',
      runId: runRecord.id,
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      status: 'pending',
      requiresProof: true,
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      createdAt: 1,
      resolvedAt: null
    })
    const proof = {
      id: 'aprf_tx',
      approvalId: 'aapr_tx',
      toolCallId: 'c1',
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      status: 'minted' as const,
      createdAt: 2,
      expiresAt: 6000,
      consumedAt: null
    }
    await expect(store.resolveApprovalWithProof('aapr_tx', 'approved', proof)).resolves.toEqual({
      kind: 'resolved'
    })
    expect(await store.getApproval('aapr_tx')).toMatchObject({
      status: 'approved',
      resolvedAt: 5000
    })
    expect(await store.findApprovalProof('aprf_tx')).toMatchObject({
      approvalId: 'aapr_tx',
      status: 'minted'
    })

    expect(await store.findApprovalProofByApproval('aapr_tx')).toMatchObject({ id: 'aprf_tx' })
    // 第二次决定的条件更新命中 0 行，proof 插入路径不会执行：无需唯一约束也只有一个 proof。
    await expect(
      store.resolveApprovalWithProof('aapr_tx', 'approved', { ...proof, id: 'aprf_tx_2' })
    ).resolves.toEqual({ kind: 'not_pending', status: 'approved' })
    const count = db
      .prepare('select count(*) as count from agent_approval_proofs where approval_id = ?')
      .get('aapr_tx') as { count: number }
    expect(count.count).toBe(1)
  })

  it('refuses to approve an expired approval and mints no proof', async () => {
    const { store, db } = setupWithDatabase()
    await store.createRun(runRecord)
    await store.createApproval({
      id: 'aapr_late',
      runId: runRecord.id,
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      status: 'pending',
      requiresProof: true,
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      createdAt: 1,
      resolvedAt: null
    })
    await store.expireApproval('aapr_late')
    await expect(
      store.resolveApprovalWithProof('aapr_late', 'approved', {
        id: 'aprf_late',
        approvalId: 'aapr_late',
        toolCallId: 'c1',
        stateHash: 'b'.repeat(64),
        contentHash: 'c'.repeat(64),
        status: 'minted',
        createdAt: 2,
        expiresAt: 6000,
        consumedAt: null
      })
    ).resolves.toEqual({ kind: 'not_pending', status: 'expired' })
    expect(await store.getApproval('aapr_late')).toMatchObject({ status: 'expired' })
    const count = db.prepare('select count(*) as count from agent_approval_proofs').get() as {
      count: number
    }
    expect(count.count).toBe(0)
    await expect(store.resolveApprovalWithProof('missing', 'denied', null)).resolves.toEqual({
      kind: 'not_pending',
      status: null
    })
  })

  it('mints and consumes a proof once', async () => {
    const store = setup()
    await store.createRun(runRecord)
    await store.createApproval({
      id: 'aapr_1',
      runId: runRecord.id,
      toolCallRecordId: 'atin_1',
      toolId: 't',
      toolCallId: 'c1',
      status: 'pending',
      requiresProof: true,
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      createdAt: 1,
      resolvedAt: null
    })
    await store.createApprovalProof({
      id: 'aprf_1',
      approvalId: 'aapr_1',
      toolCallId: 'c1',
      stateHash: 'a'.repeat(64),
      contentHash: 'b'.repeat(64),
      status: 'minted',
      createdAt: 2,
      expiresAt: 6000,
      consumedAt: null
    })
    expect(await store.findApprovalProof('aprf_1')).toMatchObject({
      id: 'aprf_1',
      approvalId: 'aapr_1',
      toolCallId: 'c1',
      stateHash: 'a'.repeat(64),
      contentHash: 'b'.repeat(64),
      status: 'minted',
      consumedAt: null
    })
    await store.consumeApprovalProof('aprf_1', {
      toolCallId: 'c1',
      stateHash: 'a'.repeat(64),
      contentHash: 'b'.repeat(64)
    })
    expect(await store.findApprovalProof('aprf_1')).toMatchObject({
      status: 'consumed',
      consumedAt: 5000
    })
    await expect(
      store.consumeApprovalProof('aprf_1', {
        toolCallId: 'c1',
        stateHash: 'a'.repeat(64),
        contentHash: 'b'.repeat(64)
      })
    ).rejects.toMatchObject({ code: 'AGENT_APPROVAL_PROOF_REUSED' })
  })

  it('rejects an expired proof and a proof with different bindings', async () => {
    const store = setup()
    await store.createRun(runRecord)
    const seed = async (id: string, expiresAt: number) => {
      await store.createRun({
        ...runRecord,
        id: `arun_${id}`,
        sessionId: `ases_${id}`,
        idempotencyKey: `k-${id}`
      })
      await store.createApproval({
        id: `aapr_${id}`,
        runId: `arun_${id}`,
        toolCallRecordId: 'atin_1',
        toolId: 't',
        toolCallId: 'c1',
        status: 'pending',
        requiresProof: true,
        inputHash: 'a'.repeat(64),
        stateHash: 'b'.repeat(64),
        contentHash: 'c'.repeat(64),
        createdAt: 1,
        resolvedAt: null
      })
      await store.createApprovalProof({
        id,
        approvalId: `aapr_${id}`,
        toolCallId: 'c1',
        stateHash: 'a'.repeat(64),
        contentHash: 'b'.repeat(64),
        status: 'minted',
        createdAt: 2,
        expiresAt,
        consumedAt: null
      })
    }
    await seed('aprf_expired', 100)
    await expect(
      store.consumeApprovalProof('aprf_expired', {
        toolCallId: 'c1',
        stateHash: 'a'.repeat(64),
        contentHash: 'b'.repeat(64)
      })
    ).rejects.toMatchObject({ code: 'AGENT_APPROVAL_EXPIRED' })

    await seed('aprf_mismatch', 6000)
    await expect(
      store.consumeApprovalProof('aprf_mismatch', {
        toolCallId: 'c2',
        stateHash: 'a'.repeat(64),
        contentHash: 'b'.repeat(64)
      })
    ).rejects.toMatchObject({ code: 'AGENT_APPROVAL_SCOPE_MISMATCH' })

    await expect(
      store.consumeApprovalProof('aprf_missing', {
        toolCallId: 'c1',
        stateHash: 'a'.repeat(64),
        contentHash: 'b'.repeat(64)
      })
    ).rejects.toMatchObject({ code: 'AGENT_APPROVAL_PROOF_INVALID' })
  })

  it('creates a prepared invocation and advances its status', async () => {
    const { store, db } = setupWithDatabase()
    await store.createRun(runRecord)
    await store.recordToolCall({
      id: 'atin_1',
      runId: runRecord.id,
      toolId: 't',
      toolVersion: '1.0.0',
      callId: 'c1',
      inputHash: 'a'.repeat(64),
      outputHash: null,
      status: 'prepared',
      errorCode: null,
      policyRule: null,
      startedAt: 1,
      finishedAt: null
    })
    await store.updateToolCallStatus('atin_1', 'succeeded', {
      outputHash: 'b'.repeat(64),
      errorCode: null,
      finishedAt: 2
    })
    const row = db
      .prepare('select status, output_hash from agent_tool_invocations where id = ?')
      .get('atin_1') as { status: string; output_hash: string }
    expect(row.status).toBe('succeeded')
    expect(row.output_hash).toBe('b'.repeat(64))
  })

  it('records a denied tool call with its policy rule and call id', async () => {
    const { store, db } = setupWithDatabase()
    await store.createRun(runRecord)
    await store.recordDeniedToolCall({
      id: 'atin_denied',
      runId: runRecord.id,
      toolId: 'test.tool',
      toolVersion: '1.0.0',
      callId: 'call_denied',
      inputHash: 'c'.repeat(64),
      outputHash: null,
      status: 'denied',
      errorCode: 'AGENT_TOOL_NOT_ALLOWED',
      policyRule: 'TOOL_SCOPE_DENIED',
      startedAt: 3,
      finishedAt: 4
    })
    const row = db
      .prepare('select status, policy_rule, call_id from agent_tool_invocations where id = ?')
      .get('atin_denied') as { status: string; policy_rule: string; call_id: string }
    expect(row.status).toBe('denied')
    expect(row.policy_rule).toBe('TOOL_SCOPE_DENIED')
    expect(row.call_id).toBe('call_denied')
  })

  it('keeps a terminal invocation from regressing', async () => {
    const { store, db } = setupWithDatabase()
    await store.createRun(runRecord)
    await store.recordToolCall({
      id: 'atin_1',
      runId: runRecord.id,
      toolId: 't',
      toolVersion: '1.0.0',
      callId: 'c1',
      inputHash: 'a'.repeat(64),
      outputHash: null,
      status: 'prepared',
      errorCode: null,
      policyRule: null,
      startedAt: 1,
      finishedAt: null
    })
    await store.updateToolCallStatus('atin_1', 'succeeded', {
      outputHash: 'b'.repeat(64),
      errorCode: null,
      finishedAt: 2
    })
    await store.updateToolCallStatus('atin_1', 'failed', {
      errorCode: 'LATE_FAILURE',
      finishedAt: 3
    })
    const row = db
      .prepare('select status, output_hash, error_code, finished_at from agent_tool_invocations where id = ?')
      .get('atin_1') as {
      status: string
      output_hash: string
      error_code: string | null
      finished_at: number
    }
    expect(row.status).toBe('succeeded')
    expect(row.output_hash).toBe('b'.repeat(64))
    expect(row.error_code).toBeNull()
    expect(row.finished_at).toBe(2)
  })

  it('rejects status transitions outside the run state machine', async () => {
    const store = setup()
    await store.createRun(runRecord)
    await store.updateRun('arun_01A', { status: 'running' })
    await store.updateRun('arun_01A', { status: 'completed' })
    await expect(store.updateRun('arun_01A', { status: 'running' })).rejects.toMatchObject({
      code: 'AGENT_STATE_TRANSITION_INVALID'
    })
  })

  it('records skill bindings per run in creation order', async () => {
    const store = setup()
    await store.createRun(runRecord)
    await store.recordSkillBinding({
      id: 'skbd_later',
      runId: runRecord.id,
      skillId: 'layer-helper',
      skillVersion: '1.0.0',
      skillHash: 'a'.repeat(64),
      status: 'active',
      createdAt: 2000
    })
    await store.recordSkillBinding({
      id: 'skbd_earlier',
      runId: runRecord.id,
      skillId: 'color-helper',
      skillVersion: '2.1.0',
      skillHash: 'b'.repeat(64),
      status: 'pending_reapproval',
      createdAt: 1000
    })
    await expect(store.listSkillBindings(runRecord.id)).resolves.toEqual([
      {
        id: 'skbd_earlier',
        runId: runRecord.id,
        skillId: 'color-helper',
        skillVersion: '2.1.0',
        skillHash: 'b'.repeat(64),
        status: 'pending_reapproval',
        createdAt: 1000
      },
      {
        id: 'skbd_later',
        runId: runRecord.id,
        skillId: 'layer-helper',
        skillVersion: '1.0.0',
        skillHash: 'a'.repeat(64),
        status: 'active',
        createdAt: 2000
      }
    ])
    await expect(store.listSkillBindings('arun_missing')).resolves.toEqual([])
  })

  it('streams live events until a terminal status', async () => {
    const store = setup()
    await store.createRun(runRecord)
    const iterator = store.subscribe('arun_01A')[Symbol.asyncIterator]()
    const live = iterator.next()
    store.appendLive({
      runId: 'arun_01A',
      kind: 'message.delta',
      payload: { kind: 'message.delta', text: 'hi' },
      emittedAt: 1001
    })
    expect((await live).value).toMatchObject({ kind: 'live', event: { kind: 'message.delta' } })
    const status = iterator.next()
    store.publishStatus('arun_01A', 'completed')
    expect((await status).value).toEqual({ kind: 'status', status: 'completed' })
    expect((await iterator.next()).done).toBe(true)
  })
})

describe('worker leases', () => {
  const leasedRun = {
    ...runRecord,
    id: 'arun_lease',
    sessionId: 'ases_lease',
    idempotencyKey: 'k-lease'
  }

  it('grants, renews and releases only to the matching owner', async () => {
    const store = setup()
    await store.createRun(leasedRun)

    expect(await store.acquireLease('arun_lease', 'worker-a', 6000)).toBe(true)
    // 未过期租约被其它 worker 持有时不能再授予。
    expect(await store.acquireLease('arun_lease', 'worker-b', 7000)).toBe(false)
    // 同一 owner 重复获取是幂等续期。
    expect(await store.acquireLease('arun_lease', 'worker-a', 9000)).toBe(true)
    expect(await store.getRun('arun_lease')).toMatchObject({
      leaseOwner: 'worker-a',
      leaseExpiresAt: 9000
    })

    expect(await store.renewLease('arun_lease', 'worker-b', 12000)).toBe(false)
    expect(await store.renewLease('arun_lease', 'worker-a', 12000)).toBe(true)
    expect((await store.getRun('arun_lease'))?.leaseExpiresAt).toBe(12000)

    // 非 owner 的释放不能抹掉当前租约。
    await store.releaseLease('arun_lease', 'worker-b')
    expect((await store.getRun('arun_lease'))?.leaseOwner).toBe('worker-a')
    await store.releaseLease('arun_lease', 'worker-a')
    expect(await store.getRun('arun_lease')).toMatchObject({
      leaseOwner: null,
      leaseExpiresAt: null
    })

    // 释放后其它 worker 立即可以接管，无需等待 TTL。
    expect(await store.acquireLease('arun_lease', 'worker-b', 13000)).toBe(true)
    expect((await store.getRun('arun_lease'))?.leaseOwner).toBe('worker-b')
  })

  it('lets another worker take over only after the lease expires', async () => {
    const store = setup()
    await store.createRun(leasedRun)

    // 存储时钟是 5000：到期时间等于当前时间视为已过期。
    expect(await store.acquireLease('arun_lease', 'worker-a', 5000)).toBe(true)
    expect(await store.acquireLease('arun_lease', 'worker-b', 9000)).toBe(true)
    expect(await store.getRun('arun_lease')).toMatchObject({
      leaseOwner: 'worker-b',
      leaseExpiresAt: 9000
    })

    // 转手后原 worker 既不能续约也不能释放新持有者的租约。
    expect(await store.renewLease('arun_lease', 'worker-a', 15000)).toBe(false)
    await store.releaseLease('arun_lease', 'worker-a')
    expect((await store.getRun('arun_lease'))?.leaseOwner).toBe('worker-b')
  })

  it('refuses to renew an expired lease even for its owner', async () => {
    const store = setup()
    await store.createRun(leasedRun)

    // 到期时间早于存储时钟 5000：租约已过期，原持有者也不能续约复活。
    expect(await store.acquireLease('arun_lease', 'worker-a', 4000)).toBe(true)
    expect(await store.renewLease('arun_lease', 'worker-a', 9000)).toBe(false)
    expect((await store.getRun('arun_lease'))?.leaseExpiresAt).toBe(4000)
  })

  it('exposes lease fields to the startup scan and ignores unknown runs', async () => {
    const store = setup()
    await store.createRun(leasedRun)
    await store.acquireLease('arun_lease', 'worker-a', 9000)

    const nonTerminal = await store.listNonTerminalRuns()
    expect(nonTerminal).toHaveLength(1)
    expect(nonTerminal[0]).toMatchObject({
      id: 'arun_lease',
      leaseOwner: 'worker-a',
      leaseExpiresAt: 9000
    })

    expect(await store.acquireLease('arun_missing', 'worker-a', 9000)).toBe(false)
    expect(await store.renewLease('arun_missing', 'worker-a', 9000)).toBe(false)
    await expect(store.releaseLease('arun_missing', 'worker-a')).resolves.toBeUndefined()
  })
})

describe('agent message delta merging', () => {
  const liveDelta = (runId: string, text: string): LiveAgentEvent => ({
    runId,
    kind: 'message.delta',
    payload: { kind: 'message.delta', text },
    emittedAt: 1000
  })

  const durableEvent = (
    runId: string,
    seq: number,
    kind: PersistedAgentEvent['kind'],
    payload: unknown
  ): PersistedAgentEvent => ({
    schemaVersion: 'agent-chunk/1',
    eventId: `aevt_${seq}_${kind.replace(/\./g, '_')}`,
    runId,
    parentRunId: null,
    seq,
    eventHash: 'e'.repeat(64),
    kind,
    payload,
    emittedAt: 1000 + seq
  })

  it('merges consecutive deltas into a single assistant row', async () => {
    const { db, store } = setupWithDatabase()
    await store.createRun(runRecord)
    store.appendLive(liveDelta(runRecord.id, '你'))
    store.appendLive(liveDelta(runRecord.id, '好'))
    store.appendLive(liveDelta(runRecord.id, '！'))

    expect(await store.listMessages(runRecord.id)).toEqual([
      { role: 'assistant', content: { text: '你好！' } }
    ])
    const rows = db
      .prepare('select count(*) as count from agent_messages where run_id = ?')
      .get(runRecord.id) as { count: number }
    expect(rows.count).toBe(1)
  })

  it('starts a new assistant row after a tool call boundary', async () => {
    const store = setup()
    await store.createRun(runRecord)
    store.appendLive(liveDelta(runRecord.id, 'before'))
    await store.appendDurable(
      durableEvent(runRecord.id, 1, 'tool.call.requested', {
        kind: 'tool.call.requested',
        call: { id: 'call_1', name: 'test.echo', argumentsJson: '{}' }
      })
    )
    store.appendLive(liveDelta(runRecord.id, 'after'))

    expect(await store.listMessages(runRecord.id)).toEqual([
      { role: 'assistant', content: { text: 'before' } },
      { role: 'assistant', content: { text: 'after' } }
    ])
  })

  it('closes the open turn on user.message', async () => {
    const store = setup()
    await store.createRun(runRecord)
    store.appendLive(liveDelta(runRecord.id, 'answer'))
    await store.appendDurable(
      durableEvent(runRecord.id, 1, 'user.message', {
        kind: 'user.message',
        message: { text: 'next question', images: [] },
        source: 'input',
        contextHash: 'd'.repeat(64)
      })
    )
    store.appendLive(liveDelta(runRecord.id, 'reply'))

    expect(await store.listMessages(runRecord.id)).toEqual([
      { role: 'assistant', content: { text: 'answer' } },
      { role: 'assistant', content: { text: 'reply' } }
    ])
  })

  it('closes the turn on durable assistant.message without rewriting it', async () => {
    const store = setup()
    await store.createRun(runRecord)
    store.appendLive(liveDelta(runRecord.id, 'strea'))
    store.appendLive(liveDelta(runRecord.id, 'med'))
    await store.appendDurable(
      durableEvent(runRecord.id, 1, 'assistant.message', {
        kind: 'assistant.message',
        text: 'streamed',
        toolCalls: [],
        requestHash: 'a'.repeat(64),
        toolSchemaHash: 'b'.repeat(64),
        request: {
          connectionId: 'conn_1',
          modelId: 'm',
          maxTokens: 100,
          responseFormat: null,
          systemHash: 'c'.repeat(64),
          contextHash: 'd'.repeat(64)
        }
      })
    )
    store.appendLive(liveDelta(runRecord.id, 'next'))

    expect(await store.listMessages(runRecord.id)).toEqual([
      { role: 'assistant', content: { text: 'streamed' } },
      { role: 'assistant', content: { text: 'next' } }
    ])
    // 持久事件仍是事实来源：合并只写实时投影，不改写已落库的 assistant.message。
    const durable = (await store.readEvents(runRecord.id, 0)).find(
      (event) => event.kind === 'assistant.message'
    )
    expect(durable?.payload).toMatchObject({ kind: 'assistant.message', text: 'streamed' })
  })

  it('closes the open turn when the run settles', async () => {
    const store = setup()
    await store.createRun(runRecord)
    store.appendLive(liveDelta(runRecord.id, 'first'))
    await store.updateRun(runRecord.id, { status: 'running' })
    await store.updateRun(runRecord.id, { status: 'completed' })
    store.appendLive(liveDelta(runRecord.id, 'second'))

    expect(await store.listMessages(runRecord.id)).toEqual([
      { role: 'assistant', content: { text: 'first' } },
      { role: 'assistant', content: { text: 'second' } }
    ])
  })

  it('broadcasts a delta even when the merge target run is unknown', async () => {
    const store = setup()
    const items: AgentStreamItem[] = []
    const collected = (async () => {
      for await (const item of store.subscribe('arun_missing')) {
        items.push(item)
        break
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, 10))

    // 未知 run 的合并写入被外键拒绝：实时投影失败不能吞掉广播本身。
    expect(() => store.appendLive(liveDelta('arun_missing', 'x'))).not.toThrow()
    await collected
    expect(items).toEqual([
      { kind: 'live', event: expect.objectContaining({ runId: 'arun_missing', kind: 'message.delta' }) }
    ])
  })
})
