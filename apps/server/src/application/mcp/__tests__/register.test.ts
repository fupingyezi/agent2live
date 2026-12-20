import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type Database from 'better-sqlite3'
import { newId } from '@agent2live/contracts'
import {
  createAgentHarness,
  toolSpecOfHandle,
  type AgentDefinition,
  type AgentHarness,
  type AgentRunRecord,
  type ArtifactStore,
  type ToolHandle
} from '@agent2live/agent-runtime'
import { createAgentStore, type AgentStore } from '../../agent/store'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { AppError } from '../../../platform/errors'
import { systemClock } from '../../../platform/services/clock'
import type {
  McpCallOptions,
  McpClient,
  McpClientFactory,
  McpServerConfig,
  McpToolCallResult,
  McpToolDescriptor
} from '../client'
import {
  MAX_PARAMETERS_JSON_BYTES,
  MCP_TOOL_CALL_TIMEOUT_MS,
  MCP_TOOL_MAX_OUTPUT_BYTES,
  registerApprovedMcpTools
} from '../register'
import { MAX_SCHEMA_BYTES } from '../json-schema'
import {
  createToolSourceService,
  mcpContractHash,
  mcpModelName,
  type ToolDefinitionRecord
} from '../tool-server'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface RecordedCall {
  serverId: string
  toolName: string
  args: Record<string, unknown>
  input: McpCallOptions
}

class FakeToolSource {
  approved: ToolDefinitionRecord[] = []
  remote = new Map<string, McpToolDescriptor[]>()
  remoteError: Error | null = null
  calls: RecordedCall[] = []
  callImpl:
    | ((toolName: string, args: Record<string, unknown>, input: McpCallOptions) => Promise<McpToolCallResult>)
    | null = null

  listApproved(): ToolDefinitionRecord[] {
    return [...this.approved]
  }

  async listRemoteTools(serverId: string): Promise<McpToolDescriptor[]> {
    if (this.remoteError) throw this.remoteError
    return this.remote.get(serverId) ?? []
  }

  async call(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ): Promise<McpToolCallResult> {
    this.calls.push({ serverId, toolName, args, input })
    if (this.callImpl) return this.callImpl(toolName, args, input)
    return { content: [{ type: 'text', text: `${toolName} ok` }], isError: false }
  }
}

interface FakeClientBehaviour {
  tools: McpToolDescriptor[]
  call?: (
    toolName: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ) => Promise<McpToolCallResult>
}

class FakeMcpClientFactory implements McpClientFactory {
  readonly behaviours = new Map<string, FakeClientBehaviour>()
  connects = 0

  async connect(source: McpServerConfig): Promise<McpClient> {
    this.connects += 1
    const behaviour = this.behaviours.get(source.id) ?? { tools: [] }
    return {
      async listTools() {
        return behaviour.tools
      },
      async callTool(toolName, args, input) {
        if (behaviour.call) return behaviour.call(toolName, args, input)
        return { content: [{ type: 'text', text: 'ok' }], isError: false }
      },
      async close() {
        return undefined
      }
    }
  }
}

