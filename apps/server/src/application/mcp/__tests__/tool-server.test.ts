import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError
} from '@modelcontextprotocol/sdk/types.js'
import { openDatabase } from '../../../platform/db/client'
import { migrate } from '../../../platform/db/migrate'
import { AppError } from '../../../platform/errors'
import { FakeClock } from '../../../platform/services/clock'
import type { SecretResolver } from '../../../platform/services/secret-resolver'
import {
  createStdioMcpClientFactory,
  MAX_DISCOVERY_BYTES,
  MAX_TOOLS_PER_SOURCE,
  type McpCallOptions,
  type McpClient,
  type McpClientFactory,
  type McpServerConfig,
  type StdioMcpServerConfig,
  type McpToolCallResult,
  type McpToolDescriptor
} from '../client'
import {
  createToolSourceService,
  isSecretEnvRef,
  mcpContractHash,
  mcpModelName,
  type BuiltinMcpSource,
  type ToolSourceIds,
  type ToolSourceLogger,
  type ToolSourceService
} from '../tool-server'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface SourceBehaviour {
  tools?: McpToolDescriptor[]
  connectError?: Error
  listError?: Error
  callTool?: (
    name: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ) => Promise<McpToolCallResult>
}

interface RecordedCall {
  serverId: string
  name: string
  args: Record<string, unknown>
  input: McpCallOptions
}

class FakeMcpClient implements McpClient {
  closeCount = 0

  constructor(
    private readonly serverId: string,
    private readonly behaviour: SourceBehaviour,
    private readonly calls: RecordedCall[]
  ) {}

  async listTools(): Promise<McpToolDescriptor[]> {
    if (this.behaviour.listError) throw this.behaviour.listError
    return this.behaviour.tools ?? []
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ): Promise<McpToolCallResult> {
    this.calls.push({ serverId: this.serverId, name, args, input })
    if (this.behaviour.callTool) return this.behaviour.callTool(name, args, input)
    return { content: [{ type: 'text', text: name }], isError: false }
  }

  async close(): Promise<void> {
    this.closeCount += 1
  }
}

class FakeMcpClientFactory implements McpClientFactory {
  readonly behaviours = new Map<string, SourceBehaviour>()
  readonly connections: McpServerConfig[] = []
  readonly calls: RecordedCall[] = []
  readonly clients: FakeMcpClient[] = []

  behaviour(serverId: string): SourceBehaviour {
    const existing = this.behaviours.get(serverId)
    if (existing) return existing
    const created: SourceBehaviour = {}
    this.behaviours.set(serverId, created)
    return created
  }

  async connect(source: McpServerConfig): Promise<McpClient> {
    this.connections.push(source)
    const behaviour = this.behaviour(source.id)
    if (behaviour.connectError) throw behaviour.connectError
    const client = new FakeMcpClient(source.id, behaviour, this.calls)
    this.clients.push(client)
    return client
  }
}

class FakeSecretResolver implements SecretResolver {
  readonly resolved: string[] = []

  constructor(private readonly values: Map<string, string>) {}

  async resolve(secretRef: string): Promise<string> {
    this.resolved.push(secretRef)
    const value = this.values.get(secretRef)
    if (value === undefined) throw new AppError('PROVIDER_NOT_CONFIGURED', {})
    return value
  }

  redact(value: string): string {
    let out = value
    for (const secret of this.values.values()) {
      out = out.split(secret).join('[REDACTED]')
    }
    return out
  }
}

interface SetupOptions {
  builtins?: BuiltinMcpSource[]
  secrets?: SecretResolver
  logger?: ToolSourceLogger
}

interface BaseSetup {
  db: Database.Database
  clock: FakeClock
  service: ToolSourceService
  logger?: ToolSourceLogger
}

interface Setup extends BaseSetup {
  clients: FakeMcpClientFactory
}

function baseSetup(clients: McpClientFactory, options: SetupOptions = {}): BaseSetup {
  const dir = mkdtempSync(join(tmpdir(), 'tool-source-'))
  const db = openDatabase(join(dir, 'app.sqlite'))
  migrate(db, migrations)
  const clock = new FakeClock(1000)
  let sequence = 0
  const ids: ToolSourceIds = { next: (kind) => `${kind}_${++sequence}` }
  const service = createToolSourceService({
    db,
    clock,
    ids,
    clients,
    builtins: options.builtins ?? [],
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    ...(options.logger === undefined ? {} : { logger: options.logger })
  })
  cleanups.push(async () => {
    await service.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    db,
    clock,
    service,
    ...(options.logger === undefined ? {} : { logger: options.logger })
  }
}

function setup(options: SetupOptions = {}): Setup {
  const clients = new FakeMcpClientFactory()
  return { ...baseSetup(clients, options), clients }
}

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/**
 * 每个 connect 拉起一对新的内存传输与真实 SDK Server。同步阶段只列工具，
 * 调用阶段的工具处理函数会一直挂起，直到调用方 abort。
 */
function inMemoryMcpFactory(): {
  factory: McpClientFactory
  callStarted: Promise<void>
  closeAll: () => Promise<void>
} {
  const servers: Server[] = []
  const started = deferred()
  return {
    factory: {
      async connect(source) {
        const server = new Server({ name: 'fake-mcp', version: '1.0.0' }, { capabilities: { tools: {} } })
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            {
              name: 'export_psd',
              description: 'export tool',
              inputSchema: { type: 'object' as const, properties: {} }
            }
          ]
        }))
        server.setRequestHandler(CallToolRequestSchema, async () => {
          started.resolve()
          await new Promise<void>(() => undefined)
          return { content: [] }
        })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await server.connect(serverTransport)
        servers.push(server)
        return createStdioMcpClientFactory({ transportFactory: () => clientTransport }).connect(source)
      }
    },
    callStarted: started.promise,
    async closeAll() {
      await Promise.all(servers.map(async (server) => server.close().catch(() => undefined)))
    }
  }
}

