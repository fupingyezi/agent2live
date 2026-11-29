import { afterEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import { hashCanonical } from '@agent2live/contracts'
import { openDatabase } from '../db/client'
import { migrate } from '../db/migrate'
import { AppError } from '../errors'
import { FakeClock } from '../services/clock'
import type {
  McpCallOptions,
  McpClient,
  McpClientFactory,
  McpSourceConfig,
  McpToolCallResult,
  McpToolDescriptor
} from './client'
import {
  createToolSourceService,
  mcpModelName,
  type ToolSourceIds,
  type ToolSourceService
} from './tool-source'

const migrations = fileURLToPath(new URL('../../migrations', import.meta.url))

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
  sourceId: string
  name: string
  args: Record<string, unknown>
  input: McpCallOptions
}

class FakeMcpClient implements McpClient {
  closeCount = 0

  constructor(
    private readonly sourceId: string,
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
    this.calls.push({ sourceId: this.sourceId, name, args, input })
    if (this.behaviour.callTool) return this.behaviour.callTool(name, args, input)
    return { content: [{ type: 'text', text: name }], isError: false }
  }

  async close(): Promise<void> {
    this.closeCount += 1
  }
}

class FakeMcpClientFactory implements McpClientFactory {
  readonly behaviours = new Map<string, SourceBehaviour>()
  readonly connections: McpSourceConfig[] = []
  readonly calls: RecordedCall[] = []

  behaviour(sourceId: string): SourceBehaviour {
    const existing = this.behaviours.get(sourceId)
    if (existing) return existing
    const created: SourceBehaviour = {}
    this.behaviours.set(sourceId, created)
    return created
  }

  async connect(source: McpSourceConfig): Promise<McpClient> {
    this.connections.push(source)
    const behaviour = this.behaviour(source.id)
    if (behaviour.connectError) throw behaviour.connectError
    return new FakeMcpClient(source.id, behaviour, this.calls)
  }
}

interface Setup {
  db: Database.Database
  clock: FakeClock
  clients: FakeMcpClientFactory
  service: ToolSourceService
}

function setup(): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'tool-source-'))
  const db = openDatabase(join(dir, 'app.sqlite'))
  migrate(db, migrations)
  const clock = new FakeClock(1000)
  const clients = new FakeMcpClientFactory()
  let sequence = 0
  const ids: ToolSourceIds = { next: (kind) => `${kind}_${++sequence}` }
  const service = createToolSourceService({ db, clock, ids, clients })
  cleanups.push(async () => {
    await service.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, clock, clients, service }
}