function realToolSource(clients: McpClientFactory): ReturnType<typeof createToolSourceService> {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-register-service-'))
  const db = openDatabase(join(dir, 'sources.sqlite'))
  migrate(db, migrations)
  let sequence = 0
  const service = createToolSourceService({
    db,
    clock: { now: () => 1234 },
    ids: { next: (kind) => `${kind}_${++sequence}` },
    clients
  })
  cleanups.push(async () => {
    await service.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return service
}

const querySchema: Record<string, unknown> = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false
}

let definitionSequence = 0

function definitionOf(
  toolName: string,
  inputSchema: Record<string, unknown> = querySchema,
  overrides: Partial<ToolDefinitionRecord> = {},
  description = `${toolName} tool`
): ToolDefinitionRecord {
  const serverId = overrides.serverId ?? 'figma'
  const schemaHash = mcpContractHash({ name: toolName, description, inputSchema })
  definitionSequence += 1
  return {
    id: `tdef_${definitionSequence}`,
    serverId,
    toolName,
    modelName: mcpModelName(serverId, toolName),
    schemaHash,
    approvedSchemaHash: schemaHash,
    risk: 'network',
    status: 'approved',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides
  }
}

function descriptorOf(
  toolName: string,
  inputSchema: Record<string, unknown> = querySchema,
  description = `${toolName} tool`
): McpToolDescriptor {
  return { name: toolName, description, inputSchema }
}

/** 用注释关键字撑大 schema，保持结构仍然受支持，只触发字节上限。 */
function schemaWithDescription(descriptionBytes: number): Record<string, unknown> {
  return {
    type: 'object',
    properties: { query: { type: 'string', description: 'x'.repeat(descriptionBytes) } }
  }
}

function captureRegistry(): { handles: ToolHandle[]; registry: { register(handle: ToolHandle): void } } {
  const handles: ToolHandle[] = []
  return {
    handles,
    registry: {
      register(handle) {
        handles.push(handle)
      }
    }
  }
}

interface ExecutionRuntime {
  harness: AgentHarness
  store: AgentStore
  db: Database.Database
  handles: ToolHandle[]
  approvals: string[]
}

function executionRuntime(definition: AgentDefinition, artifacts?: ArtifactStore): ExecutionRuntime {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-register-'))
  const db = openDatabase(join(dir, 'register.sqlite'))
  migrate(db, migrations)
  const store = createAgentStore({ db, clock: systemClock })
  const handles: ToolHandle[] = []
  const approvals: string[] = []
  const harness = createAgentHarness({
    definitions: [definition],
    toolGateway: { list: () => handles },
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
    ownerId: 'mcp-register-test',
    media: {
      async resolve() {
        throw new Error('media is not used by tool_workflow definitions')
      }
    },
    approvalGate: {
      async request(request) {
        approvals.push(request.toolId)
        return { decision: 'approved' }
      }
    },
    ...(artifacts === undefined ? {} : { artifacts })
  })
  cleanups.push(async () => {
    await harness.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { harness, store, db, handles, approvals }
}

function mcpDefinition(modelName: string, input: unknown, allowedTools?: string[]): AgentDefinition {
  return {
    id: 'test.mcp',
    version: '1.0.0',
    kind: 'workflow',
    systemPrompt: 'run the approved mcp tool',
    allowedTools: allowedTools ?? [modelName],
    outputSchema: z.unknown(),
    proposalSchema: 'test-mcp/1',
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: {},
    toolWorkflow: [{ toolId: modelName, input }]
  }
}

async function runDefinition(harness: AgentHarness, idempotencyKey: string): Promise<AgentRunRecord> {
  const run = await harness.createRun({
    definitionId: 'test.mcp',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 'scope-1' },
    context: {},
    provider: null,
    idempotencyKey
  })
  return harness.awaitTerminal(run.id)
}

function proposalPayloadOf(run: AgentRunRecord): unknown {
  if (!run.output || run.output.kind !== 'proposal') {
    throw new Error(`run did not produce a proposal: ${run.status}/${run.errorCode}`)
  }
  return run.output.payload
}

function prepareApproved(
  source: FakeToolSource,
  schema: Record<string, unknown> = querySchema
): ToolDefinitionRecord {
  const record = definitionOf('export_psd', schema)
  source.approved = [record]
  source.remote.set(record.serverId, [descriptorOf('export_psd', schema)])
  return record
}

describe('registerApprovedMcpTools', () => {
  it('registers an approved tool with the external execution contract', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 7000 }
    })

    expect(result).toEqual({ registered: [record.modelName], skipped: [] })
    expect(handles).toHaveLength(1)
    const spec = toolSpecOfHandle(handles[0]!)
    expect(spec).not.toBeNull()
    expect(spec).toMatchObject({
      id: 'mcp.figma.export_psd@1',
      version: '1.0.0',
      description: 'export_psd tool',
      sideEffect: 'external',
      approval: 'policy',
      timeoutMs: 30_000,
      maxOutputBytes: 32_768,
      concurrency: 'exclusive'
    })
    expect(spec?.scope).toBeUndefined()
    expect(spec?.parametersJson).toEqual(querySchema)
    expect(spec?.inputSchema.safeParse({ query: 'x' }).success).toBe(true)
    expect(spec?.inputSchema.safeParse({}).success).toBe(false)
    expect(spec?.outputSchema.safeParse({ anything: true }).success).toBe(true)
    expect(source.calls).toEqual([])
  })

  it('skips pending, disabled, stale-hash and duplicate definitions', async () => {
    const source = new FakeToolSource()
    const valid = definitionOf('export_psd')
    const pending = definitionOf('pending_tool', querySchema, {
      status: 'pending_reapproval',
      approvedSchemaHash: null
    })
    const disabled = definitionOf('disabled_tool', querySchema, { status: 'disabled' })
    const stale = definitionOf('stale_tool', querySchema, { approvedSchemaHash: 'f'.repeat(64) })
    const duplicate = { ...valid, id: `${valid.id}_copy` }
    source.approved = [valid, pending, disabled, stale, duplicate]
    source.remote.set('figma', [
      descriptorOf('export_psd'),
      descriptorOf('stale_tool'),
      descriptorOf('pending_tool'),
      descriptorOf('disabled_tool')
    ])
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 }
    })

    expect(result.registered).toEqual([valid.modelName])
    expect(handles).toHaveLength(1)
    expect(result.skipped.map((skip) => [skip.toolName, skip.reason])).toEqual([
      ['pending_tool', 'not_approved'],
      ['disabled_tool', 'not_approved'],
      ['stale_tool', 'approved_hash_mismatch'],
      ['export_psd', 'duplicate']
    ])
  })

  it('skips a tool when the re-fetched schema no longer matches the approved hash', async () => {
    const source = new FakeToolSource()
    const record = definitionOf('export_psd')
    source.approved = [record]
    source.remote.set('figma', [descriptorOf('export_psd', { type: 'object', properties: {} })])
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 }
    })

    expect(result.registered).toEqual([])
    expect(handles).toEqual([])
    expect(result.skipped).toEqual([
      expect.objectContaining({ toolName: 'export_psd', reason: 'remote_schema_mismatch' })
    ])
  })

  it('skips a tool whose schema uses unsupported JSON Schema constructs', async () => {
    const schema = {
      type: 'object',
      patternProperties: { '^query$': { type: 'string' } }
    }
    const source = new FakeToolSource()
    const record = definitionOf('export_psd', schema)
    source.approved = [record]
    source.remote.set('figma', [descriptorOf('export_psd', schema)])
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 }
    })

    expect(result.registered).toEqual([])
    expect(handles).toEqual([])
    expect(result.skipped).toEqual([expect.objectContaining({ reason: 'schema_unsupported' })])
  })

  it('keeps registering other tools when one schema is unsupported', async () => {
    const badSchema = {
      type: 'object',
      patternProperties: { '^query$': { type: 'string' } }
    }
    const source = new FakeToolSource()
    const good = definitionOf('good_tool')
    const bad = definitionOf('bad_tool', badSchema)
    source.approved = [good, bad]
    source.remote.set('figma', [descriptorOf('good_tool'), descriptorOf('bad_tool', badSchema)])
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 }
    })

    expect(result.registered).toEqual([good.modelName])
    expect(handles.map((handle) => handle.id)).toEqual([good.modelName])
    expect(result.skipped).toEqual([
      expect.objectContaining({ toolName: 'bad_tool', reason: 'schema_unsupported' })
    ])
  })

  it('skips an oversized input schema without blocking the remaining tools', async () => {
    const oversizedSchema = schemaWithDescription(MAX_SCHEMA_BYTES + 1024)
    const source = new FakeToolSource()
    const good = definitionOf('good_tool')
    const oversized = definitionOf('oversized_tool', oversizedSchema)
    source.approved = [good, oversized]
    source.remote.set('figma', [descriptorOf('good_tool'), descriptorOf('oversized_tool', oversizedSchema)])
    const audit = { append: vi.fn() }
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 },
      audit
    })

    expect(result.registered).toEqual([good.modelName])
    expect(handles.map((handle) => handle.id)).toEqual([good.modelName])
    expect(result.skipped).toEqual([
      expect.objectContaining({ toolName: 'oversized_tool', reason: 'schema_unsupported' })
    ])
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tool.registration_skipped',
        outcome: 'denied',
        metadata: { serverId: 'figma', reason: 'schema_unsupported' }
      })
    )
  })

  it('skips a parameters payload that exceeds the registration byte limit', async () => {
    const schema = schemaWithDescription(MAX_PARAMETERS_JSON_BYTES + 1024)
    const source = new FakeToolSource()
    const record = definitionOf('huge_parameters', schema)
    source.approved = [record]
    source.remote.set('figma', [descriptorOf('huge_parameters', schema)])
    const audit = { append: vi.fn() }
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 },
      audit
    })

    expect(result.registered).toEqual([])
    expect(handles).toEqual([])
    expect(result.skipped).toEqual([
      expect.objectContaining({ toolName: 'huge_parameters', reason: 'schema_unsupported' })
    ])
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tool.registration_skipped',
        metadata: { serverId: 'figma', reason: 'schema_unsupported' }
      })
    )
  })

  it('skips a tool whose schema declares a prototype-named property', async () => {
    const schema = JSON.parse('{"type":"object","properties":{"toString":{"type":"string"}}}') as Record<
      string,
      unknown
    >
    const source = new FakeToolSource()
    const record = definitionOf('prototype_tool', schema)
    source.approved = [record]
    source.remote.set('figma', [descriptorOf('prototype_tool', schema)])
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 }
    })

    expect(result.registered).toEqual([])
    expect(handles).toEqual([])
    expect(result.skipped).toEqual([expect.objectContaining({ reason: 'schema_unsupported' })])
  })

  it('bounds the untrusted remote description', async () => {
    const source = new FakeToolSource()
    const description = 'x'.repeat(20_000)
    const record = definitionOf('export_psd', querySchema, {}, description)
    source.approved = [record]
    source.remote.set('figma', [
      {
        name: 'export_psd',
        description,
        inputSchema: querySchema
      }
    ])
    const { handles, registry } = captureRegistry()

    await registerApprovedMcpTools({ toolSource: source, registry, clock: { now: () => 1000 } })

    const spec = toolSpecOfHandle(handles[0]!)
    expect(spec?.description).toBeDefined()
    expect(Buffer.byteLength(spec!.description, 'utf8')).toBeLessThanOrEqual(8192)
    expect(spec?.description.endsWith('[truncated]')).toBe(true)
  })

  it('skips tools missing from the remote source', async () => {
    const source = new FakeToolSource()
    const record = definitionOf('export_psd')
    source.approved = [record]
    source.remote.set('figma', [])
    const { registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 }
    })

    expect(result.registered).toEqual([])
    expect(result.skipped).toEqual([expect.objectContaining({ reason: 'remote_tool_missing' })])
  })

  it('marks every approved tool of an unavailable source and audits the skip', async () => {
    const source = new FakeToolSource()
    const record = definitionOf('export_psd')
    source.approved = [record]
    source.remoteError = new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId: 'figma' })
    const audit = { append: vi.fn() }
    const { handles, registry } = captureRegistry()

    const result = await registerApprovedMcpTools({
      toolSource: source,
      registry,
      clock: { now: () => 1000 },
      audit
    })

    expect(result.registered).toEqual([])
    expect(handles).toEqual([])
    expect(result.skipped).toEqual([expect.objectContaining({ reason: 'source_unavailable' })])
    expect(audit.append).toHaveBeenCalledTimes(1)
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tool.registration_skipped',
        outcome: 'denied',
        metadata: { serverId: 'figma', reason: 'source_unavailable' }
      })
    )
  })

  it('rejects invalid arguments with the converted schema before calling the source', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 42 }))
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1000 }
    })

    const settled = await runDefinition(runtime.harness, 'invalid-arguments')

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_INPUT_INVALID')
    expect(source.calls).toEqual([])
    expect(runtime.approvals).toEqual([])
  })

  it('wraps small external results and preserves the approval policy gate', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 'hello' }))
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 7000 }
    })

    const settled = await runDefinition(runtime.harness, 'small-output')

    expect(settled.status).toBe('completed')
    expect(proposalPayloadOf(settled)).toEqual({
      tool: 'mcp.figma.export_psd@1',
      trust: 'untrusted-external',
      retrievedAt: expect.any(Number),
      data: [{ type: 'text', text: 'export_psd ok' }]
    })
    expect(source.calls).toHaveLength(1)
    expect(source.calls[0]?.serverId).toBe('figma')
    expect(source.calls[0]?.toolName).toBe('export_psd')
    expect(source.calls[0]?.args).toEqual({ query: 'hello' })
    expect(source.calls[0]?.input.timeoutMs).toBe(MCP_TOOL_CALL_TIMEOUT_MS)
    expect(MCP_TOOL_CALL_TIMEOUT_MS).toBe(29_000)
    expect(runtime.approvals).toEqual([record.modelName])
  })

  it('normalizes undefined content to a null data field', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    source.callImpl = async () => ({ content: undefined, isError: false })
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 'hello' }))
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1000 }
    })

    const settled = await runDefinition(runtime.harness, 'undefined-content')

    expect(settled.status).toBe('completed')
    expect(proposalPayloadOf(settled)).toEqual({
      tool: record.modelName,
      trust: 'untrusted-external',
      retrievedAt: 1000,
      data: null
    })
  })

  it('maps isError results to TOOL_EXECUTION_BLOCKED', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    source.callImpl = async () => ({ content: [{ type: 'text', text: 'boom' }], isError: true })
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 'hello' }))
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1000 }
    })

    const settled = await runDefinition(runtime.harness, 'is-error')

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_EXECUTION_BLOCKED')
  })

  it('preserves AGENT_RUN_CANCELLED when the run is interrupted mid-call', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    source.callImpl = (_toolName, _args, input) =>
      new Promise((_resolve, reject) => {
        markStarted()
        const cancel = (): void => reject(new AppError('AGENT_RUN_CANCELLED', {}))
        if (input.signal.aborted) {
          cancel()
          return
        }
        input.signal.addEventListener('abort', cancel, { once: true })
      })
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 'hello' }))
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1000 }
    })
    const run = await runtime.harness.createRun({
      definitionId: 'test.mcp',
      definitionVersion: '1.0.0',
      scope: { kind: 'test', id: 'scope-1' },
      context: {},
      provider: null,
      idempotencyKey: 'cancelled'
    })
    await started
    await runtime.harness.interrupt(run.id)

    const settled = await runtime.harness.awaitTerminal(run.id)

    expect(settled.errorCode).toBe('AGENT_RUN_CANCELLED')
  })

  it('stores oversized output as a staging artifact and returns a fixed reference', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    const bigText = 'x'.repeat(MCP_TOOL_MAX_OUTPUT_BYTES * 2)
    source.callImpl = async () => ({
      content: [{ type: 'text', text: bigText }],
      isError: false
    })
    const stored: Array<Parameters<ArtifactStore['put']>[0]> = []
    const artifacts: ArtifactStore = {
      async put(input) {
        stored.push(input)
        return { artifactId: 'a'.repeat(64), hash: 'a'.repeat(64) }
      },
      async get() {
        return null
      }
    }
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 'hello' }), artifacts)
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 9000 },
      artifacts
    })

    const settled = await runDefinition(runtime.harness, 'large-output')

    expect(settled.status).toBe('completed')
    const payload = proposalPayloadOf(settled) as Record<string, unknown>
    expect(Object.keys(payload)).toEqual([
      'tool',
      'trust',
      'retrievedAt',
      'truncated',
      'artifactId',
      'summary'
    ])
    expect(payload).toMatchObject({
      tool: record.modelName,
      trust: 'untrusted-external',
      retrievedAt: 9000,
      truncated: true,
      artifactId: 'a'.repeat(64),
      summary: { bytes: expect.any(Number), contentCount: 1 }
    })
    expect(payload['data']).toBeUndefined()
    expect(stored).toHaveLength(1)
    const artifact = stored[0]!
    expect(artifact.kind).toBe('staging')
    expect(artifact.mediaType).toBe('application/json')
    const serialized = Buffer.from(artifact.bytes).toString('utf8')
    expect(JSON.parse(serialized)).toEqual({
      tool: record.modelName,
      trust: 'untrusted-external',
      retrievedAt: 9000,
      data: [{ type: 'text', text: bigText }]
    })
    expect(payload['summary']).toEqual({
      bytes: Buffer.byteLength(serialized, 'utf8'),
      contentCount: 1
    })
  })

  it('fails oversized output with non-retryable TOOL_EXECUTION_BLOCKED when no artifact store is available', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    source.callImpl = async () => ({
      content: [{ type: 'text', text: 'x'.repeat(MCP_TOOL_MAX_OUTPUT_BYTES * 2) }],
      isError: false
    })
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 'hello' }))
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1000 }
    })

    const settled = await runDefinition(runtime.harness, 'large-output-no-store')

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_EXECUTION_BLOCKED')
  })

  it('maps artifact staging failures to non-retryable TOOL_EXECUTION_BLOCKED', async () => {
    const source = new FakeToolSource()
    const record = prepareApproved(source)
    source.callImpl = async () => ({
      content: [{ type: 'text', text: 'x'.repeat(MCP_TOOL_MAX_OUTPUT_BYTES * 2) }],
      isError: false
    })
    const artifacts: ArtifactStore = {
      async put() {
        throw new Error('disk full')
      },
      async get() {
        return null
      }
    }
    const runtime = executionRuntime(mcpDefinition(record.modelName, { query: 'hello' }), artifacts)
    await registerApprovedMcpTools({
      toolSource: source,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1000 },
      artifacts
    })

    const settled = await runDefinition(runtime.harness, 'artifact-put-failed')

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_EXECUTION_BLOCKED')
  })

  it('executes an approved tool through the real tool source service', async () => {
    const clients = new FakeMcpClientFactory()
    clients.behaviours.set('figma', { tools: [descriptorOf('export_psd')] })
    const toolSource = realToolSource(clients)
    const synced = await toolSource.sync({
      id: 'figma',
      transport: 'stdio',
      command: 'fake-mcp',
      args: [],
      env: {}
    })
    expect(synced.status).toBe('healthy')
    const definition = toolSource.listDefinitions()[0]!
    toolSource.approve('figma', 'export_psd', definition.schemaHash)
    const runtime = executionRuntime(mcpDefinition(definition.modelName, { query: 'hello' }))

    const registered = await registerApprovedMcpTools({
      toolSource,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1234 }
    })
    expect(registered.registered).toEqual([definition.modelName])
    const settled = await runDefinition(runtime.harness, 'real-tool-source')

    expect(settled.status).toBe('completed')
    expect(proposalPayloadOf(settled)).toMatchObject({
      tool: definition.modelName,
      trust: 'untrusted-external',
      retrievedAt: 1234,
      data: [{ type: 'text', text: 'ok' }]
    })
    // 同步、注册前复核、正式调用分别建立连接，都复用来源服务的连接池与批准校验。
    expect(clients.connects).toBeGreaterThanOrEqual(3)
  })

  it('returns TOOL_DISABLED when a registered tool is revoked by a later sync', async () => {
    const clients = new FakeMcpClientFactory()
    clients.behaviours.set('figma', { tools: [descriptorOf('export_psd')] })
    const toolSource = realToolSource(clients)
    await toolSource.sync({ id: 'figma', transport: 'stdio', command: 'fake-mcp', args: [], env: {} })
    const definition = toolSource.listDefinitions()[0]!
    toolSource.approve('figma', 'export_psd', definition.schemaHash)
    const runtime = executionRuntime(mcpDefinition(definition.modelName, { query: 'hello' }))
    await registerApprovedMcpTools({
      toolSource,
      registry: { register: (handle) => runtime.handles.push(handle) },
      clock: { now: () => 1000 }
    })

    // 远端 schema 变化会在下一次同步时撤销批准；已注册句柄仍在，但调用必须被来源服务拒绝。
    clients.behaviours.set('figma', {
      tools: [
        descriptorOf('export_psd', {
          type: 'object',
          properties: { query: { type: 'string' }, extra: { type: 'string' } },
          required: ['query']
        })
      ]
    })
    await toolSource.sync({ id: 'figma', transport: 'stdio', command: 'fake-mcp', args: [], env: {} })
    expect(toolSource.listApproved()).toEqual([])

    const settled = await runDefinition(runtime.harness, 'revoked')

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_DISABLED')
  })
})

it('expands a service grant at execution time and preserves the native schema and run context', async () => {
  const source = Object.assign(new FakeToolSource(), { isBuiltin: (id: string) => id === 'figma' })
  const schema = {
    type: 'object',
    properties: { count: { type: 'integer', minimum: 1 } },
    required: ['count']
  }
  const record = prepareApproved(source, schema)
  const definition = mcpDefinition(record.modelName, { count: 2 }, [])
  if (definition.kind !== 'workflow') throw new Error('expected workflow')
  const runtime = executionRuntime({ ...definition, mcpServers: [record.serverId] })
  const result = await registerApprovedMcpTools({
    toolSource: source,
    registry: { register: (h) => runtime.handles.push(h) },
    clock: systemClock
  })
  expect(result.skipped).toEqual([])
  expect(toolSpecOfHandle(runtime.handles[0]!)?.parametersJson).toEqual(schema)
  const run = await runDefinition(runtime.harness, 'by-server')
  expect(run.status).toBe('completed')
  expect(source.calls[0]).toMatchObject({ args: { count: 2 }, input: { runId: run.id } })
  expect(runtime.approvals).toEqual([])
})