function sourceOf(id = 'figma'): StdioMcpServerConfig {
  return { id, transport: 'stdio', command: 'fake-mcp', args: ['--stdio'], env: {} }
}

function toolOf(
  name: string,
  inputSchema: Record<string, unknown> = {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query']
  }
): McpToolDescriptor {
  return { name, description: `${name} tool`, inputSchema }
}

function schemaOf(name: string): Record<string, unknown> {
  return {
    type: 'object',
    properties: { [name]: { type: 'string' } },
    required: [name]
  }
}

function expectAppError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected AppError')
}

interface AuditRow {
  action: string
  actor_json: string
  target_id: string
  outcome: string
  metadata_json: string
}

function auditRows(db: Database.Database, action: string): AuditRow[] {
  return db
    .prepare(
      'select action, actor_json, target_id, outcome, metadata_json from audit_events where action = ? order by seq'
    )
    .all(action) as AuditRow[]
}

describe('tool source discovery', () => {
  it('records new tools as pending with a stable model name and network risk', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd'), toolOf('send_message')]

    const result = await service.sync(sourceOf())

    expect(result).toEqual({
      serverId: 'figma',
      status: 'healthy',
      discovered: 2,
      created: 2,
      changed: 0,
      unchanged: 0,
      disabled: 0,
      rejected: []
    })
    const definitions = service.listDefinitions()
    expect(definitions.map((definition) => definition.modelName)).toEqual([
      'mcp.figma.export_psd@1',
      'mcp.figma.send_message@1'
    ])
    for (const definition of definitions) {
      expect(definition.status).toBe('pending_reapproval')
      expect(definition.approvedSchemaHash).toBeNull()
      expect(definition.risk).toBe('network')
      expect(definition.createdAt).toBe(1000)
    }
    expect(definitions[0]!.schemaHash).toBe(
      mcpContractHash({
        name: 'export_psd',
        description: 'export_psd tool',
        inputSchema: schemaOf('query')
      })
    )
    expect(mcpModelName('figma', 'export_psd')).toBe('mcp.figma.export_psd@1')

    expect(service.listSources()).toEqual([
      {
        id: 'figma',
        kind: 'mcp-stdio',
        status: 'healthy',
        toolCount: 2,
        createdAt: 1000
      }
    ])
  })

  it('keeps the current status when the schema hash is unchanged and tracks key order stability', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd', schemaOf('one'))]
    await service.sync(sourceOf())
    const definition = service.listDefinitions()[0]!
    service.approve('figma', 'export_psd', definition.schemaHash)

    const original = schemaOf('one')
    clients.behaviour('figma').tools = [
      toolOf('export_psd', {
        required: original['required'],
        properties: original['properties'],
        type: original['type']
      })
    ]
    const result = await service.sync(sourceOf())

    expect(result).toMatchObject({ status: 'healthy', created: 0, changed: 0, unchanged: 1 })
    const after = service.listDefinitions()[0]!
    expect(after.status).toBe('approved')
    expect(after.approvedSchemaHash).toBe(definition.schemaHash)
    expect(service.listApproved().map((item) => item.toolName)).toEqual(['export_psd'])
  })

  it('requires reapproval when only the tool description changes', async () => {
    const { service, clients } = setup()
    const schema = schemaOf('one')
    clients.behaviour('figma').tools = [
      { name: 'export_psd', description: 'original description', inputSchema: schema }
    ]
    await service.sync(sourceOf())
    const before = service.listDefinitions()[0]!
    service.approve('figma', 'export_psd', before.schemaHash)

    clients.behaviour('figma').tools = [
      { name: 'export_psd', description: 'changed description', inputSchema: schema }
    ]
    const result = await service.sync(sourceOf())

    expect(result).toMatchObject({ status: 'healthy', created: 0, changed: 1, unchanged: 0 })
    const after = service.listDefinitions()[0]!
    expect(after.status).toBe('pending_reapproval')
    expect(after.approvedSchemaHash).toBeNull()
    expect(after.schemaHash).not.toBe(before.schemaHash)
  })

  it('requires reapproval and writes an audit row when the schema hash changes', async () => {
    const { service, clients, db, clock } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd', schemaOf('one'))]
    await service.sync(sourceOf())
    const before = service.listDefinitions()[0]!
    service.approve('figma', 'export_psd', before.schemaHash)

    clock.advance(500)
    const nextSchema = { ...schemaOf('one'), required: [] }
    clients.behaviour('figma').tools = [toolOf('export_psd', nextSchema)]
    const result = await service.sync(sourceOf())

    expect(result).toMatchObject({ status: 'healthy', created: 0, changed: 1, unchanged: 0 })
    const after = service.listDefinitions()[0]!
    expect(after.status).toBe('pending_reapproval')
    expect(after.approvedSchemaHash).toBeNull()
    expect(after.schemaHash).toBe(
      mcpContractHash({
        name: 'export_psd',
        description: 'export_psd tool',
        inputSchema: nextSchema
      })
    )
    expect(after.schemaHash).not.toBe(before.schemaHash)
    expect(after.updatedAt).toBe(1500)
    expect(service.listApproved()).toEqual([])

    const audits = db
      .prepare(
        "select action, target_id, before_hash, after_hash from audit_events where action = 'tool.schema_changed'"
      )
      .all()
    expect(audits).toEqual([
      {
        action: 'tool.schema_changed',
        target_id: before.id,
        before_hash: before.schemaHash,
        after_hash: after.schemaHash
      }
    ])
  })

  it('rejects invalid names, duplicates and non-object schemas without failing the source', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [
      toolOf('good_tool'),
      toolOf('bad.tool'),
      toolOf('1bad'),
      toolOf('x'.repeat(65)),
      toolOf('good_tool'),
      {
        name: 'array_schema',
        description: '',
        inputSchema: [] as unknown as Record<string, unknown>
      }
    ]

    const result = await service.sync(sourceOf())

    expect(result.status).toBe('healthy')
    expect(result.created).toBe(1)
    expect(result.rejected).toEqual(['bad.tool', '1bad', 'x'.repeat(64), 'good_tool', 'array_schema'])
    expect(service.listDefinitions().map((definition) => definition.toolName)).toEqual(['good_tool'])
  })

  it('marks a source unavailable when discovery exceeds the tool count limit', async () => {
    const { service, clients, db } = setup()
    clients.behaviour('figma').tools = Array.from({ length: MAX_TOOLS_PER_SOURCE + 1 }, (_, index) =>
      toolOf(`tool_${index}`)
    )

    const result = await service.sync(sourceOf())

    expect(result).toMatchObject({
      serverId: 'figma',
      status: 'unavailable',
      errorCode: 'TOOL_SOURCE_UNAVAILABLE'
    })
    expect(service.listSources()[0]!.status).toBe('unavailable')
    expect(service.listDefinitions()).toEqual([])
    const unavailable = auditRows(db, 'mcp_server.unavailable')
    expect(unavailable).toHaveLength(1)
    expect(JSON.parse(unavailable[0]!.metadata_json)).toMatchObject({
      stage: 'discovery',
      code: 'TOOL_SOURCE_UNAVAILABLE',
      reason: 'MCP_TOOL_COUNT_LIMIT',
      discovered: MAX_TOOLS_PER_SOURCE + 1
    })
  })

  it('marks a source unavailable when the discovered descriptors exceed the total byte limit', async () => {
    const { service, clients, db } = setup()
    clients.behaviour('figma').tools = [
      toolOf('huge_tool', {
        type: 'object',
        properties: { query: { type: 'string', description: 'x'.repeat(MAX_DISCOVERY_BYTES) } }
      })
    ]

    const result = await service.sync(sourceOf())

    expect(result).toMatchObject({ status: 'unavailable', errorCode: 'TOOL_SOURCE_UNAVAILABLE' })
    expect(service.listDefinitions()).toEqual([])
    const unavailable = auditRows(db, 'mcp_server.unavailable')
    expect(JSON.parse(unavailable[0]!.metadata_json)).toMatchObject({
      stage: 'discovery',
      reason: 'MCP_DISCOVERY_BYTES_LIMIT'
    })
  })

  it('rejects a source id that violates the contract', async () => {
    const { service } = setup()
    await expect(service.sync(sourceOf('Bad'))).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: 'invalid_source_id' }
    })
  })

  it('rejects raw environment values instead of persisting them', async () => {
    const { service, clients, db } = setup()
    await expect(
      service.sync({ ...sourceOf(), env: { API_TOKEN: 'raw-secret-value' } })
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: 'env_not_secret_ref' }
    })
    expect(clients.connections).toEqual([])
    expect(db.prepare('select count(*) as n from mcp_servers').get()).toEqual({ n: 0 })
  })

  it('marks only the failed source unavailable and keeps other sources healthy', async () => {
    const { service, clients } = setup()
    clients.behaviour('broken').connectError = new Error('spawn failed')
    clients.behaviour('figma').tools = [toolOf('export_psd')]

    const results = await service.syncAll([sourceOf('broken'), sourceOf('figma')])

    expect(results.map((result) => result.status)).toEqual(['unavailable', 'healthy'])
    expect(results[0]).toMatchObject({ serverId: 'broken', errorCode: 'TOOL_SOURCE_UNAVAILABLE' })
    expect(results[1]).toMatchObject({ serverId: 'figma', created: 1 })
    const sources = service.listSources()
    expect(sources.map((source) => [source.id, source.status])).toEqual([
      ['broken', 'unavailable'],
      ['figma', 'healthy']
    ])
    expect(service.listDefinitions().map((definition) => definition.serverId)).toEqual(['figma'])
  })

  it('marks a source unavailable when listing tools fails and preserves existing definitions', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd')]
    await service.sync(sourceOf())
    const definition = service.listDefinitions()[0]!
    service.approve('figma', 'export_psd', definition.schemaHash)

    clients.behaviour('figma').listError = new Error('protocol broken')
    const result = await service.sync(sourceOf())

    expect(result).toMatchObject({
      serverId: 'figma',
      status: 'unavailable',
      errorCode: 'TOOL_SOURCE_UNAVAILABLE'
    })
    expect(service.listSources()[0]!.status).toBe('unavailable')
    expect(service.listApproved().map((item) => item.toolName)).toEqual(['export_psd'])
  })

  it('disables tools the server no longer returns and keeps them disabled when rediscovered', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('tool_a'), toolOf('tool_b')]
    await service.sync(sourceOf())
    for (const definition of service.listDefinitions()) {
      service.approve('figma', definition.toolName, definition.schemaHash)
    }

    clients.behaviour('figma').tools = [toolOf('tool_a')]
    const removed = await service.sync(sourceOf())
    expect(removed).toMatchObject({ status: 'healthy', unchanged: 1, disabled: 1 })
    const toolB = service.listDefinitions().find((definition) => definition.toolName === 'tool_b')!
    expect(toolB.status).toBe('disabled')
    expect(service.listApproved().map((item) => item.toolName)).toEqual(['tool_a'])

    clients.behaviour('figma').tools = [toolOf('tool_a'), toolOf('tool_b')]
    const rediscovered = await service.sync(sourceOf())
    expect(rediscovered).toMatchObject({ status: 'healthy', disabled: 0 })
    expect(service.listDefinitions().find((definition) => definition.toolName === 'tool_b')!.status).toBe(
      'disabled'
    )
  })

  it('keeps a disabled tool disabled when its schema changes on rediscovery', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('tool_a', schemaOf('one')), toolOf('tool_b')]
    await service.sync(sourceOf())
    for (const definition of service.listDefinitions()) {
      service.approve('figma', definition.toolName, definition.schemaHash)
    }

    clients.behaviour('figma').tools = [toolOf('tool_b')]
    await service.sync(sourceOf())
    expect(service.listDefinitions().find((definition) => definition.toolName === 'tool_a')!.status).toBe(
      'disabled'
    )

    clients.behaviour('figma').tools = [toolOf('tool_a', schemaOf('two')), toolOf('tool_b')]
    const rediscovered = await service.sync(sourceOf())

    expect(rediscovered).toMatchObject({ status: 'healthy', changed: 1, disabled: 0 })
    const toolA = service.listDefinitions().find((definition) => definition.toolName === 'tool_a')!
    expect(toolA.status).toBe('disabled')
    expect(toolA.approvedSchemaHash).toBeNull()
    expect(toolA.schemaHash).toBe(
      mcpContractHash({
        name: 'tool_a',
        description: 'tool_a tool',
        inputSchema: schemaOf('two')
      })
    )
  })

  it('serializes concurrent syncs for the same source', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd')]

    const [first, second] = await Promise.all([service.sync(sourceOf()), service.sync(sourceOf())])

    expect(first).toEqual(second)
    expect(clients.connections.filter((source) => source.id === 'figma')).toHaveLength(1)
    expect(service.listDefinitions()).toHaveLength(1)
  })

  it('does not coalesce concurrent syncs with different source configs', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd')]

    await Promise.all([
      service.sync({ ...sourceOf(), command: 'fake-mcp-a' }),
      service.sync({ ...sourceOf(), command: 'fake-mcp-b' })
    ])

    expect(
      clients.connections.map((source) => (source.transport === 'stdio' ? source.command : null)).sort()
    ).toEqual(['fake-mcp-a', 'fake-mcp-b'])
    expect(service.listDefinitions()).toHaveLength(1)
  })

  it('writes success and failure discovery audits and logs a redacted cause', async () => {
    const logger = { warn: vi.fn() }
    const secrets = new FakeSecretResolver(new Map([['sec_env_1', 's3cr3t-value']]))
    const { service, clients, db } = setup({ secrets, logger })
    clients.behaviour('figma').tools = [toolOf('export_psd')]

    await service.sync(sourceOf())
    const synced = auditRows(db, 'mcp_server.synced')
    expect(synced).toHaveLength(1)
    expect(synced[0]!.outcome).toBe('success')
    expect(synced[0]!.target_id).toBe('figma')
    expect(JSON.parse(synced[0]!.metadata_json)).toMatchObject({
      status: 'healthy',
      discovered: 1,
      created: 1,
      rejected: 0
    })

    clients.behaviour('figma').connectError = new Error('spawn failed with s3cr3t-value')
    const failed = await service.sync({ ...sourceOf(), env: { API_TOKEN: 'secret:sec_env_1' } })

    expect(failed.status).toBe('unavailable')
    const unavailable = auditRows(db, 'mcp_server.unavailable')
    expect(unavailable).toHaveLength(1)
    expect(unavailable[0]!.outcome).toBe('failed')
    expect(JSON.parse(unavailable[0]!.metadata_json)).toEqual({
      stage: 'connect',
      code: 'TOOL_SOURCE_UNAVAILABLE',
      discovered: 0
    })
    expect(logger.warn).toHaveBeenCalledWith(
      'mcp_server.unavailable',
      expect.objectContaining({
        serverId: 'figma',
        stage: 'connect',
        code: 'TOOL_SOURCE_UNAVAILABLE',
        cause: 'spawn failed with [REDACTED]'
      })
    )
  })
})

