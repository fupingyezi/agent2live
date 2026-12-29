import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { hashCanonical, sha256Hex, type ProviderModelSelection } from '@agent2live/contracts'
import {
  staticToolUI,
  defineTool,
  type AgentBaseVerifier,
  type AgentDefinition,
  type ProviderChatInput,
  type ToolHandle
} from '@agent2live/agent-runtime'
import { type SandboxBackend } from '../../sandbox/backend'
import type { AgentDomainRegistration } from '../../../domains/live2d'
import { ARTWORK_AGENT_SCOPE, artworkAgentDefinitions } from '../../../domains/artwork'
import { ProviderError, type ChatProvider, type ChatRequest } from '@agent2live/providers'
import type { AssetService } from '../../../platform/services/assets'
import { AppError } from '../../../platform/errors'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import type { ProviderConnectionService } from '../../../domains/provider'
import type { ProviderInvocationService } from '../../../domains/provider'
import type { ProviderRegistry } from '../../../domains/provider'
import type { McpToolDescriptor } from '../../mcp/client'
import {
  mcpContractHash,
  type ToolDefinitionRecord,
  type ToolSourceService,
  type ToolSourceSyncResult
} from '../../mcp/tool-server'
import { createAgentRuntime, createServerMediaResolver, normalizeAgentToolError } from '../adapter'
import { createServerProviderGateway } from '../gateway-provider'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function fakeSandbox(): SandboxBackend {
  return {
    async availability() {
      return {
        available: false,
        backend: 'unavailable',
        profileVersion: 'node22-typescript/1',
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
}

function fakeDomainTool(id = 'test.domain.tool'): ToolHandle {
  return defineTool({
    id,
    ui: staticToolUI('other', `工具 · ${id}`),
    version: '1.0.0',
    description: 'domain tool',
    inputSchema: z.object({}),
    outputSchema: z.object({ ok: z.boolean() }),
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    concurrency: 'safe',
    execute: async () => ({ ok: true })
  })
}

function fakeDomainDefinition(overrides: Record<string, unknown> = {}): AgentDefinition {
  return {
    id: 'test.domain.agent',
    version: '1.0.0',
    kind: 'workflow',
    systemPrompt: 'domain',
    allowedTools: ['test.domain.tool'],
    outputSchema: z.object({ ok: z.boolean() }),
    proposalSchema: 'test-domain/1',
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: {},
    toolWorkflow: [{ toolId: 'test.domain.tool', input: {} }],
    ...overrides
  } as unknown as AgentDefinition
}

function fakeDomain(overrides: Partial<AgentDomainRegistration> = {}): AgentDomainRegistration {
  return {
    scopeKind: 'fakeDomain',
    definitions: [fakeDomainDefinition()],
    tools: [fakeDomainTool()],
    resolveSnapshot: async (scopeId, context) => ({
      snapshot: { scopeId, context },
      baseHashes: { fakeDomain: 'a'.repeat(64) }
    }),
    verifyBase: async () => [],
    ...overrides
  }
}

/**
 * 立绘域替身：定义用真实定义以覆盖跨域共存，快照与基底换成可断言的空实现。
 * 立绘定义随域注册后不再进核心目录，需要它们的用例必须显式挂这个域。
 */
function artworkDomain(overrides: Partial<AgentDomainRegistration> = {}): AgentDomainRegistration {
  return {
    scopeKind: ARTWORK_AGENT_SCOPE,
    definitions: artworkAgentDefinitions,
    tools: [],
    resolveSnapshot: async () => ({ snapshot: {}, baseHashes: {} }),
    verifyBase: async () => [],
    ...overrides
  }
}

function runtimeWithDomains(
  options: {
    domains?: readonly AgentDomainRegistration[]
    baseVerifier?: AgentBaseVerifier
    completionGuard?: Parameters<typeof createAgentRuntime>[0]['completionGuard']
  } = {}
): ReturnType<typeof createAgentRuntime> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
  const db = openDatabase(join(dir, 'adapter.sqlite'))
  migrate(db, migrations)
  cleanups.push(() => db.close())
  return createAgentRuntime({
    db,
    dataDir: dir,
    services: {
      providerRegistry: {} as unknown as ProviderRegistry,
      providerConnections: {} as unknown as ProviderConnectionService,
      providerInvocations: {} as unknown as ProviderInvocationService,
      assets: { openContent: () => ({}) } as unknown as AssetService
    },
    clock: { now: () => 1000 },
    sandbox: fakeSandbox(),
    ...(options.domains === undefined ? {} : { domains: options.domains }),
    ...(options.baseVerifier === undefined ? {} : { baseVerifier: options.baseVerifier }),
    ...(options.completionGuard === undefined ? {} : { completionGuard: options.completionGuard })
  })
}

/** 等待恢复测试只关心基底重验：checkpoint 的 baseHashes 是唯一被读取的记录。 */
async function seedWaitingRun(
  bundle: ReturnType<typeof createAgentRuntime>,
  input: {
    id: string
    definitionId: string
    scope: { kind: string; id: string }
    baseHashes: Record<string, string>
  }
): Promise<void> {
  await bundle.store.createRun({
    id: input.id,
    sessionId: `ases_${input.id}`,
    parentRunId: null,
    parentSessionId: null,
    depth: 0,
    definitionId: input.definitionId,
    definitionVersion: '1.0.0',
    scope: input.scope,
    inputHash: 'a'.repeat(64),
    context: {},
    baseHashes: input.baseHashes,
    provider: null,
    idempotencyKey: `idem-${input.id}`,
    createdAt: 1000
  })
  // 状态机不允许 queued 直达 waiting_user；先进入 running 再挂起。
  await bundle.store.updateRun(input.id, { status: 'running' })
  await bundle.store.updateRun(input.id, { status: 'waiting_user' })
  await bundle.store.appendEvent({
    schemaVersion: 'agent-chunk/2',
    surfaceOp: 'none',
    eventId: `evt_${input.id}`,
    runId: input.id,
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
      baseHashes: input.baseHashes
    },
    eventHash: hashCanonical(input.baseHashes)
  })
}

function modelSelection(connectionId = 'conn_1'): ProviderModelSelection {
  return {
    providerConnectionId: connectionId,
    modelId: 'm',
    adapter: 'mock',
    capabilities: {
      schemaVersion: 'provider-capabilities/1',
      chat: { maxImages: 6, maxPromptChars: 20_000, supportsVision: true }
    }
  }
}

interface InvocationLog {
  starts: Array<{ connectionId: string; purpose: string; requestHash: string; model: string | null }>
  successes: Array<{ latencyMs: number; inputUnits?: number | null; outputUnits?: number | null }>
  failures: Array<{ code: string; latencyMs: number }>
}

function fakeInvocations(): { service: ProviderInvocationService; log: InvocationLog } {
  const log: InvocationLog = { starts: [], successes: [], failures: [] }
  let seq = 0
  const service = {
    start(input: InvocationLog['starts'][number]) {
      log.starts.push(input)
      seq += 1
      return `pinv_${seq}`
    },
    succeed(_id: string, usage: InvocationLog['successes'][number]) {
      log.successes.push(usage)
    },
    fail(_id: string, code: string, latencyMs: number) {
      log.failures.push({ code, latencyMs })
    }
  } as unknown as ProviderInvocationService
  return { service, log }
}

function fakeConnections(input: {
  selections: Array<{ connectionId: string; options: { requireVision?: boolean } | undefined }>
  capabilities?: {
    maxOutputTokens?: number
    contextWindowTokens?: number
  }
}): ProviderConnectionService {
  return {
    resolveModel(
      connectionId: string,
      _kind: string,
      _modelId?: string,
      options?: { requireVision?: boolean }
    ) {
      input.selections.push({ connectionId, options })
      const selection = modelSelection(connectionId)
      return {
        ...selection,
        capabilities: {
          ...selection.capabilities,
          chat: {
            ...selection.capabilities.chat!,
            ...input.capabilities
          }
        }
      }
    }
  } as unknown as ProviderConnectionService
}

function baseRequest(): ProviderChatInput {
  return {
    runId: 'arun_1',
    stepIndex: 2,
    definitionId: 'test.echo',
    connectionId: 'conn_1',
    modelId: 'm',
    messages: [
      { role: 'system', text: 'policy' },
      {
        role: 'user',
        text: 'look',
        images: [
          {
            assetId: 'ast_1',
            mimeType: 'image/png',
            data: Buffer.from('pixels'),
            hash: 'a'.repeat(64)
          }
        ]
      },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'c1', name: 'test.tool', argumentsJson: '{"a":1}' }]
      },
      { role: 'tool', text: 'result', toolCallId: 'c1' }
    ],
    tools: [{ name: 'test.tool', description: 'does work', parametersJson: { type: 'object' } }],
    maxTokens: 1000,
    responseFormat: 'json',
    signal: new AbortController().signal
  }
}

