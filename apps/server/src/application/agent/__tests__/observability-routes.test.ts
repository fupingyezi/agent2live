import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import {
  newId,
  type AgentAuditRunList,
  type AgentDefinitionDebugDto,
  type AgentRunMonitorSnapshot,
  type AgentRunReplayBundle,
  type AgentSessionReplayBundle
} from '@agent2live/contracts'
import {
  chainEventHash,
  type AgentHarness,
  type EnvelopeDraft,
  type PersistedAgentEvent,
  type ToolSideEffect
} from '@agent2live/agent-runtime'
import { buildApp } from '../../../app/app'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { systemClock } from '../../../platform/services/clock'
import type { Services } from '../../../app/container'
import { createAgentStore, type AgentStore } from '../store'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const definitions: AgentDefinitionDebugDto[] = [
  {
    id: 'test.agent',
    version: '1.0.0',
    executionMode: 'model',
    systemPolicy: 'test policy',
    allowedTools: ['document.read'],
    toolSideEffects: [{ toolId: 'document.read', sideEffect: 'read' }],
    proposalSchema: 'test-proposal/1',
    ambiguityPolicy: 'fail_with_questions',
    projection: null,
    limits: { maxWallTimeMs: 60_000, tokenBudget: 10_000 },
    internal: false
  }
]

function sideEffectOf(toolId: string): ToolSideEffect | null {
  return toolId === 'document.read' ? 'read' : null
}

interface TestApp {
  base: string
  store: AgentStore
}

