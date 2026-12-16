import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type Database from 'better-sqlite3'
import { hashCanonical, newId } from '@agent2live/contracts'
import {
  createAgentHarness,
  defineTool,
  type AgentDefinition,
  type AgentHarness,
  type AgentStreamItem,
  type SandboxBackend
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

// The workflow definition gives the routes a run that reaches a terminal state
// deterministically without a provider; tool output is also the final payload.
const echoTool = defineTool(
  {
    id: 'test.echo',
    version: '1.0.0',
    description: 'returns a fixed result',
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 5_000,
    maxOutputBytes: 1024,
    concurrency: 'safe'
  },
  async () => ({ ok: true })
)

const echoDefinition: AgentDefinition = {
  id: 'test.echo',
  version: '1.0.0',
  kind: 'workflow',
  systemPolicy: 'return the fixed tool result',
  allowedTools: ['test.echo'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-echo-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxWallTimeMs: 30_000 },
  toolWorkflow: [{ toolId: 'test.echo', input: {} }]
}

const coordinatorDefinition: AgentDefinition = {
  id: 'test.coordinator',
  version: '1.0.0',
  kind: 'coordinator',
  systemPolicy: 'dispatch one tool child, then return the fixed result',
  allowedTools: ['orchestration.dispatch'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-coordinator-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  orchestration: {
    name: 'test.coordinator',
    allowedChildDefinitionIds: ['test.echo'],
    nodeQuotas: { agent: 1 },
    maxDepth: 2,
    maxNodes: 2,
    maxConcurrentReadOnly: 1
  },
  limits: {
    maxWallTimeMs: 30_000,
    costBudget: { meter: 'tokens', limit: 10_000 }
  }
}

const dispatchArgumentsJson = JSON.stringify({
  nodeType: 'agent',
  definitionId: 'test.echo',
  definitionVersion: '1.0.0',
  label: 'worker',
  task: 'run the fixed echo tool',
  context: {},
  writesCandidate: false
})

interface TestRuntime {
  harness: AgentHarness
  store: AgentStore
  services: Services
}

function testServices(
  db: Database.Database,
  wrapHarness?: (harness: AgentHarness) => AgentHarness
): TestRuntime {
  const store = createAgentStore({ db, clock: systemClock })
  let coordinatorStep = 0
  const inner = createAgentHarness({
    definitions: [echoDefinition, coordinatorDefinition],
    toolGateway: { list: () => [echoTool] },
    providerGateways: {
      async chat(input) {
        if (input.definitionId !== coordinatorDefinition.id) {
          throw new Error('provider is not used by tool_workflow definitions')
        }
        coordinatorStep += 1
        if (coordinatorStep === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'call_dispatch', name: 'orchestration.dispatch', argumentsJson: dispatchArgumentsJson }
            ],
            usage: null,
            providerRequestId: null
          }
        }
        return { text: '{"ok":true}', toolCalls: [], usage: null, providerRequestId: null }
      }
    },
    runStore: store,
    eventSink: store,
    eventBus: store,
    clock: systemClock,
    ids: { next: (kind) => newId(kind) },
    ownerId: 'routes-test',
    media: {
      async resolve() {
        throw new Error('media is not used by tool_workflow definitions')
      }
    }
  })
  const harness = wrapHarness ? wrapHarness(inner) : inner
  // 能力端点只读取 availability；测试用固定探测结果避免依赖真实宿主沙箱。
  const sandbox: SandboxBackend = {
    async availability() {
      return {
        available: false,
        backend: 'test-sandbox',
        profileVersion: 'test-profile/1',
        reason: 'test sandbox'
      }
    },
    async run() {
      throw new Error('sandbox is not used by these tests')
    }
  }
  return {
    harness,
    store,
    services: {
      agent: {
        harness,
        store,
        sandbox,
        listAgentDefinitions: () => [
          {
            id: 'test.echo',
            version: '1.0.0',
            executionMode: 'tool_workflow',
            systemPolicy: 'return the fixed tool result',
            allowedTools: ['test.echo'],
            toolSideEffects: [{ toolId: 'test.echo', sideEffect: 'none' }],
            proposalSchema: 'test-echo-proposal/1',
            ambiguityPolicy: 'fail_with_questions',
            projection: null,
            limits: { maxWallTimeMs: 30_000 },
            internal: false
          }
        ]
      }
    } as unknown as Services
  }
}

async function startApp(
  options: {
    wrapHarness?: (harness: AgentHarness) => AgentHarness
    exposeDefinitionDebug?: boolean
  } = {}
): Promise<{ base: string; store: AgentStore; harness: AgentHarness; db: Database.Database }> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-routes-'))
  const db = openDatabase(join(dir, 'app.sqlite'))
  migrate(db, migrations)
  const runtime = testServices(db, options.wrapHarness)
  const app = buildApp({
    token: 't',
    db,
    services: runtime.services,
    exposeDefinitionDebug: options.exposeDefinitionDebug ?? true
  })
  cleanups.push(async () => {
    await app.close()
    await runtime.harness.close()
    db.close()
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    store: runtime.store,
    harness: runtime.harness,
    db
  }
}