describe('tool source secrets', () => {
  it('persists only secret references, resolves them for connect and keeps them out of listSources', async () => {
    const secrets = new FakeSecretResolver(new Map([['sec_env_1', 's3cr3t-value']]))
    const { service, clients, db } = setup({ secrets })
    clients.behaviour('figma').tools = [toolOf('export_psd')]
    const source = { ...sourceOf(), env: { API_TOKEN: 'secret:sec_env_1' } }

    await service.sync(source)
    const row = db.prepare('select config_json from mcp_servers where id = ?').get('figma') as {
      config_json: string
    }
    expect(row.config_json).toContain('secret:sec_env_1')
    expect(row.config_json).not.toContain('s3cr3t-value')
    const firstConnection = clients.connections[0]!
    expect(firstConnection.transport).toBe('stdio')
    if (firstConnection.transport !== 'stdio') throw new Error('expected stdio')
    expect(firstConnection.env).toEqual({ API_TOKEN: 's3cr3t-value' })
    expect(JSON.stringify(service.listSources())).not.toContain('s3cr3t-value')
    expect(JSON.stringify(service.listSources())).not.toContain('secret:sec_env_1')
    expect(secrets.resolved).toEqual(['sec_env_1'])

    const definition = service.listDefinitions()[0]!
    service.approve('figma', 'export_psd', definition.schemaHash)
    await service.call('figma', 'export_psd', {}, { signal: new AbortController().signal, timeoutMs: 1000 })
    const lastConnection = clients.connections.at(-1)!
    expect(lastConnection.transport).toBe('stdio')
    if (lastConnection.transport !== 'stdio') throw new Error('expected stdio')
    expect(lastConnection.env).toEqual({ API_TOKEN: 's3cr3t-value' })
    expect(secrets.resolved).toEqual(['sec_env_1', 'sec_env_1'])
    expect(isSecretEnvRef('secret:sec_env_1')).toBe(true)
    expect(isSecretEnvRef('plain')).toBe(false)
  })

  it('marks a source unavailable when secret references cannot be resolved', async () => {
    const secrets = new FakeSecretResolver(new Map())
    const { service } = setup({ secrets })
    const result = await service.sync({ ...sourceOf(), env: { API_TOKEN: 'secret:missing' } })
    expect(result).toMatchObject({ status: 'unavailable', errorCode: 'TOOL_SOURCE_UNAVAILABLE' })
  })

  it('treats missing resolver wiring as an unavailable source rather than a config error', async () => {
    const { service } = setup()
    const result = await service.sync({ ...sourceOf(), env: { API_TOKEN: 'secret:sec_env_1' } })
    expect(result).toMatchObject({ status: 'unavailable', errorCode: 'TOOL_SOURCE_UNAVAILABLE' })
  })

  it('re-syncs persisted sources through syncStored', async () => {
    const secrets = new FakeSecretResolver(new Map([['sec_env_1', 's3cr3t-value']]))
    const { service, clients } = setup({ secrets })
    clients.behaviour('figma').tools = [toolOf('export_psd')]
    await service.sync({ ...sourceOf(), env: { API_TOKEN: 'secret:sec_env_1' } })

    clients.behaviour('figma').tools = [toolOf('export_psd'), toolOf('refresh')]
    const results = await service.syncStored()

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ serverId: 'figma', status: 'healthy', created: 1 })
    expect(service.listDefinitions().map((definition) => definition.toolName)).toEqual([
      'export_psd',
      'refresh'
    ])
  })

  it('surfaces invalid stored configs during startup sync', async () => {
    const { service, clients, db } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd')]
    await service.sync(sourceOf())
    db.prepare("update mcp_servers set config_json = ? where id = 'figma'").run(
      JSON.stringify({ command: 'fake-mcp', args: [], env: { API_TOKEN: 'raw-secret' } })
    )

    const results = await service.syncStored()

    expect(results).toEqual([
      expect.objectContaining({
        serverId: 'figma',
        status: 'unavailable',
        errorCode: 'TOOL_SOURCE_CONFIG_INVALID'
      })
    ])
    const unavailable = auditRows(db, 'mcp_server.unavailable')
    expect(
      unavailable.some((row) => (JSON.parse(row.metadata_json) as { stage?: string }).stage === 'config')
    ).toBe(true)
  })
})