async function startApp(options: { expose?: boolean } = {}): Promise<TestApp> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-audit-'))
  const db = openDatabase(join(dir, 'app.sqlite'))
  migrate(db, migrations)
  const store = createAgentStore({ db, clock: systemClock })
  const app = buildApp({
    token: 't',
    db,
    exposeDefinitionDebug: options.expose ?? true,
    services: {
      agent: {
        harness: {} as AgentHarness,
        store,
        listAgentDefinitions: () => definitions,
        sideEffectOf
      }
    } as unknown as Services
  })
  cleanups.push(async () => {
    await app.close()
    db.close()
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return { base: `http://127.0.0.1:${address.port}`, store }
}

async function getJson<T>(base: string, path: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`, { headers: { authorization: 'Bearer t' } })
  return { status: response.status, body: (await response.json()) as T }
}

interface EventSpec {
  kind: PersistedAgentEvent['kind']
  payload: Record<string, unknown>
  at: number
}

async function appendEvents(store: AgentStore, runId: string, specs: readonly EventSpec[]): Promise<void> {
  let prevHash: string | null = null
  for (const [index, spec] of specs.entries()) {
    const seq = index + 1
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/1',
      eventId: `aevt_${runId}_${seq}`,
      runId,
      parentRunId: null,
      seq,
      emittedAt: spec.at,
      kind: spec.kind,
      payload: { kind: spec.kind, ...spec.payload }
    }
    const eventHash = chainEventHash(prevHash, draft)
    await store.appendDurable({ ...draft, eventHash })
    prevHash = eventHash
  }
}

const toolCallSpecs: EventSpec[] = [
  {
    kind: 'assistant.message',
    payload: {
      text: '读取文档',
      toolCalls: [
        { id: 'call_1', name: 'document.read', argumentsJson: '{"path":"/tmp/a","token":"secret"}' }
      ]
    },
    at: 1100
  },
  {
    kind: 'tool.call.requested',
    payload: {
      call: { id: 'call_1', name: 'document.read', argumentsJson: '{"path":"/tmp/a","token":"secret"}' }
    },
    at: 1200
  },
  {
    kind: 'tool.call.prepared',
    payload: { callId: 'call_1', inputHash: 'b'.repeat(64), schemaHash: 'c'.repeat(64) },
    at: 1210
  },
  {
    kind: 'tool.call.decided',
    payload: { callId: 'call_1', outcome: 'allow', rule: 'DEFAULT_ALLOW' },
    at: 1220
  },
  {
    kind: 'tool.result',
    payload: { callId: 'call_1', result: { ok: true, output: { value: 1 } } },
    at: 1300
  }
]

async function seedSession(store: AgentStore): Promise<string> {
  const sessionId = newId('agentSession')
  await store.ensureSession({
    id: sessionId,
    surface: 'agent.debug',
    scope: { kind: 'test', id: sessionId },
    title: '审计测试',
    titleSource: 'auto',
    state: { draft: '', model: null, scrollTop: 0 },
    createdAt: 1000
  })
  return sessionId
}

async function seedRun(
  store: AgentStore,
  input: {
    runId?: string
    sessionId: string
    createdAt: number
    finishedAt: number
    parentRunId?: string | null
    depth?: number
    status?: 'completed' | 'failed'
    errorCode?: string | null
  }
): Promise<string> {
  const runId = input.runId ?? newId('agentRun')
  await store.createRun({
    id: runId,
    sessionId: input.sessionId,
    parentRunId: input.parentRunId ?? null,
    parentSessionId: null,
    depth: input.depth ?? 0,
    definitionId: 'test.agent',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 'scope' },
    inputHash: 'a'.repeat(64),
    context: {},
    baseHashes: {},
    provider: { connectionId: 'conn_1', modelId: 'model_1' },
    idempotencyKey: runId,
    createdAt: input.createdAt
  })
  await store.updateRun(runId, { status: 'running' })
  await store.updateRun(runId, {
    status: input.status ?? 'completed',
    finishedAt: input.finishedAt,
    errorCode: input.errorCode ?? null
  })
  return runId
}

describe('agent audit run list', () => {
  it('lists recent runs newest first with status and session filters', async () => {
    const { base, store } = await startApp()
    const sessionId = await seedSession(store)
    const otherSessionId = await seedSession(store)
    const first = await seedRun(store, { sessionId, createdAt: 1000, finishedAt: 1500 })
    const second = await seedRun(store, {
      sessionId,
      createdAt: 2000,
      finishedAt: 2500,
      status: 'failed',
      errorCode: 'AGENT_BUDGET_TOKENS'
    })
    await seedRun(store, { sessionId: otherSessionId, createdAt: 3000, finishedAt: 3500 })

    const all = await getJson<AgentAuditRunList>(base, '/api/v1/agent-audit/runs')
    expect(all.status).toBe(200)
    expect(all.body.items.map((item) => item.id)[0]).not.toBe(first)
    expect(all.body.items).toHaveLength(3)
    expect(all.body.items.map((item) => item.id)).toContain(second)
    const childRunId = await seedRun(store, {
      sessionId,
      parentRunId: first,
      depth: 1,
      createdAt: 2100,
      finishedAt: 2200
    })
    const rootsOnly = await getJson<AgentAuditRunList>(base, '/api/v1/agent-audit/runs?rootsOnly=true')
    expect(rootsOnly.body.items.map((item) => item.id)).not.toContain(childRunId)
    expect(rootsOnly.body.items).toHaveLength(3)
    const failed = await getJson<AgentAuditRunList>(
      base,
      '/api/v1/agent-audit/runs?status=failed&sessionId=' + encodeURIComponent(sessionId)
    )
    expect(failed.body.items).toHaveLength(1)
    expect(failed.body.items[0]).toMatchObject({
      id: second,
      sessionId,
      status: 'failed',
      errorCode: 'AGENT_BUDGET_TOKENS',
      durationMs: 500
    })
    const invalid = await getJson<unknown>(base, '/api/v1/agent-audit/runs?status=unknown')
    expect(invalid.status).toBe(400)
  })

  it('keeps audit routes unregistered when the debug console flag is off', async () => {
    const { base } = await startApp({ expose: false })
    const listed = await getJson<unknown>(base, '/api/v1/agent-audit/runs')
    expect(listed.status).toBe(404)
  })
})

describe('agent audit run monitor', () => {
  it('projects a run monitor snapshot with limits, tools and action entries', async () => {
    const { base, store } = await startApp()
    const sessionId = await seedSession(store)
    const runId = await seedRun(store, { sessionId, createdAt: 1000, finishedAt: 2000 })
    await appendEvents(store, runId, toolCallSpecs)

    const monitor = await getJson<AgentRunMonitorSnapshot>(base, `/api/v1/agent-audit/runs/${runId}/monitor`)
    expect(monitor.status).toBe(200)
    expect(monitor.body.run).toMatchObject({
      id: runId,
      sessionId,
      definitionId: 'test.agent',
      definitionVersion: '1.0.0',
      durationMs: 1000
    })
    expect(monitor.body.budget).toMatchObject({
      stepsUsed: 0,
      toolCallsUsed: 1,
      tokenBudget: 10_000,
      maxBudgetUsd: null,
      maxWallTimeMs: 60_000
    })
    expect(monitor.body.recent.map((entry) => entry.eventType)).toEqual([
      'plan',
      'tool_call',
      'decision',
      'tool_result'
    ])
    const toolCall = monitor.body.recent.find((entry) => entry.eventType === 'tool_call')!
    expect(toolCall.toolCall).toMatchObject({
      tool: 'document.read',
      riskLevel: 'read',
      decision: 'allowed'
    })
    expect((toolCall.toolCall!.sanitizedArgs as Record<string, unknown>).token).toBe('[redacted]')
    expect(monitor.body.tools.byTool).toEqual([{ tool: 'document.read', total: 1, blocked: 0, failed: 0 }])
    expect(monitor.body.guardrails.totalBlocks).toBe(0)
    expect(monitor.body.lastSeq).toBe(toolCallSpecs.length)

    const missing = await getJson<unknown>(base, '/api/v1/agent-audit/runs/arun_missing/monitor')
    expect(missing.status).toBe(404)
  })
})

describe('agent audit run replay', () => {
  it('returns run replay bundles with action log, timeline, report and integrity', async () => {
    const { base, store } = await startApp()
    const sessionId = await seedSession(store)
    const runId = await seedRun(store, { sessionId, createdAt: 1000, finishedAt: 2000 })
    await appendEvents(store, runId, toolCallSpecs)
    await store.createApproval({
      id: newId('agentApproval'),
      runId,
      toolCallRecordId: 'atin_1',
      toolId: 'document.read',
      toolCallId: 'call_1',
      status: 'approved',
      inputHash: 'b'.repeat(64),
      createdAt: 1150,
      resolvedAt: 1170
    })

    const replay = await getJson<AgentRunReplayBundle>(base, `/api/v1/agent-audit/runs/${runId}/replay`)
    expect(replay.status).toBe(200)
    expect(replay.body.integrity).toEqual({ ok: true })
    expect(replay.body.actionLog.map((entry) => entry.eventType)).toEqual([
      'plan',
      'approval',
      'tool_call',
      'decision',
      'tool_result'
    ])
    expect(replay.body.timeline).toHaveLength(toolCallSpecs.length + 1)
    expect(replay.body.report).toMatchObject({
      sessionId,
      runId,
      totalEvents: toolCallSpecs.length,
      toolCalls: 1,
      blockedTools: 0,
      errors: 0
    })
    expect(replay.body.report.approvals).toEqual({ pending: 0, approved: 1, denied: 0, expired: 0 })
  })
})

describe('agent audit session replay', () => {
  it('aggregates session replay including child runs and the session report', async () => {
    const { base, store } = await startApp()
    const sessionId = await seedSession(store)
    const rootRunId = await seedRun(store, { sessionId, createdAt: 1000, finishedAt: 2000 })
    const childSessionId = await seedSession(store)
    const childRunId = await seedRun(store, {
      sessionId: childSessionId,
      parentRunId: rootRunId,
      depth: 1,
      createdAt: 1100,
      finishedAt: 1900
    })
    await appendEvents(store, rootRunId, toolCallSpecs)
    await appendEvents(store, childRunId, [
      { kind: 'error', payload: { code: 'SYS_FAIL', retryable: false }, at: 1200 }
    ])

    const replay = await getJson<AgentSessionReplayBundle>(
      base,
      `/api/v1/agent-audit/sessions/${sessionId}/replay`
    )
    expect(replay.status).toBe(200)
    expect(replay.body.sessionId).toBe(sessionId)
    expect(replay.body.runs.map((bundle) => bundle.run.id)).toEqual([rootRunId, childRunId])
    expect(replay.body.runs[1]!.run.parentRunId).toBe(rootRunId)
    expect(replay.body.report).toMatchObject({
      sessionId,
      runId: null,
      totalEvents: toolCallSpecs.length + 1,
      toolCalls: 1,
      blockedTools: 0,
      errors: 1
    })

    const missing = await getJson<unknown>(base, '/api/v1/agent-audit/sessions/ases_missing/replay')
    expect(missing.status).toBe(404)
  })
})