describe('createServerProviderGateway', () => {
  it('reports negotiated model capabilities', async () => {
    const { service } = fakeInvocations()
    const gateway = createServerProviderGateway({
      registry: {} as ProviderRegistry,
      connections: fakeConnections({
        selections: [],
        capabilities: {
          maxOutputTokens: 16_000,
          contextWindowTokens: 1_000_000
        }
      }),
      invocations: service,
      clock: { now: () => 7000 }
    })
    await expect(gateway.capabilities?.({ connectionId: 'conn_1', modelId: 'm' })).resolves.toEqual({
      maxOutputTokens: 16_000,
      contextWindowTokens: 1_000_000
    })
  })

  it('maps messages, tools and results across the provider protocols', async () => {
    const { service, log } = fakeInvocations()
    const selections: Array<{ connectionId: string; options: { requireVision?: boolean } | undefined }> = []
    const captured: ChatRequest[] = []
    const provider: ChatProvider = {
      kind: 'chat',
      async generate(request) {
        captured.push(request)
        return {
          text: 'done',
          model: 'm',
          providerRequestId: 'req_1',
          usage: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 3 },
          toolCalls: [{ id: 'c2', name: 'test.tool', argumentsJson: '{"b":2}' }]
        }
      }
    }
    const registry = {
      async chat() {
        return provider
      }
    } as unknown as ProviderRegistry
    const gateway = createServerProviderGateway({
      registry,
      connections: fakeConnections({ selections }),
      invocations: service,
      clock: { now: () => 7000 }
    })

    const result = await gateway.chat(baseRequest())

    expect(selections[0]?.options?.requireVision).toBe(true)
    const request = captured[0]
    if (!request) throw new Error('provider request was not captured')
    expect(request.messages[0]).toEqual({ role: 'system', content: 'policy' })
    expect(request.messages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: Buffer.from('pixels') }
      ]
    })
    expect(request.messages[2]).toEqual({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'test.tool', argumentsJson: '{"a":1}' }]
    })
    expect(request.messages[3]).toEqual({ role: 'tool', content: 'result', toolCallId: 'c1' })
    expect(request.tools?.[0]?.function.name).toBe('test.tool')
    expect(request.responseFormat).toBe('json')
    expect(result).toEqual({
      text: 'done',
      toolCalls: [{ id: 'c2', name: 'test.tool', argumentsJson: '{"b":2}' }],
      usage: { inputTokens: 5, outputTokens: 2, cachedInputTokens: 3 },
      providerRequestId: 'req_1'
    })
    expect(log.starts).toHaveLength(1)
    expect(log.starts[0]?.purpose).toBe('prompt.suggestion')
    expect(log.starts[0]?.requestHash).toMatch(/^[0-9a-f]{64}$/)
    expect(log.successes).toEqual([{ latencyMs: 0, inputUnits: 5, outputUnits: 2, cachedInputUnits: 3 }])
    expect(log.failures).toHaveLength(0)
  })

  it('attributes prompt.reverse calls to their business purpose', async () => {
    const { service, log } = fakeInvocations()
    const provider: ChatProvider = {
      kind: 'chat',
      async generate() {
        return { text: '{}', model: 'm', providerRequestId: null, usage: null }
      }
    }
    const registry = {
      async chat() {
        return provider
      }
    } as unknown as ProviderRegistry
    const gateway = createServerProviderGateway({
      registry,
      connections: fakeConnections({ selections: [] }),
      invocations: service,
      clock: { now: () => 7000 }
    })

    await gateway.chat({ ...baseRequest(), definitionId: 'artwork.prompt.reverse' })

    expect(log.starts[0]?.purpose).toBe('prompt.reverse')
  })

  it('preserves provider resolution error codes', async () => {
    const { service, log } = fakeInvocations()
    const connections = {
      resolveModel() {
        throw new AppError('PROVIDER_NOT_CONFIGURED', {})
      }
    } as unknown as ProviderConnectionService
    const gateway = createServerProviderGateway({
      registry: {} as unknown as ProviderRegistry,
      connections,
      invocations: service,
      clock: { now: () => 7000 }
    })

    await expect(gateway.chat(baseRequest())).rejects.toMatchObject({
      name: 'AgentRuntimeError',
      code: 'PROVIDER_NOT_CONFIGURED'
    })
    expect(log.starts).toHaveLength(0)
  })

  it('preserves provider error codes across the harness boundary', async () => {
    const { service, log } = fakeInvocations()
    const provider: ChatProvider = {
      kind: 'chat',
      async generate() {
        throw new ProviderError('PROVIDER_AUTH_FAILED', 'bad key')
      }
    }
    const registry = {
      async chat() {
        return provider
      }
    } as unknown as ProviderRegistry
    const gateway = createServerProviderGateway({
      registry,
      connections: fakeConnections({ selections: [] }),
      invocations: service,
      clock: { now: () => 9000 }
    })

    await expect(gateway.chat(baseRequest())).rejects.toMatchObject({
      name: 'AgentRuntimeError',
      code: 'PROVIDER_AUTH_FAILED'
    })
    expect(log.failures).toEqual([{ code: 'PROVIDER_AUTH_FAILED', latencyMs: 0 }])
  })

  it('forwards provider stream deltas to onDelta and records the completed result', async () => {
    const { service, log } = fakeInvocations()
    const deltas: string[] = []
    const provider: ChatProvider = {
      kind: 'chat',
      async generate() {
        throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'generate must not be called')
      },
      async *generateStream() {
        yield { type: 'text_delta', text: 'he' }
        yield { type: 'text_delta', text: 'llo' }
        yield {
          type: 'completed',
          result: {
            text: 'hello',
            model: 'm',
            providerRequestId: 'req_stream',
            usage: { inputTokens: 4, outputTokens: 1 }
          }
        }
      }
    }
    const registry = {
      async chat() {
        return provider
      }
    } as unknown as ProviderRegistry
    const gateway = createServerProviderGateway({
      registry,
      connections: fakeConnections({ selections: [] }),
      invocations: service,
      clock: { now: () => 7000 }
    })

    const result = await gateway.chat({ ...baseRequest(), onDelta: (text) => deltas.push(text) })

    expect(deltas).toEqual(['he', 'llo'])
    expect(result).toEqual({
      text: 'hello',
      toolCalls: [],
      usage: { inputTokens: 4, outputTokens: 1 },
      providerRequestId: 'req_stream'
    })
    expect(log.successes).toEqual([{ latencyMs: 0, inputUnits: 4, outputUnits: 1, cachedInputUnits: null }])
  })

  it('falls back to a single full-text onDelta call for non-streaming providers', async () => {
    const { service } = fakeInvocations()
    const deltas: string[] = []
    const provider: ChatProvider = {
      kind: 'chat',
      async generate() {
        return { text: 'whole', model: 'm', providerRequestId: null, usage: null }
      }
    }
    const registry = {
      async chat() {
        return provider
      }
    } as unknown as ProviderRegistry
    const gateway = createServerProviderGateway({
      registry,
      connections: fakeConnections({ selections: [] }),
      invocations: service,
      clock: { now: () => 7000 }
    })

    const result = await gateway.chat({ ...baseRequest(), onDelta: (text) => deltas.push(text) })

    expect(deltas).toEqual(['whole'])
    expect(result.text).toBe('whole')
  })

  it('stops forwarding deltas once the request is aborted', async () => {
    const { service } = fakeInvocations()
    const controller = new AbortController()
    const deltas: string[] = []
    const provider: ChatProvider = {
      kind: 'chat',
      async generate() {
        return { text: 'unused', model: 'm', providerRequestId: null, usage: null }
      },
      async *generateStream() {
        controller.abort()
        yield { type: 'text_delta', text: 'after abort' }
        yield {
          type: 'completed',
          result: { text: 'after abort', model: 'm', providerRequestId: null, usage: null }
        }
      }
    }
    const registry = {
      async chat() {
        return provider
      }
    } as unknown as ProviderRegistry
    const gateway = createServerProviderGateway({
      registry,
      connections: fakeConnections({ selections: [] }),
      invocations: service,
      clock: { now: () => 7000 }
    })

    const result = await gateway.chat({
      ...baseRequest(),
      signal: controller.signal,
      onDelta: (text) => deltas.push(text)
    })

    expect(deltas).toEqual([])
    expect(result.text).toBe('after abort')
  })

  it('records a failed invocation and rethrows', async () => {
    const { service, log } = fakeInvocations()
    const provider: ChatProvider = {
      kind: 'chat',
      async generate() {
        throw Object.assign(new Error('boom'), { code: 'PROVIDER_UNAVAILABLE' })
      }
    }
    const registry = {
      async chat() {
        return provider
      }
    } as unknown as ProviderRegistry
    const gateway = createServerProviderGateway({
      registry,
      connections: fakeConnections({ selections: [] }),
      invocations: service,
      clock: { now: () => 9000 }
    })

    await expect(gateway.chat(baseRequest())).rejects.toThrow('boom')
    expect(log.failures).toEqual([{ code: 'PROVIDER_UNAVAILABLE', latencyMs: 0 }])
    expect(log.successes).toHaveLength(0)
  })
})

