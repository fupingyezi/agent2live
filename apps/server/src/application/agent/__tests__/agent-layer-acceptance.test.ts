import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { newId } from '@agent2live/contracts'
import { staticToolUI, createAgentHarness, defineTool, type AgentDefinition } from '@agent2live/agent-runtime'
import { type SandboxBackend } from '../../sandbox/backend'
import { buildApp } from '../../../app/app'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { systemClock } from '../../../platform/services/clock'
import type { Services } from '../../../app/container'
import { createAgentStore, type AgentStore } from '../store'
import { coreAgentDefinitions } from '../catalog'
import { artworkAgentDefinitions } from '../../../domains/artwork'

const repoRoot = fileURLToPath(new URL('../../../../../../', import.meta.url))

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const sourceExtension = /\.(?:ts|tsx|mts|cts)$/

const cleanups: Array<() => Promise<void> | void> = []

interface ScannedSource {
  path: string
  source: string
}

afterEach(async () => {
  const pending = cleanups.splice(0)
  const failures: unknown[] = []
  for (const cleanup of pending) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw failures[0]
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
    } else if (entry.isFile() && sourceExtension.test(entry.name)) {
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

// 一次性读取生产扫描面，供各静态不变量复用；测试文件保留在集合中，由各断言排除。
function collectProductionSources(): ScannedSource[] {
  const sources: ScannedSource[] = []
  for (const root of productionSourceRoots()) {
    for (const file of collectTypeScriptFiles(root)) {
      sources.push({
        path: toPosix(relative(repoRoot, file)),
        source: readFileSync(file, 'utf8')
      })
    }
  }
  return sources
}

describe('agent layer static invariants', () => {
  const sources = collectProductionSources()

  it('collects a non-empty scan set that includes the runtime harness', () => {
    expect(sources.length).toBeGreaterThan(0)
    expect(sources.map((entry) => entry.path)).toContain('packages/agent-runtime/src/harness/harness.ts')
  })

  it('assembles the harness in adapter.ts only', () => {
    const hits = sources
      .filter(({ path }) => !isTestPath(path))
      // 运行时包内的同名标识是定义与包根导出本身，装配点规则不扫描该包。
      .filter(({ path }) => !path.startsWith('packages/agent-runtime/src/'))
      .filter(({ source }) => /\bcreateAgentHarness\b/.test(source))
      .map(({ path }) => path)
    expect(hits).toEqual(['apps/server/src/application/agent/adapter.ts'])
  })

  it('keeps ProviderRegistry out of the agent runtime package', () => {
    const files = collectTypeScriptFiles(join(repoRoot, 'packages/agent-runtime/src'))
    expect(files.length).toBeGreaterThan(0)
    const hits = files
      .filter((file) => readFileSync(file, 'utf8').includes('ProviderRegistry'))
      .map((file) => toPosix(relative(repoRoot, file)))
    expect(hits).toEqual([])
  })

  it('keeps migration numbers unique', () => {
    const files = readdirSync(join(repoRoot, 'apps/server/migrations')).filter((name) =>
      name.endsWith('.sql')
    )
    expect(files.length).toBeGreaterThan(0)
    expect(files).toContain('0008_agent_runtime.sql')
    expect(files.filter((name) => !/^\d{4}_/.test(name))).toEqual([])
    const prefixes = files.map((name) => name.slice(0, 4))
    const duplicated = prefixes.filter((prefix, index) => prefixes.indexOf(prefix) !== index)
    expect(duplicated).toEqual([])
  })
})

// 工作流定义不调用 Provider，输出即最后一步的工具结果；模型定义用固定响应覆盖用量证据。
const echoTool = defineTool({
  id: 'acceptance.echo',
  ui: staticToolUI('other', '测试工具'),
  version: '1.0.0',
  description: 'returns a fixed result',
  inputSchema: z.object({}).strict(),
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  sideEffect: 'none',
  approval: 'never',
  timeoutMs: 5_000,
  maxOutputBytes: 1024,
  concurrency: 'safe',
  execute: async () => ({ ok: true })
})

const workflowDefinition: AgentDefinition = {
  id: 'acceptance.workflow',
  version: '1.0.0',
  kind: 'workflow',
  systemPrompt: 'return the fixed tool result',
  allowedTools: ['acceptance.echo'],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'acceptance-workflow-proposal/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {},
  toolWorkflow: [{ toolId: 'acceptance.echo', input: {} }]
}

const modelDefinition: AgentDefinition = {
  id: 'acceptance.model',
  version: '1.0.0',
  kind: 'single',
  systemPrompt: 'return the fixed result',
  allowedTools: [],
  outputSchema: z.object({ ok: z.boolean() }).strict(),
  proposalSchema: 'acceptance-model-proposal/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {}
}

interface TestRuntime {
  base: string
  store: AgentStore
  db: ReturnType<typeof openDatabase>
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
          usage: { inputTokens: 3, outputTokens: 2 },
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
    services: {
      agent: { harness, store, sandbox },
      artworkAgent: { watch: () => undefined }
    } as unknown as Services
  })
  cleanups.push(async () => {
    try {
      await app.close()
    } finally {
      try {
        await harness.close()
      } finally {
        try {
          db.close()
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    }
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('server did not expose a port')
  return { base: `http://127.0.0.1:${address.port}`, store, db }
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
  it('registers all artwork workbench definitions for the shared run entrypoint', () => {
    expect(artworkAgentDefinitions.map((definition) => definition.id)).toEqual([
      'artwork.prompt.reverse',
      'artwork.prompt.suggestion',
      'artwork.prompt.sync',
      'artwork.image.generate'
    ])

    // 核心目录只放不绑定域的定义：立绘定义随 artProject 域注册，不再进这里。
    expect(coreAgentDefinitions.map((definition) => definition.id)).toEqual([
      'agent.debug.chat',
      'agent.session.compact'
    ])
    // 别名的重复声明只在核心清单里：适配器与目录都必须经由它取定义，不能再各自拼装。
    const catalog = readFileSync(join(repoRoot, 'apps/server/src/application/agent/catalog/index.ts'), 'utf8')
    expect(catalog).toContain('coreAgentDefinitions')
    const adapter = readFileSync(join(repoRoot, 'apps/server/src/application/agent/adapter.ts'), 'utf8')
    expect(adapter).toContain('collectAgentDefinitions(domains)')
    expect(adapter.match(/\bcreateAgentHarness\s*\(/g)).toHaveLength(1)
  })

  it('stores artwork workbench results by agent run instead of creating jobs', async () => {
    const { db } = await startApp()

    for (const table of [
      'prompt_reverse_results',
      'prompt_suggestions',
      'prompt_sync_results',
      'generation_jobs'
    ]) {
      const columns = db.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>
      expect(
        columns.map((column) => column.name),
        table
      ).toContain('agent_run_id')
      expect(
        columns.map((column) => column.name),
        table
      ).not.toContain('job_id')
    }
    const candidateColumns = db.prepare('pragma table_info("generation_candidates")').all() as Array<{
      name: string
    }>
    expect(candidateColumns.map((column) => column.name)).toContain('generation_job_id')
    expect(candidateColumns.map((column) => column.name)).not.toContain('job_id')
    expect(db.prepare('select count(*) as count from jobs').get()).toEqual({ count: 0 })
  })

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
})

describe('agent layer runtime smoke', function workflowAndUsageEvidence() {
  it('completes a tool workflow run with checkpoint evidence and no children', async () => {
    const { base, store } = await startApp()
    const runId = await createRun(base, {
      definitionId: workflowDefinition.id,
      provider: null,
      idempotencyKey: 'acceptance-workflow'
    })
    expect(await waitForTerminal(base, runId)).toBe('completed')
    const kinds = await readEventKinds(store, runId)
    expect(kinds).toContain('checkpoint')
    // tool_workflow 不调用 Provider，因此不应出现用量事件。
    expect(kinds).not.toContain('usage')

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
    const events = await store.readEvents(runId, 0)
    const kinds = events.map((event) => event.kind)
    expect(kinds).toContain('checkpoint')
    expect(kinds).toContain('usage')
    const usage = events.find((event) => event.kind === 'usage')
    if (usage === undefined) throw new Error('model run did not persist a usage event')
    const payload = usage.payload as {
      kind: string
      usage: { inputTokens: number; outputTokens: number }
    }
    expect(payload.usage.inputTokens).toBeGreaterThan(0)
    expect(payload.usage.outputTokens).toBeGreaterThan(0)
  })
})