describe('tool approval', () => {
  it('approves only when the expected schema hash matches the current hash', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd')]
    await service.sync(sourceOf())
    const definition = service.listDefinitions()[0]!

    const approved = service.approve('figma', 'export_psd', definition.schemaHash)
    expect(approved.status).toBe('approved')
    expect(approved.approvedSchemaHash).toBe(definition.schemaHash)

    const mismatch = expectAppError(() => service.approve('figma', 'export_psd', 'f'.repeat(64)))
    expect(mismatch.code).toBe('TOOL_SCHEMA_CHANGED')
    expect(mismatch.details).toEqual({
      serverId: 'figma',
      toolName: 'export_psd',
      expectedSchemaHash: 'f'.repeat(64),
      actualSchemaHash: definition.schemaHash
    })

    const missing = expectAppError(() => service.approve('figma', 'missing_tool', definition.schemaHash))
    expect(missing.code).toBe('TOOL_NOT_FOUND')

    const invalidHash = expectAppError(() => service.approve('figma', 'export_psd', 'not-a-hash'))
    expect(invalidHash.code).toBe('REQUEST_INVALID')

    expect(service.approve('figma', 'export_psd', definition.schemaHash).status).toBe('approved')
  })

  it('does not re-enable a disabled tool unless explicitly allowed', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('tool_a'), toolOf('tool_b')]
    await service.sync(sourceOf())
    const toolB = service.listDefinitions().find((definition) => definition.toolName === 'tool_b')!
    service.approve('figma', 'tool_b', toolB.schemaHash)

    clients.behaviour('figma').tools = [toolOf('tool_a')]
    await service.sync(sourceOf())

    const refused = expectAppError(() => service.approve('figma', 'tool_b', toolB.schemaHash))
    expect(refused.code).toBe('TOOL_DISABLED')
    const allowed = service.approve('figma', 'tool_b', toolB.schemaHash, { allowDisabled: true })
    expect(allowed.status).toBe('approved')
    expect(allowed.approvedSchemaHash).toBe(toolB.schemaHash)
  })

  it('returns only approved definitions whose hash still equals the approved hash', async () => {
    const { service, clients, db } = setup()
    clients.behaviour('figma').tools = [
      toolOf('tool_a'),
      toolOf('tool_b'),
      toolOf('tool_c'),
      toolOf('tool_d')
    ]
    await service.sync(sourceOf())
    for (const definition of service.listDefinitions()) {
      service.approve('figma', definition.toolName, definition.schemaHash)
    }
    db.prepare("update mcp_tools set status = 'pending_reapproval' where name = 'tool_b'").run()
    db.prepare("update mcp_tools set status = 'disabled' where name = 'tool_c'").run()
    db.prepare("update mcp_tools set approved_schema_hash = ? where name = 'tool_d'").run('e'.repeat(64))

    expect(service.listApproved().map((item) => item.toolName)).toEqual(['tool_a'])
  })

  it('audits approvals as the local user', async () => {
    const { service, clients, db } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd')]
    await service.sync(sourceOf())
    const definition = service.listDefinitions()[0]!

    service.approve('figma', 'export_psd', definition.schemaHash)

    const approved = auditRows(db, 'tool.approved')
    expect(approved).toHaveLength(1)
    expect(JSON.parse(approved[0]!.actor_json)).toEqual({ kind: 'local-user' })
    expect(approved[0]!.outcome).toBe('success')
  })
})