describe('createServerMediaResolver', () => {
  it('resolves asset bytes with their content hash', async () => {
    const bytes = Buffer.from('image-bytes')
    const assets = {
      openContent(id: string) {
        return {
          asset: { id, mediaType: 'image/png' as const },
          bytes
        }
      }
    } as unknown as AssetService
    const resolver = createServerMediaResolver({ assets })

    const part = await resolver.resolve('ast_1')

    expect(part).toEqual({
      assetId: 'ast_1',
      mimeType: 'image/png',
      data: bytes,
      hash: sha256Hex(bytes)
    })
  })
})

function fakeToolSource(options: {
  syncResults?: ToolSourceSyncResult[]
  approved?: ToolDefinitionRecord[]
  remote?: McpToolDescriptor[]
}): ToolSourceService {
  return {
    async syncStored() {
      return options.syncResults ?? []
    },
    listApproved() {
      return options.approved ?? []
    },
    async listRemoteTools() {
      return options.remote ?? []
    }
  } as unknown as ToolSourceService
}

function approvedRecord(inputSchema: Record<string, unknown>): ToolDefinitionRecord {
  const schemaHash = mcpContractHash({
    name: 'export_psd',
    description: 'export tool',
    inputSchema
  })
  return {
    id: 'tdef_1',
    serverId: 'figma',
    toolName: 'export_psd',
    modelName: 'mcp.figma.export_psd@1',
    schemaHash,
    approvedSchemaHash: schemaHash,
    risk: 'network',
    status: 'approved',
    createdAt: 1000,
    updatedAt: 1000
  }
}