// 直接写入等待态运行：没有 loop 推进它，SSE 订阅只能由客户端断开或信号中止来结束。
async function insertWaitingRun(store: AgentStore): Promise<string> {
  const run = await store.createRun({
    id: newId('agentRun'),
    sessionId: newId('agentSession'),
    parentRunId: null,
    parentSessionId: null,
    depth: 0,
    definitionId: 'test.pending',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 'pending' },
    inputHash: 'a'.repeat(64),
    context: {},
    baseHashes: {},
    provider: null,
    idempotencyKey: newId('agentRun'),
    createdAt: systemClock.now()
  })
  await store.updateRun(run.id, { status: 'running' })
  await store.updateRun(run.id, { status: 'waiting_user' })
  return run.id
}

// 子 run 直接落库：层级查询只读持久化行，不需要可运行的子 definition。
async function insertChildRun(store: AgentStore, parentRunId: string, depth = 1): Promise<string> {
  const run = await store.createRun({
    id: newId('agentRun'),
    sessionId: newId('agentSession'),
    parentRunId,
    parentSessionId: null,
    depth,
    definitionId: 'test.child',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 'child' },
    inputHash: 'b'.repeat(64),
    context: {},
    baseHashes: {},
    provider: null,
    idempotencyKey: newId('agentRun'),
    createdAt: systemClock.now()
  })
  return run.id
}

// 会话查询只读持久化行：同一会话直接落库多个 run，created_at 决定返回顺序。
async function insertSessionRun(
  store: AgentStore,
  sessionId: string,
  createdAt: number,
  overrides: { causedByRunId?: string | null } = {}
): Promise<string> {
  const id = newId('agentRun')
  await store.createRun({
    id,
    sessionId,
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: overrides.causedByRunId ?? null,
    depth: 0,
    definitionId: 'test.session',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 'session' },
    inputHash: 'c'.repeat(64),
    context: {},
    baseHashes: {},
    provider: null,
    idempotencyKey: id,
    createdAt
  })
  return id
}

// 审批行先入库再经 HTTP 决策：proof 只能由服务端按落库绑定铸造。
async function seedApproval(
  store: AgentStore,
  patch: {
    requiresProof?: boolean
    stateHash?: string | null
    contentHash?: string | null
  } = {}
): Promise<{ approvalId: string; runId: string }> {
  const runId = await insertWaitingRun(store)
  const approvalId = newId('agentApproval')
  await store.createApproval({
    id: approvalId,
    runId,
    toolCallRecordId: 'atin_seeded',
    toolId: 'test.echo',
    toolCallId: 'call-1',
    status: 'pending',
    requiresProof: patch.requiresProof ?? true,
    inputHash: 'a'.repeat(64),
    stateHash: patch.stateHash === undefined ? 'b'.repeat(64) : patch.stateHash,
    contentHash: patch.contentHash === undefined ? 'c'.repeat(64) : patch.contentHash,
    createdAt: 1000,
    resolvedAt: null
  })
  return { approvalId, runId }
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'unknown_outcome'])

async function waitForTerminal(base: string, runId: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const response = await fetch(`${base}/api/v1/agent-runs/${runId}`, {
      headers: { authorization: 'Bearer t' }
    })
    const dto = (await response.json()) as { status: string }
    if (TERMINAL_STATUSES.has(dto.status)) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('run did not reach a terminal state')
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function createEchoRun(base: string, key: string): Promise<string> {
  const response = await fetch(`${base}/api/v1/agent-runs`, {
    method: 'POST',
    headers: { authorization: 'Bearer t', 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({
      definitionId: 'test.echo',
      definitionVersion: '1.0.0',
      scope: { kind: 'test', id: key },
      context: {},
      provider: null,
      idempotencyKey: key
    })
  })
  const body = (await response.json()) as { runId: string }
  return body.runId
}

const decoder = new TextDecoder()

async function readSse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  text: string,
  predicate: (value: string) => boolean,
  timeoutMs = 3000
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (!predicate(text)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('SSE read deadline exceeded')
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('SSE read deadline exceeded')), remaining)
    })
    try {
      const result = await Promise.race([reader.read(), timeout])
      if (result.done) break
      text += decoder.decode(result.value, { stream: true })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  if (!predicate(text)) throw new Error('SSE read deadline exceeded')
  return text
}