describe('tool invocation', () => {
  async function approvedSource(): Promise<{
    setup: Setup
    definition: ReturnType<ToolSourceService['listDefinitions']>[number]
  }> {
    const value = setup()
    value.clients.behaviour('figma').tools = [toolOf('export_psd')]
    await value.service.sync(sourceOf())
    const definition = value.service.listDefinitions()[0]!
    value.service.approve('figma', 'export_psd', definition.schemaHash)
    return { setup: value, definition }
  }

  it('proxies approved calls with the caller arguments, reuses the connection and audits without payloads', async () => {
    const { setup: value } = await approvedSource()

    const first = await value.service.call(
      'figma',
      'export_psd',
      { query: 'top-secret-arg' },
      { signal: new AbortController().signal, timeoutMs: 1000 }
    )
    expect(first).toEqual({ content: [{ type: 'text', text: 'export_psd' }], isError: false })
    await value.service.call(
      'figma',
      'export_psd',
      { query: 'again' },
      { signal: new AbortController().signal, timeoutMs: 1000 }
    )

    expect(value.clients.calls).toHaveLength(2)
    expect(value.clients.calls[0]).toMatchObject({
      serverId: 'figma',
      name: 'export_psd',
      args: { query: 'top-secret-arg' }
    })
    expect(value.clients.calls[0]!.input.timeoutMs).toBe(1000)
    expect(value.clients.connections.filter((source) => source.id === 'figma')).toHaveLength(2)

    const calls = auditRows(value.db, 'tool.call')
    expect(calls).toHaveLength(2)
    const metadata = JSON.parse(calls[0]!.metadata_json) as Record<string, unknown>
    expect(metadata).toMatchObject({
      serverId: 'figma',
      toolName: 'export_psd',
      modelName: 'mcp.figma.export_psd@1',
      outcome: 'completed'
    })
    expect(metadata['durationMs']).toBeGreaterThanOrEqual(0)
    expect(metadata).not.toHaveProperty('args')
    expect(JSON.stringify(metadata)).not.toContain('top-secret-arg')
    expect(calls[0]!.outcome).toBe('success')
  })

  it('re-checks approval, source and schema hash after connecting the client', async () => {
    const scenarios: Array<{
      label: string
      mutate: (db: Database.Database, definitionId: string) => void
      code: string
      outcome: string
    }> = [
      {
        label: 'disabled',
        mutate: (db, definitionId) =>
          db.prepare("update mcp_tools set status = 'disabled' where id = ?").run(definitionId),
        code: 'TOOL_DISABLED',
        outcome: 'disabled'
      },
      {
        label: 'schema changed',
        mutate: (db, definitionId) =>
          db.prepare('update mcp_tools set schema_hash = ? where id = ?').run('f'.repeat(64), definitionId),
        code: 'TOOL_SCHEMA_CHANGED',
        outcome: 'schema_changed'
      },
      {
        label: 'source unavailable',
        mutate: (db) =>
          db.prepare("update mcp_servers set connection_status = 'failed' where id = 'figma'").run(),
        code: 'TOOL_SOURCE_UNAVAILABLE',
        outcome: 'unavailable'
      }
    ]

    for (const scenario of scenarios) {
      const clients = new FakeMcpClientFactory()
      const gate = deferred()
      const started = deferred()
      let gated = false
      const factory: McpClientFactory = {
        async connect(source) {
          if (gated) {
            started.resolve()
            await gate.promise
          }
          return clients.connect(source)
        }
      }
      const { service, db } = baseSetup(factory)
      clients.behaviour('figma').tools = [toolOf('export_psd')]
      await service.sync(sourceOf())
      const definition = service.listDefinitions()[0]!
      service.approve('figma', 'export_psd', definition.schemaHash)
      gated = true

      const pending = service.call(
        'figma',
        'export_psd',
        {},
        {
          signal: new AbortController().signal,
          timeoutMs: 1000
        }
      )
      await started.promise
      scenario.mutate(db, definition.id)
      gate.resolve()

      await expect(pending).rejects.toMatchObject({ code: scenario.code })
      expect(clients.calls).toEqual([])
      const calls = auditRows(db, 'tool.call')
      expect(JSON.parse(calls.at(-1)!.metadata_json)).toMatchObject({ outcome: scenario.outcome })
    }
  })

  it('keeps call audits writable when a tool name contains reserved keywords', async () => {
    const { service, clients, db } = setup()
    clients.behaviour('figma').tools = [toolOf('send_message')]
    await service.sync(sourceOf())
    const definition = service.listDefinitions()[0]!
    service.approve('figma', 'send_message', definition.schemaHash)

    await service.call('figma', 'send_message', {}, { signal: new AbortController().signal, timeoutMs: 1000 })

    const calls = auditRows(db, 'tool.call')
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0]!.metadata_json)).toMatchObject({ outcome: 'completed' })
    expect(JSON.parse(calls[0]!.metadata_json)).toMatchObject({
      toolName: 'send_message',
      modelName: 'mcp.figma.send_message@1'
    })
  })

  it('refuses pending, disabled, stale and unknown tools with stable codes', async () => {
    const { setup: value, definition } = await approvedSource()
    const input = { signal: new AbortController().signal, timeoutMs: 1000 }

    value.db.prepare("update mcp_tools set status = 'pending_reapproval' where id = ?").run(definition.id)
    await expect(value.service.call('figma', 'export_psd', {}, input)).rejects.toMatchObject({
      code: 'TOOL_DISABLED'
    })

    value.db
      .prepare("update mcp_tools set status = 'approved', approved_schema_hash = null where id = ?")
      .run(definition.id)
    await expect(value.service.call('figma', 'export_psd', {}, input)).rejects.toMatchObject({
      code: 'TOOL_DISABLED'
    })

    value.db.prepare("update mcp_tools set status = 'disabled' where id = ?").run(definition.id)
    await expect(value.service.call('figma', 'export_psd', {}, input)).rejects.toMatchObject({
      code: 'TOOL_DISABLED'
    })

    value.db
      .prepare("update mcp_tools set status = 'approved', approved_schema_hash = ? where id = ?")
      .run('e'.repeat(64), definition.id)
    await expect(value.service.call('figma', 'export_psd', {}, input)).rejects.toMatchObject({
      code: 'TOOL_SCHEMA_CHANGED'
    })

    await expect(value.service.call('figma', 'missing_tool', {}, input)).rejects.toMatchObject({
      code: 'TOOL_NOT_FOUND'
    })
    await expect(value.service.call('other', 'export_psd', {}, input)).rejects.toMatchObject({
      code: 'TOOL_SOURCE_UNAVAILABLE'
    })
  })

  it('aborts an invocation that exceeds its timeout', async () => {
    const { setup: value } = await approvedSource()
    const behaviour = value.clients.behaviour('figma')
    let aborted = false
    behaviour.callTool = (_name, _args, input) =>
      new Promise<never>((_resolve, reject) => {
        input.signal.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(new Error('aborted'))
          },
          { once: true }
        )
      })

    await expect(
      value.service.call('figma', 'export_psd', {}, { signal: new AbortController().signal, timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'TOOL_TIMEOUT' })
    expect(aborted).toBe(true)
    const calls = auditRows(value.db, 'tool.call')
    expect(JSON.parse(calls.at(-1)!.metadata_json)).toMatchObject({ outcome: 'timeout' })
  })

  it('maps a client-enforced SDK request timeout to TOOL_TIMEOUT and aborts the service deadline', async () => {
    const { setup: value } = await approvedSource()
    const behaviour = value.clients.behaviour('figma')
    let aborted = false
    behaviour.callTool = (_name, _args, input) =>
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new McpError(ErrorCode.RequestTimeout, 'Request timed out')),
          10
        )
        input.signal.addEventListener(
          'abort',
          () => {
            aborted = true
            clearTimeout(timer)
          },
          { once: true }
        )
      })

    await expect(
      value.service.call('figma', 'export_psd', {}, { signal: new AbortController().signal, timeoutMs: 500 })
    ).rejects.toMatchObject({ code: 'TOOL_TIMEOUT' })
    expect(aborted).toBe(true)
  })

  it('prefers a mid-call caller abort over the SDK RequestTimeout rejection it causes', async () => {
    const { setup: value } = await approvedSource()
    value.clients.behaviour('figma').callTool = (_name, _args, input) =>
      new Promise<never>((_resolve, reject) => {
        input.signal.addEventListener(
          'abort',
          () => reject(new McpError(ErrorCode.RequestTimeout, 'Request timed out')),
          { once: true }
        )
      })
    const controller = new AbortController()

    const pending = expect(
      value.service.call('figma', 'export_psd', {}, { signal: controller.signal, timeoutMs: 5000 })
    ).rejects.toMatchObject({ code: 'AGENT_RUN_CANCELLED' })
    await vi.waitFor(() => expect(value.clients.calls).toHaveLength(1))
    controller.abort()
    await pending
    const calls = auditRows(value.db, 'tool.call')
    expect(JSON.parse(calls.at(-1)!.metadata_json)).toMatchObject({ outcome: 'cancelled' })
    expect(calls.at(-1)!.outcome).toBe('denied')
  })

  it('classifies a real-SDK mid-call abort as cancellation', async () => {
    const harness = inMemoryMcpFactory()
    const { service, db } = baseSetup(harness.factory)
    cleanups.push(harness.closeAll)
    await service.sync(sourceOf())
    const definition = service.listDefinitions()[0]!
    service.approve('figma', 'export_psd', definition.schemaHash)

    const controller = new AbortController()
    const pending = expect(
      service.call('figma', 'export_psd', {}, { signal: controller.signal, timeoutMs: 5000 })
    ).rejects.toMatchObject({ code: 'AGENT_RUN_CANCELLED' })
    await harness.callStarted
    controller.abort()
    await pending

    const calls = auditRows(db, 'tool.call')
    expect(JSON.parse(calls.at(-1)!.metadata_json)).toMatchObject({ outcome: 'cancelled' })
    expect(calls.at(-1)!.outcome).toBe('denied')
  })

  it('keeps timeout classification when the caller aborts after the deadline fires', async () => {
    const { setup: value } = await approvedSource()
    const caller = new AbortController()
    value.clients.behaviour('figma').callTool = (_name, _args, input) =>
      new Promise<never>((_resolve, reject) => {
        input.signal.addEventListener(
          'abort',
          () => {
            caller.abort()
            reject(new Error('aborted'))
          },
          { once: true }
        )
      })

    await expect(
      value.service.call('figma', 'export_psd', {}, { signal: caller.signal, timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'TOOL_TIMEOUT' })
    const calls = auditRows(value.db, 'tool.call')
    expect(JSON.parse(calls.at(-1)!.metadata_json)).toMatchObject({ outcome: 'timeout' })
    expect(calls.at(-1)!.outcome).toBe('failed')
  })

  it('rejects a timeout above the sane maximum before connecting', async () => {
    const { setup: value } = await approvedSource()
    const connections = value.clients.connections.length

    await expect(
      value.service.call(
        'figma',
        'export_psd',
        {},
        { signal: new AbortController().signal, timeoutMs: 600_001 }
      )
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: 'timeout_too_large' }
    })
    expect(value.clients.connections).toHaveLength(connections)
  })

  it('closes pooled clients and reconnects after close or failure', async () => {
    const { setup: value } = await approvedSource()
    const input = { signal: new AbortController().signal, timeoutMs: 1000 }
    await value.service.call('figma', 'export_psd', {}, input)
    const pooled = value.clients.clients.at(-1)!

    await value.service.close()
    expect(pooled.closeCount).toBe(1)
    await value.service.call('figma', 'export_psd', {}, input)
    expect(value.clients.connections.filter((source) => source.id === 'figma')).toHaveLength(3)

    value.clients.behaviour('figma').callTool = async () => {
      throw new Error('transport closed')
    }
    await expect(value.service.call('figma', 'export_psd', {}, input)).rejects.toMatchObject({
      code: 'TOOL_SOURCE_UNAVAILABLE'
    })
    delete value.clients.behaviour('figma').callTool
    await expect(value.service.call('figma', 'export_psd', {}, input)).resolves.toMatchObject({
      isError: false
    })
    expect(value.clients.connections.filter((source) => source.id === 'figma')).toHaveLength(4)
  })

  it('reconnects when the persisted source config changes', async () => {
    const { setup: value } = await approvedSource()
    const input = { signal: new AbortController().signal, timeoutMs: 1000 }
    await value.service.call('figma', 'export_psd', {}, input)
    const pooled = value.clients.clients.at(-1)!

    await value.service.sync({ ...sourceOf(), command: 'fake-mcp-next' })
    await value.service.call('figma', 'export_psd', {}, input)

    expect(pooled.closeCount).toBe(1)
    const lastConnection = value.clients.connections.at(-1)!
    expect(lastConnection.transport).toBe('stdio')
    if (lastConnection.transport !== 'stdio') throw new Error('expected stdio')
    expect(lastConnection.command).toBe('fake-mcp-next')
  })

  it('re-fetches remote tools for registration without exposing persisted config', async () => {
    const { setup: value } = await approvedSource()
    const tools = await value.service.listRemoteTools('figma')
    expect(tools.map((tool) => tool.name)).toEqual(['export_psd'])

    value.clients.behaviour('figma').listError = new Error('protocol broken')
    await expect(value.service.listRemoteTools('figma')).rejects.toMatchObject({
      code: 'TOOL_SOURCE_UNAVAILABLE'
    })
    const failures = auditRows(value.db, 'mcp_server.list_tools_failed')
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ outcome: 'failed', target_id: 'figma' })

    await expect(value.service.listRemoteTools('other')).rejects.toMatchObject({
      code: 'TOOL_SOURCE_UNAVAILABLE'
    })
  })
})