describe('createAgentRuntime', () => {
  it('discovers host extension tools added after runtime creation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const extraTools: ToolHandle[] = []
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      extraTools: () => extraTools
    })

    expect(bundle.sideEffectOf('custom.project-summary')).toBeNull()
    extraTools.push(fakeDomainTool('custom.project-summary'))
    expect(bundle.sideEffectOf('custom.project-summary')).toBe('none')
  })

  it('wires a harness that rejects unknown definitions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const assets = {
      openContent() {
        return { asset: { mediaType: 'image/png' as const }, bytes: Buffer.from('x') }
      }
    } as unknown as AssetService
    const sandbox = fakeSandbox()
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets
      },
      clock: { now: () => 1000 },
      sandbox
    })

    expect(bundle.sandbox).toBe(sandbox)
    // 执行工具与扫描共用同一份句柄：声明为 proposal 的产物不触发逐次审批。
    expect(bundle.sideEffectOf('sandbox.execute_script')).toBe('proposal')
    expect(bundle.sideEffectOf('unregistered.tool')).toBeNull()
    expect(await bundle.harness.getRun('arun_missing')).toBeNull()
    await expect(
      bundle.harness.createRun({
        definitionId: 'test.echo',
        definitionVersion: '1.0.0',
        scope: { kind: 'test', id: 't1' },
        context: {},
        provider: { connectionId: 'conn_1', modelId: 'm' },
        idempotencyKey: 'key-1'
      })
    ).rejects.toMatchObject({ code: 'AGENT_DEFINITION_NOT_FOUND' })
  })

  it('syncs stored sources and registers approved mcp tools on the bundle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const schema = {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    }
    const syncResults: ToolSourceSyncResult[] = [
      {
        serverId: 'figma',
        status: 'healthy',
        discovered: 1,
        created: 0,
        changed: 0,
        unchanged: 1,
        disabled: 0,
        rejected: []
      }
    ]
    const approved: ToolDefinitionRecord[] = [approvedRecord(schema)]
    const toolSource = fakeToolSource({
      syncResults,
      approved,
      remote: [{ name: 'export_psd', description: 'export tool', inputSchema: schema }]
    })
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      toolSource
    })

    expect(bundle.toolSource).toBe(toolSource)
    expect(bundle.sideEffectOf('mcp.figma.export_psd@1')).toBeNull()
    await expect(bundle.syncToolSources()).resolves.toEqual(syncResults)
    expect(bundle.sideEffectOf('mcp.figma.export_psd@1')).toBe('external')

    approved.length = 0
    await bundle.syncToolSources()
    expect(bundle.sideEffectOf('mcp.figma.export_psd@1')).toBeNull()
    expect(bundle.sideEffectOf('sandbox.execute_script')).toBe('proposal')
  })

  it('entrypoints unavailable sources without failing and treats zero sources as a no-op', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const unavailable: ToolSourceSyncResult = {
      serverId: 'broken',
      status: 'unavailable',
      discovered: 0,
      created: 0,
      changed: 0,
      unchanged: 0,
      disabled: 0,
      rejected: [],
      errorCode: 'TOOL_SOURCE_CONFIG_INVALID'
    }
    const toolSource = fakeToolSource({ syncResults: [unavailable] })
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      toolSource
    })

    await expect(bundle.syncToolSources()).resolves.toEqual([unavailable])
    await expect(bundle.syncToolSources()).resolves.toEqual([unavailable])
  })

  it('does not require a tool source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox()
    })

    expect(bundle.toolSource).toBeNull()
    await expect(bundle.syncToolSources()).resolves.toEqual([])
  })

  it('keeps readiness independent from a hung tool source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    let release!: (results: ToolSourceSyncResult[]) => void
    const hung = new Promise<ToolSourceSyncResult[]>((resolve) => {
      release = resolve
    })
    const toolSource = {
      syncStored: () => hung,
      listApproved: () => [],
      listRemoteTools: async () => []
    } as unknown as ToolSourceService
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      toolSource
    })

    const startedAt = Date.now()
    expect(bundle.startToolSourceSync()).toBeUndefined()
    await expect(bundle.harness.getRun('arun_missing')).resolves.toBeNull()
    expect(Date.now() - startedAt).toBeLessThan(1_000)

    release([])
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('waits for a hung background sync only until the shutdown deadline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    let release!: (results: ToolSourceSyncResult[]) => void
    const hung = new Promise<ToolSourceSyncResult[]>((resolve) => {
      release = resolve
    })
    const toolSource = {
      syncStored: () => hung,
      listApproved: () => [],
      listRemoteTools: async () => []
    } as unknown as ToolSourceService
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      toolSource
    })

    bundle.startToolSourceSync()
    const startedAt = Date.now()
    await bundle.waitForToolSourceSync(20)
    expect(Date.now() - startedAt).toBeLessThan(500)

    release([])
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('logs background registration failures without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const toolSource = {
      async syncStored() {
        return []
      },
      listApproved() {
        throw new Error('registration exploded')
      },
      async listRemoteTools() {
        return []
      }
    } as unknown as ToolSourceService
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      toolSource
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      expect(bundle.startToolSourceSync()).toBeUndefined()
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith('mcp tool source background sync failed', {
          code: 'Error'
        })
      })
    } finally {
      errorSpy.mockRestore()
    }
    // 背景失败不影响后续同步尝试。
    await expect(bundle.syncToolSources()).rejects.toThrow('registration exploded')
  })
})