function sourceOf(id = 'figma'): McpSourceConfig {
  return { id, command: 'fake-mcp', args: ['--stdio'], env: { MCP_LOG: 'debug' } }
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

describe('tool source discovery', () => {
  it('records new tools as pending with a stable model name and network risk', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd'), toolOf('send_message')]

    const result = await service.sync(sourceOf())

    expect(result).toEqual({
      sourceId: 'figma',
      status: 'healthy',
      discovered: 2,
      created: 2,
      changed: 0,
      unchanged: 0,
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
    expect(definitions[0]!.schemaHash).toBe(hashCanonical(schemaOf('query')))
    expect(mcpModelName('figma', 'export_psd')).toBe('mcp.figma.export_psd@1')

    const sources = service.listSources()
    expect(sources).toEqual([
      {
        id: 'figma',
        kind: 'mcp-stdio',
        status: 'healthy',
        config: sourceOf(),
        createdAt: 1000,
        updatedAt: 1000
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
    expect(after.schemaHash).toBe(hashCanonical(nextSchema))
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

  it('rejects a source id that violates the contract', async () => {
    const { service } = setup()
    await expect(service.sync(sourceOf('Bad'))).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: 'invalid_source_id' }
    })
  })

  it('marks only the failed source unavailable and keeps other sources healthy', async () => {
    const { service, clients } = setup()
    clients.behaviour('broken').connectError = new Error('spawn failed')
    clients.behaviour('figma').tools = [toolOf('export_psd')]

    const results = await service.syncAll([sourceOf('broken'), sourceOf('figma')])

    expect(results.map((result) => result.status)).toEqual(['unavailable', 'healthy'])
    expect(results[0]).toMatchObject({ sourceId: 'broken', errorCode: 'TOOL_SOURCE_UNAVAILABLE' })
    expect(results[1]).toMatchObject({ sourceId: 'figma', created: 1 })
    const sources = service.listSources()
    expect(sources.map((source) => [source.id, source.status])).toEqual([
      ['broken', 'unavailable'],
      ['figma', 'healthy']
    ])
    expect(service.listDefinitions().map((definition) => definition.sourceId)).toEqual(['figma'])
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
      sourceId: 'figma',
      status: 'unavailable',
      errorCode: 'TOOL_SOURCE_UNAVAILABLE'
    })
    expect(service.listSources()[0]!.status).toBe('unavailable')
    expect(service.listApproved().map((item) => item.toolName)).toEqual(['export_psd'])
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
      sourceId: 'figma',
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
    db.prepare("update tool_definitions set status = 'pending_reapproval' where tool_name = 'tool_b'").run()
    db.prepare("update tool_definitions set status = 'disabled' where tool_name = 'tool_c'").run()
    db.prepare("update tool_definitions set approved_schema_hash = ? where tool_name = 'tool_d'").run(
      'e'.repeat(64)
    )

    expect(service.listApproved().map((item) => item.toolName)).toEqual(['tool_a'])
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

  it('proxies approved calls with the caller arguments and reuses the connection', async () => {
    const { setup: value } = await approvedSource()

    const first = await value.service.call(
      'figma',
      'export_psd',
      { query: 'layers' },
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
      sourceId: 'figma',
      name: 'export_psd',
      args: { query: 'layers' }
    })
    expect(value.clients.calls[0]!.input.timeoutMs).toBe(1000)
    expect(value.clients.connections.filter((source) => source.id === 'figma')).toHaveLength(2)
  })

  it('refuses unapproved tools, unknown tools and unavailable sources', async () => {
    const { service, clients } = setup()
    clients.behaviour('figma').tools = [toolOf('export_psd')]
    await service.sync(sourceOf())
    const input = { signal: new AbortController().signal, timeoutMs: 1000 }

    const unapproved = await service.call('figma', 'export_psd', {}, input).catch((error: unknown) => error)
    expect(unapproved).toBeInstanceOf(AppError)
    expect((unapproved as AppError).code).toBe('TOOL_SCHEMA_CHANGED')

    await expect(service.call('figma', 'missing_tool', {}, input)).rejects.toMatchObject({
      code: 'TOOL_NOT_FOUND'
    })
    await expect(service.call('other', 'export_psd', {}, input)).rejects.toMatchObject({
      code: 'TOOL_SOURCE_UNAVAILABLE'
    })

    const definition = service.listDefinitions()[0]!
    service.approve('figma', 'export_psd', definition.schemaHash)
    expect(service.listApproved()).toHaveLength(1)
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
  })
})

describe('tool source migration', () => {
  it('creates the tables, constraints and unique key', () => {
    const { db } = setup()
    const tables = db
      .prepare(
        "select name from sqlite_master where type = 'table' and name in ('tool_sources', 'tool_definitions') order by name"
      )
      .all()
    expect(tables).toEqual([{ name: 'tool_definitions' }, { name: 'tool_sources' }])

    expect(columnNames(db, 'tool_sources')).toEqual([
      'id',
      'kind',
      'config_json',
      'status',
      'created_at',
      'updated_at'
    ])
    expect(columnNames(db, 'tool_definitions')).toEqual([
      'id',
      'source_id',
      'tool_name',
      'model_name',
      'schema_hash',
      'approved_schema_hash',
      'risk',
      'status',
      'created_at',
      'updated_at'
    ])

    const indexes = db.pragma('index_list(tool_definitions)') as Array<{
      name: string
      unique: number
    }>
    const uniqueColumns = indexes
      .filter((index) => index.unique === 1)
      .map((index) =>
        (db.pragma(`index_info(${index.name})`) as Array<{ name: string }>).map((column) => column.name)
      )
    expect(uniqueColumns).toContainEqual(['source_id', 'model_name'])

    expect(() =>
      db
        .prepare(
          "insert into tool_sources (id, kind, config_json, status, created_at, updated_at) values ('x', 'mcp-http', '{}', 'healthy', 0, 0)"
        )
        .run()
    ).toThrow(/check constraint/i)
    expect(() =>
      db
        .prepare(
          "insert into tool_definitions (id, source_id, tool_name, model_name, schema_hash, risk, status, created_at, updated_at) values ('d1', 'missing', 't', 'mcp.missing.t@1', ?, 'network', 'pending_reapproval', 0, 0)"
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