describe('tool source migration', () => {
  it('creates the tables, constraints and unique key', () => {
    const { db } = setup()
    const tables = db
      .prepare(
        "select name from sqlite_master where type = 'table' and name in ('mcp_servers', 'mcp_tools') order by name"
      )
      .all()
    expect(tables).toEqual([{ name: 'mcp_servers' }, { name: 'mcp_tools' }])

    expect(columnNames(db, 'mcp_servers')).toEqual([
      'id',
      'name',
      'transport',
      'source',
      'config_json',
      'connection_status',
      'lifecycle',
      'row_version',
      'created_at',
      'updated_at'
    ])
    expect(columnNames(db, 'mcp_tools')).toEqual([
      'id',
      'server_id',
      'name',
      'schema_hash',
      'approved_schema_hash',
      'risk',
      'status',
      'created_at',
      'updated_at'
    ])

    const indexes = db.pragma('index_list(mcp_tools)') as Array<{
      name: string
      unique: number
    }>
    const uniqueColumns = indexes
      .filter((index) => index.unique === 1)
      .map((index) =>
        (db.pragma(`index_info(${index.name})`) as Array<{ name: string }>).map((column) => column.name)
      )
    expect(uniqueColumns).toContainEqual(['server_id', 'name'])

    expect(() =>
      db
        .prepare(
          `insert into mcp_servers
           (id, name, transport, source, config_json, connection_status, lifecycle, row_version, created_at, updated_at)
           values ('xx', 'xx', 'websocket', 'custom', '{}', 'connected', 'active', 1, 0, 0)`
        )
        .run()
    ).toThrow(/check constraint/i)
    expect(() =>
      db
        .prepare(
          `insert into mcp_tools
           (id, server_id, name, schema_hash, risk, status, created_at, updated_at)
           values ('mcp.missing.t@1', 'missing', 't', ?, 'network', 'pending_reapproval', 0, 0)`
        )
        .run('a'.repeat(64))
    ).toThrow(/foreign key/i)
  })

  it('applies on top of a database that stopped at 0014', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-source-upgrade-'))
    const db = openDatabase(join(dir, 'app.sqlite'))
    const migrationDir = join(dir, 'migrations')
    mkdirSync(migrationDir, { recursive: true })
    cleanups.push(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    })
    for (const name of readdirSync(migrations).filter(
      (file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file) && file < '0015'
    )) {
      copyFileSync(join(migrations, name), join(migrationDir, name))
    }
    const first = migrate(db, migrationDir)
    expect(first.applied.at(-1)).toBe('0014_agent_persistence')
    expect(db.prepare("select name from sqlite_master where name = 'tool_sources'").get()).toBeUndefined()

    copyFileSync(join(migrations, '0015_tool_sources.sql'), join(migrationDir, '0015_tool_sources.sql'))
    expect(migrate(db, migrationDir).applied).toEqual(['0015_tool_sources'])
    expect(db.prepare("select name from sqlite_master where name = 'tool_sources'").get()).toEqual({
      name: 'tool_sources'
    })
  })
})

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>).map(
    (column) => column.name
  )
}