describe('createAgentRuntime domain composition', () => {
  it('composes domain definitions and tools onto the same harness as prompt.reverse', async () => {
    const resolveSnapshot = vi.fn(async (scopeId: string, context: Record<string, unknown>) => ({
      snapshot: { scopeId, context },
      baseHashes: { fakeDomain: 'a'.repeat(64) }
    }))
    const bundle = runtimeWithDomains({ domains: [fakeDomain({ resolveSnapshot }), artworkDomain()] })

    expect(bundle.sideEffectOf('test.domain.tool')).toBe('none')
    expect(bundle.sideEffectOf('sandbox.execute_script')).toBe('proposal')

    const run = await bundle.harness.createRun({
      definitionId: 'test.domain.agent',
      definitionVersion: '1.0.0',
      scope: { kind: 'fakeDomain', id: 'scope_1' },
      context: { documentId: 'scope_1' },
      provider: null,
      idempotencyKey: 'domain-run'
    })
    expect(run).toMatchObject({
      definitionId: 'test.domain.agent',
      baseHashes: { fakeDomain: 'a'.repeat(64) }
    })
    expect(resolveSnapshot).toHaveBeenCalledWith('scope_1', { documentId: 'scope_1' })

    await vi.waitFor(
      async () => {
        const settled = await bundle.harness.getRun(run.id)
        expect(settled?.status).toBe('completed')
      },
      { timeout: 5_000 }
    )
    const completed = await bundle.harness.getRun(run.id)
    expect(completed?.output).toMatchObject({
      kind: 'proposal',
      proposalSchema: 'test-domain/1',
      payload: { ok: true }
    })

    // 立绘 definition 在同一 harness 上：缺少 Provider 时返回 Provider 缺失而不是定义缺失。
    await expect(
      bundle.harness.createRun({
        definitionId: 'artwork.prompt.reverse',
        definitionVersion: '1.0.0',
        scope: { kind: 'artProject', id: 'artProject_1' },
        context: {},
        provider: null,
        idempotencyKey: 'prompt-run'
      })
    ).rejects.toMatchObject({ code: 'AGENT_PROVIDER_REQUIRED' })
  })

  it('keeps unregistered scope kinds on the passthrough provider', async () => {
    const resolveSnapshot = vi.fn(async () => ({ snapshot: {}, baseHashes: { fakeDomain: 'a'.repeat(64) } }))
    const bundle = runtimeWithDomains({ domains: [fakeDomain({ resolveSnapshot })] })

    // 定义来自已注册的域，但作用域种类没人认领：快照取请求上下文本身，基底 hash 留空。
    const run = await bundle.harness.createRun({
      definitionId: 'test.domain.agent',
      definitionVersion: '1.0.0',
      scope: { kind: 'otherProject', id: 'other_1' },
      context: { draftId: 'draft_1' },
      provider: null,
      idempotencyKey: 'other-run'
    })
    expect(run.baseHashes).toEqual({})
    expect(resolveSnapshot).not.toHaveBeenCalled()
  })

  it('routes artProject snapshots to the artwork domain', async () => {
    const resolveSnapshot = vi.fn(async () => ({
      snapshot: {},
      baseHashes: { draft_1: 'b'.repeat(64) }
    }))
    const bundle = runtimeWithDomains({ domains: [fakeDomain(), artworkDomain({ resolveSnapshot })] })

    const run = await bundle.harness.createRun({
      definitionId: 'artwork.prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artProject_1' },
      context: { draftId: 'draft_1' },
      provider: { connectionId: 'conn_1', modelId: 'm' },
      idempotencyKey: 'art-run'
    })
    expect(resolveSnapshot).toHaveBeenCalledWith('artProject_1', { draftId: 'draft_1' })
    expect(run.baseHashes).toEqual({ draft_1: 'b'.repeat(64) })

    await vi.waitFor(
      async () => {
        const settled = await bundle.harness.getRun(run.id)
        expect(settled?.status).toBe('failed')
      },
      { timeout: 5_000 }
    )
  })

  it('dispatches base verification by scope kind and falls back for unregistered kinds', async () => {
    const domainVerify = vi.fn(async () => ['scope_1'])
    const fallbackVerify = vi.fn(async () => ['draft_1'])
    const bundle = runtimeWithDomains({
      domains: [fakeDomain({ verifyBase: domainVerify })],
      baseVerifier: { verify: fallbackVerify }
    })

    const domainBase = { fakeDomain: 'a'.repeat(64) }
    await seedWaitingRun(bundle, {
      id: 'arun_domain_base',
      definitionId: 'test.domain.agent',
      scope: { kind: 'fakeDomain', id: 'scope_1' },
      baseHashes: domainBase
    })
    const domainRun = await bundle.harness.resume('arun_domain_base')
    expect(domainRun).toMatchObject({ status: 'failed', errorCode: 'AGENT_RESUME_BASE_CHANGED' })
    expect(domainVerify).toHaveBeenCalledWith('scope_1', domainBase)
    expect(fallbackVerify).not.toHaveBeenCalled()

    const artBase = { draft_1: 'b'.repeat(64) }
    await seedWaitingRun(bundle, {
      id: 'arun_art_base',
      definitionId: 'test.domain.agent',
      scope: { kind: 'otherProject', id: 'artProject_1' },
      baseHashes: artBase
    })
    const artRun = await bundle.harness.resume('arun_art_base')
    expect(artRun).toMatchObject({ status: 'failed', errorCode: 'AGENT_RESUME_BASE_CHANGED' })
    expect(fallbackVerify).toHaveBeenCalledWith({ kind: 'otherProject', id: 'artProject_1' }, artBase)
    expect(domainVerify).toHaveBeenCalledTimes(1)
  })

  it('rejects duplicate scope kinds, definition identities and tool ids at startup', () => {
    expect(() => runtimeWithDomains({ domains: [fakeDomain(), fakeDomain()] })).toThrow(
      /duplicate agent scope kind: fakeDomain/
    )
    expect(() =>
      runtimeWithDomains({ domains: [fakeDomain(), fakeDomain({ scopeKind: 'fakeOther' })] })
    ).toThrow(/duplicate agent definition: test.domain.agent@1.0.0/)
    expect(() =>
      runtimeWithDomains({
        domains: [fakeDomain({ definitions: [fakeDomainDefinition({ id: 'agent.session.compact' })] })]
      })
    ).toThrow(/duplicate agent definition: agent.session.compact@1.0.0/)
    expect(() =>
      runtimeWithDomains({ domains: [fakeDomain({ tools: [fakeDomainTool('sandbox.execute_script')] })] })
    ).toThrow(/duplicate agent tool id: sandbox.execute_script/)
    for (const reserved of ['artifact.read', 'skill.read_reference', 'agent.ask_user']) {
      expect(() =>
        runtimeWithDomains({ domains: [fakeDomain({ tools: [fakeDomainTool(reserved)] })] })
      ).toThrow(`duplicate agent tool id: ${reserved}`)
    }
  })

  it('refuses to assemble a catalog that cannot run', () => {
    // 版本号不是三段式：按版本查找的派发会直接落空。
    expect(() =>
      runtimeWithDomains({
        domains: [fakeDomain({ definitions: [fakeDomainDefinition({ version: '1' })] })]
      })
    ).toThrow(/DEFINITION_VERSION_INVALID/)
    // pipeline 引用了未注册的子定义。
    expect(() =>
      runtimeWithDomains({
        domains: [
          fakeDomain({
            definitions: [
              {
                id: 'test.domain.pipeline',
                version: '1.0.0',
                kind: 'pipeline',
                outputSchema: z.object({ ok: z.boolean() }),
                proposalSchema: 'test-pipeline/1',
                limits: { tokenBudget: 1000 },
                allowedChildren: [{ definitionId: 'test.domain.child', definitionVersion: '1.0.0' }],
                pipeline: async () => ({ ok: true })
              } as unknown as AgentDefinition
            ]
          })
        ]
      })
    ).toThrow(/PIPELINE_CHILD_DEFINITION_MISSING/)
  })

  it('allows one explicit domain to own the artProject scope', async () => {
    const resolveSnapshot = vi.fn(async () => ({ snapshot: {}, baseHashes: {} }))
    const bundle = runtimeWithDomains({
      domains: [fakeDomain({ scopeKind: 'artProject', resolveSnapshot })]
    })
    await bundle.harness.createRun({
      definitionId: 'test.domain.agent',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artProject_1' },
      context: {},
      provider: null,
      idempotencyKey: 'art-domain-owned'
    })
    expect(resolveSnapshot).toHaveBeenCalledWith('artProject_1', {})
  })
})

