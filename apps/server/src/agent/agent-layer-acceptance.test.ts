import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { newId } from '@agent2live/contracts'
import {
  createAgentHarness,
  defineTool,
  type AgentDefinition,
  type SandboxBackend
} from '@agent2live/agent-runtime'
import { buildApp } from '../app'
import { openDatabase } from '../db/client'
import { migrate } from '../db/migrate'
import { systemClock } from '../services/clock'
import type { Services } from '../services/container'
import { createAgentStore, type AgentStore } from './store'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const migrations = fileURLToPath(new URL('../../migrations', import.meta.url))
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function collectTypeScriptFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectTypeScriptFiles(fullPath))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath)
    }
  }
  return files
}

function isTestPath(path: string): boolean {
  return /\.test\.tsx?$/.test(path) || path.split('/').includes('__tests__')
}

// 生产扫描面：服务端源码与每个 workspace 包的 src 目录，测试文件不计入装配点。
function productionSourceRoots(): string[] {
  const roots = [join(repoRoot, 'apps/server/src')]
  for (const entry of readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const src = join(repoRoot, 'packages', entry.name, 'src')
    if (existsSync(src)) roots.push(src)
  }
  return roots
}

describe('agent layer static invariants', () => {
  it('assembles the harness in adapter.ts only', () => {
    const hits: string[] = []
    for (const root of productionSourceRoots()) {
      for (const file of collectTypeScriptFiles(root)) {
        const path = toPosix(relative(repoRoot, file))
        if (isTestPath(path)) continue
        const source = readFileSync(file, 'utf8')
        if (!/createAgentHarness\s*\(/.test(source)) continue
        // 运行时包内的同名函数声明是被调用的定义本身，不是装配点。
        if (/function\s+createAgentHarness\s*\(/.test(source)) continue
        hits.push(path)
      }
    }
    expect(hits).toEqual(['apps/server/src/agent/adapter.ts'])
  })

  it('keeps ProviderRegistry out of the agent runtime package', () => {
    const hits = collectTypeScriptFiles(join(repoRoot, 'packages/agent-runtime/src'))
      .filter((file) => readFileSync(file, 'utf8').includes('ProviderRegistry'))
      .map((file) => toPosix(relative(repoRoot, file)))
    expect(hits).toEqual([])
  })

  it('keeps migration numbers unique and reserves 0009', () => {
    const files = readdirSync(join(repoRoot, 'apps/server/migrations')).filter((name) =>
      name.endsWith('.sql')
    )
    expect(files.filter((name) => !/^\d{4}_/.test(name))).toEqual([])
    const prefixes = files.map((name) => name.slice(0, 4))
    const duplicated = prefixes.filter((prefix, index) => prefixes.indexOf(prefix) !== index)
    expect(duplicated).toEqual([])
    expect(files.filter((name) => name.startsWith('0009_'))).toEqual([])
  })
})

// 工作流定义不调用 Provider，输出即最后一步的工具结果；模型定义用固定响应覆盖用量证据。
const echoTool = defineTool(
  {
    id: 'acceptance.echo',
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

const workflowDefinition: AgentDefinition = {
  id: 'acceptance.workflow',
  version: '1.0.0',
  executionMode: 'tool_workflow',
  systemPolicy: 'return the fixed tool result',
  allowedTools: ['acceptance.echo'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'acceptance-workflow-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 1, maxWallTimeMs: 30_000, maxToolCalls: 1 },
  toolWorkflow: [{ toolId: 'acceptance.echo', input: {} }]
}

const modelDefinition: AgentDefinition = {
  id: 'acceptance.model',
  version: '1.0.0',
  executionMode: 'model',
  systemPolicy: 'return the fixed result',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'acceptance-model-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 1, maxWallTimeMs: 30_000, maxToolCalls: 0 }
}

interface TestRuntime {
  base: string
  store: AgentStore
}

async function startApp(): Promise<TestRuntime> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-layer-acceptance-'))
  const db = openDatabase(join(dir, 'app.sqlite'))
  migrate(db, migrations)
  const store = createAgentStore({ db, clock: systemClock })
  // 能力端点只读取 availability；固定探测结果让断言不依赖真实宿主沙箱。
  const sandbox: SandboxBackend = {
    async availability() {
      return {
        available: false,
        backend: 'acceptance-sandbox',
        profileVersion: 'acceptance-profile/1',
        reason: 'sandbox is unavailable in tests'
      }
    },
    async run() {
      throw new Error('sandbox is not used by these definitions')
    }
  }
  const harness = createAgentHarness({
    definitions: [workflowDefinition, modelDefinition],
    toolGateway: { list: () => [echoTool] },
    providerGateways: {
      async chat(input) {
        if (input.definitionId !== modelDefinition.id) {
          throw new Error('tool workflows never call the provider')
        }
        return {
          text: '{"ok":true}',
          toolCalls: [],
          usage: { inputTokens: 3, outputTokens: 2, costUsd: null },
          providerRequestId: null
        }
      }
    },
    runStore: store,
    eventSink: store,
    eventBus: store,
    clock: systemClock,
    ids: { next: (kind) => newId(kind) },
    ownerId: 'acceptance-test',
    media: {
      async resolve() {
        throw new Error('media is not used by these definitions')
      }
    }
  })
  const app = buildApp({
    token: 'acceptance-token',
    db,
    services: { agent: { harness, store, sandbox } } as unknown as Services
  })
  cleanups.push(async () => {
    await app.close()
    await harness.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('server did not expose a port')
  return { base: `http://127.0.0.1:${address.port}`, store }
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'unknown_outcome'])

async function createRun(
  base: string,
  input: {
    definitionId: string
    provider: { connectionId: string; modelId: string } | null
    idempotencyKey: string
  }
): Promise<string> {
  const response = await fetch(`${base}/api/v1/agent-runs`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer acceptance-token',
      'content-type': 'application/json',
      'idempotency-key': input.idempotencyKey
    },
    body: JSON.stringify({
      definitionId: input.definitionId,
      definitionVersion: '1.0.0',
      scope: { kind: 'acceptance', id: input.idempotencyKey },
      context: {},
      provider: input.provider,
      idempotencyKey: input.idempotencyKey
    })
  })
  expect(response.status).toBe(202)
  const body = (await response.json()) as { runId: string }
  return body.runId
}

async function waitForTerminal(base: string, runId: string): Promise<string> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const response = await fetch(`${base}/api/v1/agent-runs/${runId}`, {
      headers: { authorization: 'Bearer acceptance-token' }
    })
    const dto = (await response.json()) as { status: string }
    if (TERMINAL_STATUSES.has(dto.status)) return dto.status
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`run ${runId} did not reach a terminal state`)
}

async function readEventKinds(store: AgentStore, runId: string): Promise<string[]> {
  const events = await store.readEvents(runId, 0)
  return events.map((event) => event.kind)
}

describe('agent layer runtime smoke', () => {
  it('reports sandbox capabilities over HTTP', async () => {
    const { base } = await startApp()
    const response = await fetch(`${base}/api/v1/agent-runtime/capabilities`, {
      headers: { authorization: 'Bearer acceptance-token' }
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      sandbox: {
        available: false,
        backend: 'acceptance-sandbox',
        profileVersion: 'acceptance-profile/1',
        runtimeVersion: null,
        reason: 'sandbox is unavailable in tests'
      }
    })
  })

  it('completes a tool workflow run with checkpoint evidence and no children', async () => {
    const { base, store } = await startApp()
    const runId = await createRun(base, {
      definitionId: workflowDefinition.id,
      provider: null,
      idempotencyKey: 'acceptance-workflow'
    })
    expect(await waitForTerminal(base, runId)).toBe('completed')
    expect(await readEventKinds(store, runId)).toContain('checkpoint')

    const children = await fetch(`${base}/api/v1/agent-runs/${runId}/children`, {
      headers: { authorization: 'Bearer acceptance-token' }
    })
    expect(children.status).toBe(200)
    expect(await children.json()).toEqual({ items: [] })
  })

  it('records usage evidence on model steps', async () => {
    const { base, store } = await startApp()
    const runId = await createRun(base, {
      definitionId: modelDefinition.id,
      provider: { connectionId: 'acceptance-connection', modelId: 'acceptance-model' },
      idempotencyKey: 'acceptance-model'
    })
    expect(await waitForTerminal(base, runId)).toBe('completed')
    const kinds = await readEventKinds(store, runId)
    expect(kinds).toContain('checkpoint')
    expect(kinds).toContain('usage')
  })
})