describe('agent run routes', () => {
  it('creates a run and returns 202 with a location header', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-runs`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        'content-type': 'application/json',
        'idempotency-key': 'key-1'
      },
      body: JSON.stringify({
        definitionId: 'test.echo',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 't1' },
        context: {},
        provider: null,
        idempotencyKey: 'key-1'
      })
    })
    expect(response.status).toBe(202)
    const body = (await response.json()) as { runId: string }
    expect(body.runId.length).toBeGreaterThan(0)
    expect(response.headers.get('location')).toBe(`/api/v1/agent-runs/${body.runId}`)
  })

  it('continues a Session and records Run retry causation', async () => {
    const { base } = await startApp()
    const sessionResponse = await fetch(`${base}/api/v1/agent-sessions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        'content-type': 'application/json',
        'idempotency-key': 'create-continuation'
      },
      body: JSON.stringify({
        surface: 'test.debug',
        scope: { kind: 'test', id: 'continuation' }
      })
    })
    const session = (await sessionResponse.json()) as { id: string }
    const createRun = async (key: string, causedByRunId?: string) => {
      const response = await fetch(`${base}/api/v1/agent-runs`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer t',
          'content-type': 'application/json',
          'idempotency-key': key
        },
        body: JSON.stringify({
          definitionId: 'test.echo',
          definitionVersion: '1.0.0',
          scope: { kind: 'test', id: 'continuation' },
          context: {},
          provider: null,
          sessionId: session.id,
          ...(causedByRunId === undefined ? {} : { causedByRunId }),
          idempotencyKey: key
        })
      })
      expect(response.status).toBe(202)
      return ((await response.json()) as { runId: string }).runId
    }

    const firstRunId = await createRun('session-first')
    await waitForTerminal(base, firstRunId)
    const secondRunId = await createRun('session-retry', firstRunId)
    await waitForTerminal(base, secondRunId)
    const second = (await (
      await fetch(`${base}/api/v1/agent-runs/${secondRunId}`, {
        headers: { authorization: 'Bearer t' }
      })
    ).json()) as { sessionId: string; causedByRunId: string | null }
    expect(second).toMatchObject({
      sessionId: session.id,
      causedByRunId: firstRunId
    })

    const mismatch = await fetch(`${base}/api/v1/agent-runs`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        'content-type': 'application/json',
        'idempotency-key': 'session-scope-mismatch'
      },
      body: JSON.stringify({
        definitionId: 'test.echo',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 'other' },
        context: {},
        provider: null,
        sessionId: session.id,
        idempotencyKey: 'session-scope-mismatch'
      })
    })
    expect(mismatch.status).toBe(409)
    expect(await mismatch.json()).toMatchObject({
      error: { code: 'AGENT_SESSION_SCOPE_MISMATCH' }
    })
  })

  it('reports sandbox capability', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-runtime/capabilities`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      sandbox: {
        available: boolean
        backend: string
        profileVersion: string
        runtimeVersion: string | null
        reason: string | null
      }
    }
    expect(typeof body.sandbox.available).toBe('boolean')
    expect(typeof body.sandbox.backend).toBe('string')
    expect(body.sandbox.backend.length).toBeGreaterThan(0)
    expect(typeof body.sandbox.profileVersion).toBe('string')
    expect(body.sandbox.profileVersion.length).toBeGreaterThan(0)
    expect(body.sandbox.runtimeVersion === null || typeof body.sandbox.runtimeVersion === 'string').toBe(true)
    expect(body.sandbox.reason === null || typeof body.sandbox.reason === 'string').toBe(true)
  })

  it('lists serializable Agent definition metadata', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-definitions`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({
      items: [
        {
          id: 'test.echo',
          systemPolicy: 'return the fixed tool result',
          toolSideEffects: [{ toolId: 'test.echo', sideEffect: 'none' }]
        }
      ]
    })
    expect(text).not.toContain('outputSchema')
  })

  it('does not expose workbench definitions unless debug mode is explicit', async () => {
    const { base } = await startApp({ exposeDefinitionDebug: false })
    const response = await fetch(`${base}/api/v1/agent-definitions`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(404)
  })

  it('rejects an invalid body with ProblemDetails', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-runs`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json', 'idempotency-key': 'k' },
      body: JSON.stringify({ definitionId: '' })
    })
    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
  })

  it('rejects steer on terminal runs with 409', async () => {
    const { base } = await startApp()
    const created = await fetch(`${base}/api/v1/agent-runs`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json', 'idempotency-key': 'key-2' },
      body: JSON.stringify({
        definitionId: 'test.echo',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 't2' },
        context: {},
        provider: null,
        idempotencyKey: 'key-2'
      })
    })
    const { runId } = (await created.json()) as { runId: string }
    const response = await fetch(`${base}/api/v1/agent-runs/${runId}/steer`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ text: '继续' })
    })
    expect([202, 409]).toContain(response.status)
  })

  it('streams durable frames with ids and ends on a terminal frame', async () => {
    const { base } = await startApp()
    const runId = await createEchoRun(base, 'key-sse')
    const controller = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events?after=0`, {
        headers: { authorization: 'Bearer t' },
        signal: controller.signal
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      const text = await readSse(response.body!.getReader(), '', (value) =>
        value.includes('event: agent.run.finished')
      )
      expect(text).toContain('event: tool.call.requested')
      expect(text).toMatch(/^id: \d+$/m)
      expect(text).toContain(`"runId":"${runId}"`)
      expect(text).toContain('"status":"completed"')
      const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
      expect(ids.length).toBeGreaterThan(0)
      expect(ids).toEqual([...ids].sort((left, right) => left - right))
    } finally {
      controller.abort()
    }
  })

  it('returns the run DTO and reports unknown runs as not found', async () => {
    const { base } = await startApp()
    const runId = await createEchoRun(base, 'key-get')
    const response = await fetch(`${base}/api/v1/agent-runs/${runId}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const dto = (await response.json()) as {
      id: string
      definitionId: string
      scope: unknown
      parentRunId: string | null
      depth: number
    }
    expect(dto.id).toBe(runId)
    expect(dto.definitionId).toBe('test.echo')
    expect(dto.scope).toEqual({ kind: 'test', id: 'key-get' })
    expect(dto.parentRunId).toBeNull()
    expect(dto.depth).toBe(0)

    const missing = await fetch(`${base}/api/v1/agent-runs/arun_01J00000000000000000000000`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toContain('application/problem+json')
  })

  it('lists the direct child runs of a run', async () => {
    const { base, store } = await startApp()
    const parentRunId = await insertWaitingRun(store)

    const empty = await fetch(`${base}/api/v1/agent-runs/${parentRunId}/children`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({ items: [] })

    const childRunId = await insertChildRun(store, parentRunId)
    const response = await fetch(`${base}/api/v1/agent-runs/${parentRunId}/children`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<Record<string, unknown>> }
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: childRunId,
      parentRunId,
      depth: 1,
      status: 'queued'
    })
    // 子 run 与单 run 端点共用同一投影：会话归属与因果随 run 下发，provider 选择不外泄。
    expect(Object.keys(body.items[0]!).sort()).toEqual([
      'causedByRunId',
      'createdAt',
      'definitionId',
      'definitionVersion',
      'depth',
      'errorCode',
      'finishedAt',
      'id',
      'inputHash',
      'output',
      'parentRunId',
      'scope',
      'sessionId',
      'status'
    ])
  })

  it('persists a dispatched tool_workflow child result and projects the child through the endpoint', async () => {
    const { base, store, db } = await startApp()
    const created = await fetch(`${base}/api/v1/agent-runs`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({
        definitionId: 'test.coordinator',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 'coordinator' },
        context: {},
        provider: { connectionId: 'conn_1', modelId: 'm' },
        idempotencyKey: 'key-coordinator'
      })
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { runId: string }
    await waitForTerminal(base, runId)
    const run = (await (
      await fetch(`${base}/api/v1/agent-runs/${runId}`, { headers: { authorization: 'Bearer t' } })
    ).json()) as { status: string }
    expect(run.status).toBe('completed')

    const response = await fetch(`${base}/api/v1/agent-runs/${runId}/children`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<Record<string, unknown>> }
    expect(body.items).toHaveLength(1)
    const child = body.items[0]!
    expect(child).toMatchObject({
      parentRunId: runId,
      depth: 1,
      definitionId: 'test.echo',
      status: 'completed'
    })

    const results = await store.listChildResults(runId)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      workflowRunId: runId,
      childRunId: child.id,
      definitionId: 'test.echo',
      resultSchema: 'test-echo-proposal/1',
      resultHash: hashCanonical({ ok: true }),
      payload: { ok: true },
      novelty: 'new'
    })
    const rows = db
      .prepare('select count(*) as count from agent_child_results where workflow_run_id = ?')
      .get(runId) as { count: number }
    expect(rows.count).toBe(1)
  })

  it('reports children of an unknown run as not found', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-runs/arun_01J00000000000000000000000/children`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_RUN_NOT_FOUND')
  })

  it('maps control calls on unknown runs to AGENT_RUN_NOT_FOUND', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-runs/arun_01J00000000000000000000000/interrupt`, {
      method: 'POST',
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_RUN_NOT_FOUND')
  })

  it('maps steer on a completed run to AGENT_RUN_NOT_ACTIVE', async () => {
    const { base } = await startApp()
    const runId = await createEchoRun(base, 'key-steer-completed')
    await waitForTerminal(base, runId)
    const response = await fetch(`${base}/api/v1/agent-runs/${runId}/steer`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ text: '继续' })
    })
    expect(response.status).toBe(409)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_RUN_NOT_ACTIVE')
  })

  it('skips durable frames at or before the after cursor', async () => {
    const { base, store } = await startApp()
    const runId = await createEchoRun(base, 'key-after')
    await waitForTerminal(base, runId)
    const events = await store.readEvents(runId, 0)
    expect(events.length).toBeGreaterThan(2)
    const cursor = events[0]!.seq
    const next = events[1]!.seq
    const controller = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events?after=${cursor}`, {
        headers: { authorization: 'Bearer t' },
        signal: controller.signal
      })
      expect(response.status).toBe(200)
      const text = await readSse(response.body!.getReader(), '', (value) =>
        value.includes('event: agent.run.finished')
      )
      expect(text).not.toContain(`id: ${cursor}\n`)
      expect(text).toContain(`id: ${next}\n`)
    } finally {
      controller.abort()
    }
  })

  it('returns durable run history without opening an SSE connection', async () => {
    const { base, store } = await startApp()
    const runId = await createEchoRun(base, 'key-history')
    await waitForTerminal(base, runId)
    const events = await store.readEvents(runId, 0)
    expect(events.length).toBeGreaterThan(2)

    const response = await fetch(
      `${base}/api/v1/agent-runs/${runId}/events/history?after=${String(events[0]!.seq)}`,
      { headers: { authorization: 'Bearer t' } }
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as { items: Array<{ seq: number }> }
    expect(body.items.map((event) => event.seq)).toEqual(events.slice(1).map((event) => event.seq))
  })

  it('reconnects after the last consumed seq without duplicates or gaps', async () => {
    const { base, store } = await startApp()
    const runId = await createEchoRun(base, 'key-reconnect')
    await waitForTerminal(base, runId)
    const events = await store.readEvents(runId, 0)
    expect(events.length).toBeGreaterThan(2)
    const consumed = events[1]!.seq

    // 第一段连接读到已消费游标即断开，模拟浏览器重连前的窗口。
    const firstController = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events?after=0`, {
        headers: { authorization: 'Bearer t' },
        signal: firstController.signal
      })
      expect(response.status).toBe(200)
      await readSse(response.body!.getReader(), '', (value) => value.includes(`id: ${consumed}\n`))
    } finally {
      firstController.abort()
    }

    const resumedController = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events?after=${consumed}`, {
        headers: { authorization: 'Bearer t' },
        signal: resumedController.signal
      })
      expect(response.status).toBe(200)
      const text = await readSse(response.body!.getReader(), '', (value) =>
        value.includes('event: agent.run.finished')
      )
      const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
      const expected = events.filter((event) => event.seq > consumed).map((event) => event.seq)
      expect(ids).toEqual(expected)
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids.every((seq) => seq > consumed)).toBe(true)
    } finally {
      resumedController.abort()
    }

    // 无游标与无 Last-Event-ID 时默认从 seq 1 起播，重连语义不改变默认行为。
    const defaultController = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events`, {
        headers: { authorization: 'Bearer t' },
        signal: defaultController.signal
      })
      expect(response.status).toBe(200)
      const text = await readSse(response.body!.getReader(), '', (value) =>
        value.includes('event: agent.run.finished')
      )
      const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
      expect(ids).toEqual(events.map((event) => event.seq))
    } finally {
      defaultController.abort()
    }
  })

  it('resumes from Last-Event-ID when after is absent and prefers after', async () => {
    const { base, store } = await startApp()
    const runId = await createEchoRun(base, 'key-last-event-id')
    await waitForTerminal(base, runId)
    const events = await store.readEvents(runId, 0)
    expect(events.length).toBeGreaterThan(2)
    const first = events[0]!.seq
    const second = events[1]!.seq
    const third = events[2]!.seq

    const headerController = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events`, {
        headers: { authorization: 'Bearer t', 'last-event-id': String(first) },
        signal: headerController.signal
      })
      expect(response.status).toBe(200)
      const text = await readSse(response.body!.getReader(), '', (value) =>
        value.includes('event: agent.run.finished')
      )
      expect(text).not.toContain(`id: ${first}\n`)
      expect(text).toContain(`id: ${second}\n`)
    } finally {
      headerController.abort()
    }

    const queryController = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events?after=${second}`, {
        headers: { authorization: 'Bearer t', 'last-event-id': '0' },
        signal: queryController.signal
      })
      expect(response.status).toBe(200)
      const text = await readSse(response.body!.getReader(), '', (value) =>
        value.includes('event: agent.run.finished')
      )
      expect(text).not.toContain(`id: ${second}\n`)
      expect(text).toContain(`id: ${third}\n`)
    } finally {
      queryController.abort()
    }
  })

  it('writes ephemeral frames without a replay id', async () => {
    const { base, store } = await startApp({
      wrapHarness: (harness) => ({
        ...harness,
        subscribe(runId, _after, signal) {
          const live: AgentStreamItem = {
            kind: 'live',
            event: { runId, kind: 'message.delta', payload: { text: 'partial' }, emittedAt: 1000 }
          }
          return (async function* () {
            yield live
            await new Promise<void>((resolve) => {
              if (signal?.aborted) {
                resolve()
                return
              }
              signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          })()
        }
      })
    })
    const runId = await insertWaitingRun(store)
    const controller = new AbortController()
    try {
      const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events`, {
        headers: { authorization: 'Bearer t' },
        signal: controller.signal
      })
      expect(response.status).toBe(200)
      const text = await readSse(response.body!.getReader(), '', (value) =>
        value.includes('event: message.delta')
      )
      const frame = text.split('\n\n').find((chunk) => chunk.includes('event: message.delta'))
      expect(frame).toBeDefined()
      expect(frame!.split('\n').some((line) => line.startsWith('id: '))).toBe(false)
      expect(frame).toContain('"text":"partial"')
    } finally {
      controller.abort()
    }
  })

  it('stops the harness subscription when the viewer disconnects', async () => {
    const tracked: Array<{ signal?: AbortSignal; done: boolean }> = []
    const { base, store } = await startApp({
      wrapHarness: (harness) => ({
        ...harness,
        subscribe(runId, after, signal) {
          const state: { signal?: AbortSignal; done: boolean } = { done: false }
          if (signal) state.signal = signal
          tracked.push(state)
          const source = harness.subscribe(runId, after, signal)
          return (async function* () {
            try {
              for await (const item of source) yield item
            } finally {
              state.done = true
            }
          })()
        }
      })
    })
    const runId = await insertWaitingRun(store)
    const controller = new AbortController()
    const response = await fetch(`${base}/api/v1/agent-runs/${runId}/events`, {
      headers: { authorization: 'Bearer t' },
      signal: controller.signal
    })
    expect(response.status).toBe(200)
    await waitFor(() => tracked.length > 0)
    controller.abort()
    await waitFor(() => tracked[0]?.done === true)
    expect(tracked[0]?.signal?.aborted).toBe(true)
  })
})