const appErrorTool = defineTool({
  id: 'test.apperror.tool',
  ui: staticToolUI('other', '测试工具'),
  version: '1.0.0',
  description: 'throws a host AppError',
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  sideEffect: 'none',
  approval: 'never',
  timeoutMs: 1000,
  maxOutputBytes: 1024,
  concurrency: 'safe',
  execute: async () => {
    throw new AppError('LAYER_OPERATION_INVALID', { detail: 'mask too small', secret: 'raw' })
  }
})

const appErrorDefinition: AgentDefinition = {
  id: 'test.apperror.agent',
  version: '1.0.0',
  kind: 'single',
  systemPrompt: 'test policy',
  allowedTools: ['test.apperror.tool'],
  outputSchema: z.object({ done: z.boolean() }).strict(),
  proposalSchema: 'test-apperror/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {}
}

describe('createAgentRuntime tool error normalization', () => {
  it('maps host AppError codes to model-visible failures and audit diagnostics', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-adapter-'))
    const db = openDatabase(join(dir, 'adapter.sqlite'))
    migrate(db, migrations)
    cleanups.push(() => db.close())
    const { service } = fakeInvocations()
    const requests: ChatRequest[] = []
    let turn = 0
    const provider: ChatProvider = {
      kind: 'chat',
      async generate(request) {
        requests.push(request)
        turn += 1
        return turn === 1
          ? {
              text: '',
              model: 'm',
              providerRequestId: null,
              usage: null,
              toolCalls: [{ id: 'call_app', name: 'test.apperror.tool', argumentsJson: '{}' }]
            }
          : { text: '{"done":true}', model: 'm', providerRequestId: null, usage: null }
      }
    }
    const bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {
          async chat() {
            return provider
          }
        } as unknown as ProviderRegistry,
        providerConnections: fakeConnections({ selections: [] }),
        providerInvocations: service,
        assets: { openContent: () => ({}) } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      domains: [
        {
          scopeKind: 'appErrorDomain',
          definitions: [appErrorDefinition],
          tools: [appErrorTool],
          resolveSnapshot: async () => ({ snapshot: {}, baseHashes: {} }),
          verifyBase: async () => []
        }
      ]
    })
    const run = await bundle.harness.createRun({
      definitionId: appErrorDefinition.id,
      definitionVersion: appErrorDefinition.version,
      scope: { kind: 'appErrorDomain', id: 'scope_1' },
      context: {},
      provider: { connectionId: 'conn_1', modelId: 'm' },
      idempotencyKey: 'app-error-run'
    })
    const settled = await bundle.harness.awaitTerminal(run.id)
    expect(settled.status).toBe('completed')

    const toolMessage = requests[1]?.messages.find((message) => message.role === 'tool')
    expect(typeof toolMessage?.content).toBe('string')
    expect(JSON.parse(toolMessage?.content as string)).toEqual({
      ok: false,
      code: 'LAYER_OPERATION_INVALID',
      detail: 'mask too small'
    })
    const [call] = await bundle.store.listToolCalls(run.id)
    expect(call).toMatchObject({
      toolId: 'test.apperror.tool',
      status: 'failed',
      errorCode: 'LAYER_OPERATION_INVALID',
      diagnostics: { detail: 'mask too small', secret: 'raw' }
    })
  })
})