it('discovers a code-owned server alongside custom sources and refreshes its entire catalog', async () => {
  const calls: RecordedCall[] = []
  const behaviour: SourceBehaviour = { tools: [toolOf('draw'), toolOf('move')] }
  const client = new FakeMcpClient('canvas', behaviour, calls)
  const { service, db, clients } = setup({
    builtins: [{ id: 'canvas', name: 'Canvas', transport: 'http', client }]
  })
  clients.behaviour('figma').tools = [toolOf('draw')]
  await service.sync(sourceOf())
  await Promise.all([service.syncStored(), service.syncStored()])
  expect(db.prepare("select source,config_json,name from mcp_servers where id='canvas'").get()).toEqual({
    source: 'builtin',
    name: 'Canvas',
    config_json: '{}'
  })
  expect(service.listSources()[0]).toMatchObject({ id: 'canvas', kind: 'mcp-http', toolCount: 2 })
  expect(service.listApproved().map((tool) => tool.toolName)).toEqual(['draw', 'move'])
  expect(clients.connections.every((c) => c.id === 'figma')).toBe(true)
  const options = {
    signal: new AbortController().signal,
    timeoutMs: 1000,
    runId: 'test',
    snapshot: { id: 1 }
  }
  await service.call('canvas', 'draw', {}, options)
  expect(calls[0]?.input).toMatchObject({ runId: 'test', snapshot: { id: 1 } })
  await expect(service.sync(sourceOf('canvas'))).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
  behaviour.tools = [toolOf('draw', schemaOf('color')), toolOf('resize')]
  await service.syncStored()
  expect(service.listApproved().map((tool) => tool.toolName)).toEqual(['draw', 'resize'])
  await expect(service.call('canvas', 'move', {}, options)).rejects.toMatchObject({ code: 'TOOL_DISABLED' })
  behaviour.listError = new Error('offline')
  await service.syncStored()
  await expect(service.listRemoteTools('canvas')).rejects.toMatchObject({ code: 'TOOL_SOURCE_UNAVAILABLE' })
  await expect(service.call('canvas', 'draw', {}, options)).rejects.toMatchObject({
    code: 'TOOL_SOURCE_UNAVAILABLE'
  })
  expect(client.closeCount).toBe(0)
})
