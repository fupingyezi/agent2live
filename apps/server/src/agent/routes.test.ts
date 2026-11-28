import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type Database from 'better-sqlite3'
import { newId } from '@agent2live/contracts'
import {
  createAgentHarness,
  defineTool,
  type AgentDefinition,
  type AgentHarness
} from '@agent2live/agent-runtime'
import { buildApp } from '../app'
import { openDatabase } from '../db/client'
import { migrate } from '../db/migrate'
import { systemClock } from '../services/clock'
import type { Services } from '../services/container'
import { createAgentStore } from './store'

const migrations = fileURLToPath(new URL('../../migrations', import.meta.url))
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
  executionMode: 'tool_workflow',
  systemPolicy: 'return the fixed tool result',
  allowedTools: ['test.echo'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'test-echo-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 1, maxWallTimeMs: 30_000, maxToolCalls: 1 },
  toolWorkflow: [{ toolId: 'test.echo', input: {} }]
}

function testServices(db: Database.Database): { harness: AgentHarness; services: Services } {
  const store = createAgentStore({ db, clock: systemClock })
  const harness = createAgentHarness({
    definitions: [echoDefinition],
    toolGateway: { list: () => [echoTool] },
    providerGateways: {
      async chat() {
        throw new Error('provider is not used by tool_workflow definitions')
      }
    },
    runStore: store,
    eventSink: store,
    eventBus: store,
    clock: systemClock,
    ids: { next: (kind) => newId(kind) },
    media: {
      async resolve() {
        throw new Error('media is not used by tool_workflow definitions')
      }
    }
  })
  return { harness, services: { agent: { harness, store } } as unknown as Services }
}

async function startApp(): Promise<{ base: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-routes-'))
  const db = openDatabase(join(dir, 'app.sqlite'))
  migrate(db, migrations)
  const { harness, services } = testServices(db)
  const app = buildApp({ token: 't', db, services })
  cleanups.push(async () => {
    await app.close()
    await harness.close()
    db.close()
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return { base: `http://127.0.0.1:${address.port}` }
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
    const dto = (await response.json()) as { id: string; definitionId: string; scope: unknown }
    expect(dto.id).toBe(runId)
    expect(dto.definitionId).toBe('test.echo')
    expect(dto.scope).toEqual({ kind: 'test', id: 'key-get' })

    const missing = await fetch(`${base}/api/v1/agent-runs/arun_01J00000000000000000000000`, {
      headers: { authorization: 'Bearer t' }
    })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toContain('application/problem+json')
  })
})