describe('normalizeAgentToolError', () => {
  it('maps ProviderError to model-visible failures with provider diagnostics', () => {
    expect(
      normalizeAgentToolError(
        new ProviderError('PROVIDER_INVALID_REQUEST', 'provider rejected the request', {
          providerStatus: 400,
          providerCode: 'InvalidParameter'
        })
      )
    ).toMatchObject({
      code: 'PROVIDER_INVALID_REQUEST',
      details: {
        detail: 'provider rejected the request',
        providerStatus: 400,
        providerCode: 'InvalidParameter'
      }
    })
  })
})

describe('createAgentRuntime completion guard', () => {
  it('wires the host completion guard into domain workflow runs', async () => {
    const guard = vi.fn(async () => ({ ok: false as const, code: 'HOST_GUARD_REJECTED' }))
    const bundle = runtimeWithDomains({ domains: [fakeDomain()], completionGuard: guard })
    const run = await bundle.harness.createRun({
      definitionId: 'test.domain.agent',
      definitionVersion: '1.0.0',
      scope: { kind: 'fakeDomain', id: 'scope_1' },
      context: {},
      provider: null,
      idempotencyKey: 'completion-guard'
    })
    const settled = await bundle.harness.awaitTerminal(run.id)
    expect(settled).toMatchObject({ status: 'failed', errorCode: 'HOST_GUARD_REJECTED' })
    expect(guard).toHaveBeenCalledWith(
      expect.objectContaining({ run: expect.objectContaining({ id: run.id }) })
    )
  })
})