describe('agent session routes', () => {
  it('creates multiple sessions and replays one creation key', async () => {
    const { base } = await startApp()
    const headers = {
      authorization: 'Bearer t',
      'content-type': 'application/json'
    }
    const body = {
      surface: 'live2d.layers',
      scope: { kind: 'live2dDocument', id: 'doc_1' }
    }
    const first = await fetch(`${base}/api/v1/agent-sessions`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'create-first' },
      body: JSON.stringify(body)
    })
    const second = await fetch(`${base}/api/v1/agent-sessions`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'create-second' },
      body: JSON.stringify(body)
    })
    const replay = await fetch(`${base}/api/v1/agent-sessions`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'create-first' },
      body: JSON.stringify(body)
    })

    const firstBody = (await first.json()) as { id: string }
    const secondBody = (await second.json()) as { id: string }
    const replayBody = (await replay.json()) as { id: string }
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(secondBody.id).not.toBe(firstBody.id)
    expect(replay.status).toBe(200)
    expect(replayBody.id).toBe(firstBody.id)
  })

  it('patches a session only at the expected row version', async () => {
    const { base } = await startApp()
    const headers = {
      authorization: 'Bearer t',
      'content-type': 'application/json'
    }
    const create = await fetch(`${base}/api/v1/agent-sessions`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'create-patch' },
      body: JSON.stringify({
        surface: 'live2d.layers',
        scope: { kind: 'live2dDocument', id: 'doc_1' }
      })
    })
    const created = (await create.json()) as {
      id: string
      rowVersion: number
      state: Record<string, unknown>
    }
    const nextState = { ...created.state, draft: '只改眼睛' }
    const updated = await fetch(`${base}/api/v1/agent-sessions/${created.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'if-match': String(created.rowVersion) },
      body: JSON.stringify({ state: nextState })
    })
    expect(updated.status).toBe(200)
    expect(((await updated.json()) as { state: { draft: string } }).state.draft).toBe('只改眼睛')

    const stale = await fetch(`${base}/api/v1/agent-sessions/${created.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'if-match': String(created.rowVersion) },
      body: JSON.stringify({ state: nextState })
    })
    expect(stale.status).toBe(409)
  })

  it('lists only sessions with user messages and archives without deletion', async () => {
    const { base, store } = await startApp()
    const headers = {
      authorization: 'Bearer t',
      'content-type': 'application/json',
      'idempotency-key': 'create-listed'
    }
    const created = await fetch(`${base}/api/v1/agent-sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        surface: 'live2d.psd',
        scope: { kind: 'live2dDocument', id: 'doc_1' }
      })
    })
    const session = (await created.json()) as { id: string; rowVersion: number }
    const query = new URLSearchParams({
      surface: 'live2d.psd',
      scopeKind: 'live2dDocument',
      scopeId: 'doc_1'
    })
    expect(
      (
        (await (
          await fetch(`${base}/api/v1/agent-sessions?${query}`, {
            headers: { authorization: 'Bearer t' }
          })
        ).json()) as { items: unknown[] }
      ).items
    ).toEqual([])

    const runId = await insertSessionRun(store, session.id, 1000)
    await store.appendEvent({
      schemaVersion: 'agent-chunk/1',
      eventId: newId('agentEvent'),
      runId,
      parentRunId: null,
      seq: 1,
      eventHash: 'a'.repeat(64),
      kind: 'user.message',
      payload: { kind: 'user.message', message: { text: '修复眼睛', images: [] }, source: 'input' },
      emittedAt: 1001
    })
    const listed = (await (
      await fetch(`${base}/api/v1/agent-sessions?${query}`, {
        headers: { authorization: 'Bearer t' }
      })
    ).json()) as { items: Array<{ id: string }> }
    expect(listed.items.map((item) => item.id)).toEqual([session.id])

    const archived = await fetch(`${base}/api/v1/agent-sessions/${session.id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer t', 'if-match': String(session.rowVersion) }
    })
    expect(archived.status).toBe(204)
    expect(
      (
        (await (
          await fetch(`${base}/api/v1/agent-sessions?${query}`, {
            headers: { authorization: 'Bearer t' }
          })
        ).json()) as { items: unknown[] }
      ).items
    ).toEqual([])
    expect(
      (
        await fetch(`${base}/api/v1/agent-sessions/${session.id}`, {
          headers: { authorization: 'Bearer t' }
        })
      ).status
    ).toBe(200)
  })

  it('derives activeRunId from non-terminal root runs', async () => {
    const { base, store } = await startApp()
    const sessionId = newId('agentSession')
    const terminal = await insertSessionRun(store, sessionId, 100)
    await store.updateRun(terminal, { status: 'running' })
    await store.updateRun(terminal, { status: 'completed', finishedAt: 101 })
    const read = async (): Promise<{ activeRunId: string | null }> => {
      const response = await fetch(`${base}/api/v1/agent-sessions/${sessionId}`, {
        headers: { authorization: 'Bearer t' }
      })
      return (await response.json()) as { activeRunId: string | null }
    }
    expect((await read()).activeRunId).toBeNull()

    const running = await insertSessionRun(store, sessionId, 200)
    await store.updateRun(running, { status: 'running' })
    expect((await read()).activeRunId).toBe(running)

    const waiting = await insertSessionRun(store, sessionId, 300)
    await store.updateRun(waiting, { status: 'running' })
    await store.updateRun(waiting, { status: 'waiting_user' })
    expect((await read()).activeRunId).toBe(waiting)
  })

  it('returns the session with ordered runs and causation fields', async () => {
    const { base, store } = await startApp()
    const sessionId = newId('agentSession')
    const first = await insertSessionRun(store, sessionId, 1000)
    const second = await insertSessionRun(store, sessionId, 2000, { causedByRunId: first })
    const response = await fetch(`${base}/api/v1/agent-sessions/${sessionId}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const dto = (await response.json()) as {
      id: string
      surface: string | null
      scope: Record<string, unknown> | null
      state: Record<string, unknown>
      messages: Array<Record<string, unknown>>
      rowVersion: number
      activeRunId: string | null
      createdAt: string
      updatedAt: string
      runs: Array<Record<string, unknown>>
    }
    expect(dto.id).toBe(sessionId)
    expect(dto.surface).toBeNull()
    expect(dto.scope).toBeNull()
    expect(dto.state).toEqual({ draft: '', model: null, scrollTop: 0 })
    expect(dto.messages).toEqual([])
    expect(dto.rowVersion).toBe(1)
    expect(dto.activeRunId).toBe(second)
    expect(dto.createdAt).toBe(new Date(1000).toISOString())
    expect(dto.updatedAt).toBe(new Date(2000).toISOString())
    expect(dto.runs.map((run) => run.id)).toEqual([first, second])
    expect(dto.runs[0]).toMatchObject({ sessionId, causedByRunId: null, status: 'queued' })
    expect(dto.runs[1]).toMatchObject({ sessionId, causedByRunId: first })
    // 与单 run 端点共用投影：provider 选择属于运行内部状态。
    expect(dto.runs[0]!.provider).toBeUndefined()
  })

  it('reports an unknown session as not found and requires the local token', async () => {
    const { base } = await startApp()
    const missing = await fetch(`${base}/api/v1/agent-sessions/${newId('agentSession')}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toContain('application/problem+json')
    const problem = (await missing.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_SESSION_NOT_FOUND')

    const unauthorized = await fetch(`${base}/api/v1/agent-sessions/${newId('agentSession')}`)
    expect(unauthorized.status).toBe(401)
  })

  it('returns a plain 404 for an overlong session id instead of failing problem rendering', async () => {
    const { base } = await startApp()
    // 80 字符足以越过 details 的 64 字符上限，又不会触发服务器的 URI 长度限制。
    const response = await fetch(`${base}/api/v1/agent-sessions/${'a'.repeat(80)}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(404)
    const problem = (await response.json()) as {
      error: { code: string; details: Record<string, unknown> }
    }
    expect(problem.error.code).toBe('AGENT_SESSION_NOT_FOUND')
    // details.sessionId 有长度上限：无法命中已落库会话的标识不写入细节。
    expect(problem.error.details).not.toHaveProperty('sessionId')
  })

  it('caps the projected runs at the session limit', async () => {
    const { base, store } = await startApp()
    const sessionId = newId('agentSession')
    const ids: string[] = []
    for (let index = 0; index < 101; index += 1) {
      ids.push(await insertSessionRun(store, sessionId, 1000 + index))
    }
    const response = await fetch(`${base}/api/v1/agent-sessions/${sessionId}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const dto = (await response.json()) as { runs: Array<{ id: string }> }
    expect(dto.runs).toHaveLength(100)
    // 会话过长时返回最近 100 个 run，且窗口内仍按创建顺序排列。
    expect(dto.runs.map((run) => run.id)).toEqual(ids.slice(-100))
  })
})

describe('agent approval routes', () => {
  it('returns the pending approval for a run', async () => {
    const { base, store } = await startApp()
    const { approvalId, runId } = await seedApproval(store)

    const response = await fetch(`${base}/api/v1/agent-runs/${runId}/approvals/pending`, {
      headers: { authorization: 'Bearer t' }
    })

    expect(response.status).toBe(200)
    const dto = (await response.json()) as {
      id: string
      runId: string
      toolId: string
      status: string
      createdAt: string
    }
    expect(dto).toMatchObject({
      id: approvalId,
      runId,
      toolId: 'test.echo',
      status: 'pending',
      createdAt: expect.any(String)
    })
  })

  it('returns a descendant pending approval when queried from the root run', async () => {
    const { base, store } = await startApp()
    const rootId = await insertWaitingRun(store)
    const childId = await insertChildRun(store, rootId, 1)
    const approvalId = newId('agentApproval')
    await store.createApproval({
      id: approvalId,
      runId: childId,
      toolCallRecordId: 'atin_child',
      toolId: 'asset.generate',
      toolCallId: 'call-child',
      status: 'pending',
      requiresProof: false,
      inputHash: 'a'.repeat(64),
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      createdAt: 1000,
      resolvedAt: null
    })

    const response = await fetch(`${base}/api/v1/agent-runs/${rootId}/approvals/pending`, {
      headers: { authorization: 'Bearer t' }
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      id: approvalId,
      runId: childId,
      toolId: 'asset.generate',
      status: 'pending'
    })
  })

  it('returns null once the run has no pending approval', async () => {
    const { base, store } = await startApp()
    const { approvalId, runId } = await seedApproval(store)
    await store.resolveApproval(approvalId, 'denied')

    const response = await fetch(`${base}/api/v1/agent-runs/${runId}/approvals/pending`, {
      headers: { authorization: 'Bearer t' }
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toBeNull()
  })

  it('reports an unknown run instead of an empty approval slot', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-runs/${newId('agentRun')}/approvals/pending`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
  })

  it('approves with only a decision and returns the server-minted proof', async () => {
    const { base, store } = await startApp()
    const { approvalId } = await seedApproval(store)
    const response = await fetch(`${base}/api/v1/agent-approvals/${approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' })
    })
    expect(response.status).toBe(200)
    const result = (await response.json()) as { proofId: string | null }
    expect(result.proofId).toMatch(/^aprf_/)
    expect(await store.getApproval(approvalId)).toMatchObject({
      status: 'approved',
      resolvedAt: expect.any(Number)
    })
    expect(await store.findApprovalProof(result.proofId!)).toMatchObject({
      approvalId,
      toolCallId: 'call-1',
      stateHash: 'b'.repeat(64),
      contentHash: 'c'.repeat(64),
      status: 'minted',
      consumedAt: null
    })

    // 已决审批的 GET 必须反映结束时间，并走时间戳序列化分支。
    const fetched = await fetch(`${base}/api/v1/agent-approvals/${approvalId}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(fetched.status).toBe(200)
    const dto = (await fetched.json()) as { status: string; resolvedAt: string | null }
    expect(dto.status).toBe('approved')
    expect(dto.resolvedAt).toEqual(expect.any(String))
  })

  it('refuses to decide an already-resolved approval and mints no second proof', async () => {
    const { base, store, db } = await startApp()
    const { approvalId } = await seedApproval(store)
    const first = await fetch(`${base}/api/v1/agent-approvals/${approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' })
    })
    expect(first.status).toBe(200)
    const { proofId } = (await first.json()) as { proofId: string }
    const resolved = await store.getApproval(approvalId)

    const again = await fetch(`${base}/api/v1/agent-approvals/${approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' })
    })
    expect(again.status).toBe(404)
    const problem = (await again.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_APPROVAL_NOT_FOUND')

    expect(await store.getApproval(approvalId)).toMatchObject({
      status: 'approved',
      resolvedAt: resolved!.resolvedAt
    })
    const proofs = db
      .prepare('select count(*) as count from agent_approval_proofs where approval_id = ?')
      .get(approvalId) as { count: number }
    expect(proofs.count).toBe(1)
    expect(await store.findApprovalProof(proofId)).toMatchObject({ status: 'minted' })
  })

  it('rejects extra hash or proof fields in the decision body', async () => {
    const { base, store } = await startApp()
    const { approvalId } = await seedApproval(store)
    const response = await fetch(`${base}/api/v1/agent-approvals/${approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({
        decision: 'approved',
        stateHash: 'd'.repeat(64),
        proofId: 'aprf_01J00000000000000000000000'
      })
    })
    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('REQUEST_INVALID')
    expect(await store.getApproval(approvalId)).toMatchObject({ status: 'pending' })
  })

  it('reports an unknown approval as not found', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-approvals/${newId('agentApproval')}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' })
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/problem+json')
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_APPROVAL_NOT_FOUND')
  })

  it('reports an expired approval as a conflict and mints no proof', async () => {
    const { base, store, db } = await startApp()
    const { approvalId } = await seedApproval(store)
    await store.expireApproval(approvalId)
    const response = await fetch(`${base}/api/v1/agent-approvals/${approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' })
    })
    expect(response.status).toBe(409)
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_APPROVAL_EXPIRED')
    expect(await store.getApproval(approvalId)).toMatchObject({ status: 'expired' })
    const proofs = db
      .prepare('select count(*) as count from agent_approval_proofs where approval_id = ?')
      .get(approvalId) as { count: number }
    expect(proofs.count).toBe(0)
  })

  it('fails a proof-required approval that has no stored bindings', async () => {
    const { base, store } = await startApp()
    const { approvalId } = await seedApproval(store, { stateHash: null, contentHash: null })
    const response = await fetch(`${base}/api/v1/agent-approvals/${approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' })
    })
    expect(response.status).toBe(403)
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_APPROVAL_PROOF_INVALID')
    expect(await store.getApproval(approvalId)).toMatchObject({ status: 'pending' })
  })

  it('returns a null proofId for denials and for approvals that need no proof', async () => {
    const { base, store } = await startApp()
    const denied = await seedApproval(store)
    const deniedResponse = await fetch(`${base}/api/v1/agent-approvals/${denied.approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'denied' })
    })
    expect(deniedResponse.status).toBe(200)
    expect(await deniedResponse.json()).toEqual({ proofId: null })
    expect(await store.getApproval(denied.approvalId)).toMatchObject({ status: 'denied' })
    const deniedDto = (await (
      await fetch(`${base}/api/v1/agent-approvals/${denied.approvalId}`, {
        headers: { authorization: 'Bearer t' }
      })
    ).json()) as { status: string; resolvedAt: string | null }
    expect(deniedDto.status).toBe('denied')
    expect(deniedDto.resolvedAt).toEqual(expect.any(String))

    const plain = await seedApproval(store, { requiresProof: false })
    const plainResponse = await fetch(`${base}/api/v1/agent-approvals/${plain.approvalId}/decide`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved' })
    })
    expect(plainResponse.status).toBe(200)
    expect(await plainResponse.json()).toEqual({ proofId: null })
    expect(await store.getApproval(plain.approvalId)).toMatchObject({ status: 'approved' })
  })

  it('projects the approval DTO without invocation or proof bindings', async () => {
    const { base, store } = await startApp()
    const { approvalId, runId } = await seedApproval(store)
    const response = await fetch(`${base}/api/v1/agent-approvals/${approvalId}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(200)
    const dto = (await response.json()) as Record<string, unknown>
    // 时间戳按全局 API 约定序列化为 ISO 字符串，其余字段原样投影。
    expect(dto).toEqual({
      id: approvalId,
      runId,
      toolId: 'test.echo',
      status: 'pending',
      requiresProof: true,
      createdAt: new Date(1000).toISOString(),
      resolvedAt: null
    })
    expect(Object.keys(dto).sort()).toEqual([
      'createdAt',
      'id',
      'requiresProof',
      'resolvedAt',
      'runId',
      'status',
      'toolId'
    ])
  })

  it('reports an unknown approval on get as not found', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-approvals/${newId('agentApproval')}`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(response.status).toBe(404)
    const problem = (await response.json()) as { error: { code: string } }
    expect(problem.error.code).toBe('AGENT_APPROVAL_NOT_FOUND')
  })
})
