import type Database from 'better-sqlite3'
import { hashCanonical, MCP_TOOL_NAME, mcpSourceIdSchema } from '@agent2live/contracts'
import { AppError } from '../errors'
import { AuditService } from '../services/audit'
import type { Clock } from '../services/clock'
import type {
  McpCallOptions,
  McpClient,
  McpClientFactory,
  McpSourceConfig,
  McpToolCallResult,
  McpToolDescriptor
} from './client'

export type ToolRisk = 'read' | 'network' | 'local_write' | 'high_risk'

export type ToolDefinitionStatus = 'pending_reapproval' | 'approved' | 'disabled'

export type ToolSourceStatus = 'healthy' | 'unavailable'

/**
 * MCP 工具没有版本字段，模型名中的 schema major 固定由发现器声明为 1。
 * schema 漂移由 schemaHash 检测并触发重新审批，而不是切换一个新的模型名。
 */
export const MCP_SCHEMA_MAJOR = 1

const TOOL_NAME_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

const SCHEMA_HASH = /^[0-9a-f]{64}$/

const DEFAULT_RISK: ToolRisk = 'network'

const AUDIT_COMPONENT = 'mcp-tool-source'

/** 由来源 id 与宿主工具名构造注册键，sourceId 必须先通过契约校验。 */
export function mcpModelName(sourceId: string, toolName: string): string {
  return `mcp.${sourceId}.${toolName}@${MCP_SCHEMA_MAJOR}`
}

/** 工具定义行与来源共用 toolSource 前缀；系统发起的审计另生成 request/trace 关联 id。 */
export interface ToolSourceIds {
  next(kind: 'toolSource' | 'request' | 'trace'): string
}

export interface ToolDefinitionRecord {
  id: string
  sourceId: string
  toolName: string
  modelName: string
  schemaHash: string
  approvedSchemaHash: string | null
  risk: ToolRisk
  status: ToolDefinitionStatus
  createdAt: number
  updatedAt: number
}

export interface ToolSourceRecord {
  id: string
  kind: 'mcp-stdio'
  status: ToolSourceStatus
  config: McpSourceConfig
  createdAt: number
  updatedAt: number
}

/** 单源同步结果；健康失败作为结果返回，调用方仍能继续处理其他来源。 */
export interface ToolSourceSyncResult {
  sourceId: string
  status: ToolSourceStatus
  discovered: number
  created: number
  changed: number
  unchanged: number
  rejected: string[]
  errorCode?: string
}

export interface ToolSourceService {
  sync(source: McpSourceConfig): Promise<ToolSourceSyncResult>
  /** 并发同步多个来源；单个来源失败只反映在对应结果里。 */
  syncAll(sources: readonly McpSourceConfig[]): Promise<ToolSourceSyncResult[]>
  listSources(): ToolSourceRecord[]
  listApproved(): ToolDefinitionRecord[]
  listDefinitions(sourceId?: string): ToolDefinitionRecord[]
  /**
   * toolName 是宿主原始工具名。CAS 不一致返回 TOOL_SCHEMA_CHANGED，
   * 未发现该工具返回 TOOL_NOT_FOUND；两者不共用错误码，避免把“批准了旧 schema”与“不存在”混淆。
   */
  approve(sourceId: string, toolName: string, expectedSchemaHash: string): ToolDefinitionRecord
  /** 仅代理已批准且已批准 hash 与当前 hash 一致的工具；超时映射为 TOOL_TIMEOUT。 */
  call(
    sourceId: string,
    toolName: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ): Promise<McpToolCallResult>
  close(): Promise<void>
}

export interface ToolSourceServiceDeps {
  db: Database.Database
  clock: Clock
  ids: ToolSourceIds
  clients: McpClientFactory
}

interface SourceRow {
  id: string
  kind: string
  config_json: string
  status: string
  created_at: number
  updated_at: number
}

interface DefinitionRow {
  id: string
  source_id: string
  tool_name: string
  model_name: string
  schema_hash: string
  approved_schema_hash: string | null
  risk: string
  status: string
  created_at: number
  updated_at: number
}

interface CollectedTool {
  externalName: string
  modelName: string
  schemaHash: string
}

interface CollectResult {
  tools: CollectedTool[]
  rejected: string[]
}

interface PooledClient {
  configKey: string
  client: Promise<McpClient>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toDefinitionRecord(row: DefinitionRow): ToolDefinitionRecord {
  return {
    id: row.id,
    sourceId: row.source_id,
    toolName: row.tool_name,
    modelName: row.model_name,
    schemaHash: row.schema_hash,
    approvedSchemaHash: row.approved_schema_hash,
    risk: row.risk as ToolRisk,
    status: row.status as ToolDefinitionStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function parseSourceConfig(row: SourceRow): McpSourceConfig | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(row.config_json) as unknown
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const { command, args, env } = parsed
  if (typeof command !== 'string' || command.length === 0) return null
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return null
  if (!isRecord(env) || !Object.values(env).every((value) => typeof value === 'string')) return null
  return {
    id: row.id,
    command,
    args: [...args] as string[],
    env: { ...(env as Record<string, string>) }
  }
}

function assertSourceId(sourceId: string): void {
  if (!mcpSourceIdSchema.safeParse(sourceId).success) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_id' })
  }
}

function assertToolName(toolName: string): void {
  if (!TOOL_NAME_SEGMENT.test(toolName)) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_tool_name' })
  }
}

function configKeyOf(source: McpSourceConfig): string {
  return JSON.stringify({
    command: source.command,
    args: source.args,
    env: source.env
  })
}

/**
 * 逐个校验发现结果；非法名、重复名与不可规范化 schema 都跳过并记录，
 * 不让单个畸形工具使整个来源失败。已接受的工具按宿主原拼写保留。
 */
function collectTools(sourceId: string, tools: McpToolDescriptor[]): CollectResult {
  const seenNames = new Set<string>()
  const rejected: string[] = []
  const rejectedNames = new Set<string>()
  const accepted: CollectedTool[] = []
  const reject = (label: string): void => {
    if (rejectedNames.has(label)) return
    rejectedNames.add(label)
    rejected.push(label)
  }
  for (const tool of tools) {
    const toolName = typeof tool.name === 'string' ? tool.name : ''
    const label = toolName.length === 0 ? '<unnamed>' : toolName.slice(0, 64)
    if (toolName.length === 0 || !TOOL_NAME_SEGMENT.test(toolName)) {
      reject(label)
      continue
    }
    if (seenNames.has(toolName)) {
      reject(label)
      continue
    }
    seenNames.add(toolName)
    const modelName = mcpModelName(sourceId, toolName)
    if (!MCP_TOOL_NAME.test(modelName)) {
      reject(label)
      continue
    }
    if (!isRecord(tool.inputSchema)) {
      reject(label)
      continue
    }
    let schemaHash: string
    try {
      schemaHash = hashCanonical(tool.inputSchema)
    } catch {
      reject(label)
      continue
    }
    accepted.push({ externalName: toolName, modelName, schemaHash })
  }
  return { tools: accepted, rejected }
}

function unavailableResult(sourceId: string, errorCode: string): ToolSourceSyncResult {
  return {
    sourceId,
    status: 'unavailable',
    discovered: 0,
    created: 0,
    changed: 0,
    unchanged: 0,
    rejected: [],
    errorCode
  }
}

export function createToolSourceService(deps: ToolSourceServiceDeps): ToolSourceService {
  const { db, clock, ids, clients } = deps
  const audit = new AuditService(db, clock)
  const pool = new Map<string, PooledClient>()

  function writeSource(source: McpSourceConfig, configJson: string, status: ToolSourceStatus): void {
    const now = clock.now()
    db.prepare(
      `insert into tool_sources (id, kind, config_json, status, created_at, updated_at)
       values (?, 'mcp-stdio', ?, ?, ?, ?)
       on conflict(id) do update set
         config_json = excluded.config_json,
         status = excluded.status,
         updated_at = excluded.updated_at`
    ).run(source.id, configJson, status, now, now)
  }

  function recordSchemaChange(
    row: DefinitionRow,
    nextHash: string,
    requestId: string,
    traceId: string
  ): void {
    audit.append({
      actor: { kind: 'system', component: AUDIT_COMPONENT },
      action: 'tool.schema_changed',
      targetType: 'tool_definition',
      targetId: row.id,
      outcome: 'success',
      requestId,
      traceId,
      beforeHash: row.schema_hash,
      afterHash: nextHash
    })
  }

  function applyDiscovery(
    source: McpSourceConfig,
    configJson: string,
    collected: CollectResult
  ): Pick<ToolSourceSyncResult, 'created' | 'changed' | 'unchanged'> {
    const now = clock.now()
    const requestId = ids.next('request')
    const traceId = ids.next('trace')
    return db.transaction(() => {
      writeSource(source, configJson, 'healthy')
      let created = 0
      let changed = 0
      let unchanged = 0
      const selectExisting = db.prepare(
        'select * from tool_definitions where source_id = ? and model_name = ?'
      )
      for (const tool of collected.tools) {
        const existing = selectExisting.get(source.id, tool.modelName) as DefinitionRow | undefined
        if (!existing) {
          db.prepare(
            `insert into tool_definitions
             (id, source_id, tool_name, model_name, schema_hash, approved_schema_hash, risk, status, created_at, updated_at)
             values (?, ?, ?, ?, ?, null, ?, 'pending_reapproval', ?, ?)`
          ).run(
            ids.next('toolSource'),
            source.id,
            tool.externalName,
            tool.modelName,
            tool.schemaHash,
            DEFAULT_RISK,
            now,
            now
          )
          created += 1
          continue
        }
        if (existing.schema_hash === tool.schemaHash) {
          unchanged += 1
          continue
        }
        const updated = db
          .prepare(
            `update tool_definitions
             set schema_hash = ?, approved_schema_hash = null, status = 'pending_reapproval', updated_at = ?
             where id = ? and schema_hash = ?`
          )
          .run(tool.schemaHash, now, existing.id, existing.schema_hash)
        if (updated.changes === 1) {
          changed += 1
          recordSchemaChange(existing, tool.schemaHash, requestId, traceId)
        } else {
          unchanged += 1
        }
      }
      return { created, changed, unchanged }
    })()
  }

  async function sync(source: McpSourceConfig): Promise<ToolSourceSyncResult> {
    assertSourceId(source.id)
    if (typeof source.command !== 'string' || source.command.length === 0) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_command' })
    }
    if (!Array.isArray(source.args) || !source.args.every((arg) => typeof arg === 'string')) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_args' })
    }
    if (!isRecord(source.env) || !Object.values(source.env).every((value) => typeof value === 'string')) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_env' })
    }
    const configJson = JSON.stringify({
      command: source.command,
      args: [...source.args],
      env: { ...source.env }
    })
    let client: McpClient | null = null
    let descriptors: McpToolDescriptor[]
    try {
      client = await clients.connect(source)
      descriptors = await client.listTools()
    } catch {
      writeSource(source, configJson, 'unavailable')
      return unavailableResult(source.id, 'TOOL_SOURCE_UNAVAILABLE')
    } finally {
      if (client) await client.close().catch(() => undefined)
    }
    const collected = collectTools(source.id, descriptors)
    const counts = applyDiscovery(source, configJson, collected)
    return {
      sourceId: source.id,
      status: 'healthy',
      discovered: descriptors.length,
      ...counts,
      rejected: collected.rejected
    }
  }

  async function syncAll(sources: readonly McpSourceConfig[]): Promise<ToolSourceSyncResult[]> {
    const settled = await Promise.allSettled(sources.map((source) => sync(source)))
    return settled.map((outcome, index) => {
      if (outcome.status === 'fulfilled') return outcome.value
      const sourceId = sources[index]?.id ?? ''
      const code = outcome.reason instanceof AppError ? outcome.reason.code : 'TOOL_SOURCE_UNAVAILABLE'
      return unavailableResult(sourceId, code)
    })
  }

  function listSources(): ToolSourceRecord[] {
    const rows = db.prepare('select * from tool_sources order by id asc').all() as SourceRow[]
    const sources: ToolSourceRecord[] = []
    for (const row of rows) {
      const config = parseSourceConfig(row)
      if (!config) continue
      sources.push({
        id: row.id,
        kind: 'mcp-stdio',
        status: row.status as ToolSourceStatus,
        config,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      })
    }
    return sources
  }

  function listApproved(): ToolDefinitionRecord[] {
    const rows = db
      .prepare(
        `select * from tool_definitions
         where status = 'approved'
           and approved_schema_hash is not null
           and schema_hash = approved_schema_hash
         order by source_id asc, model_name asc`
      )
      .all() as DefinitionRow[]
    return rows.map(toDefinitionRecord)
  }

  function listDefinitions(sourceId?: string): ToolDefinitionRecord[] {
    const rows =
      sourceId === undefined
        ? (db
            .prepare('select * from tool_definitions order by source_id asc, model_name asc')
            .all() as DefinitionRow[])
        : (db
            .prepare('select * from tool_definitions where source_id = ? order by model_name asc')
            .all(sourceId) as DefinitionRow[])
    return rows.map(toDefinitionRecord)
  }

  function approve(sourceId: string, toolName: string, expectedSchemaHash: string): ToolDefinitionRecord {
    assertSourceId(sourceId)
    assertToolName(toolName)
    if (!SCHEMA_HASH.test(expectedSchemaHash)) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_schema_hash' })
    }
    return db.transaction(() => {
      const row = db
        .prepare('select * from tool_definitions where source_id = ? and tool_name = ?')
        .get(sourceId, toolName) as DefinitionRow | undefined
      if (!row) throw new AppError('TOOL_NOT_FOUND', {})
      if (row.schema_hash !== expectedSchemaHash) {
        throw new AppError('TOOL_SCHEMA_CHANGED', {
          sourceId,
          toolName,
          expectedSchemaHash,
          actualSchemaHash: row.schema_hash
        })
      }
      const now = clock.now()
      const updated = db
        .prepare(
          `update tool_definitions
           set approved_schema_hash = schema_hash, status = 'approved', updated_at = ?
           where id = ? and schema_hash = ?`
        )
        .run(now, row.id, expectedSchemaHash)
      if (updated.changes !== 1) {
        const current = db.prepare('select * from tool_definitions where id = ?').get(row.id) as
          | DefinitionRow
          | undefined
        if (!current) throw new AppError('TOOL_NOT_FOUND', {})
        throw new AppError('TOOL_SCHEMA_CHANGED', {
          sourceId,
          toolName,
          expectedSchemaHash,
          actualSchemaHash: current.schema_hash
        })
      }
      audit.append({
        actor: { kind: 'system', component: AUDIT_COMPONENT },
        action: 'tool.approved',
        targetType: 'tool_definition',
        targetId: row.id,
        outcome: 'success',
        requestId: ids.next('request'),
        traceId: ids.next('trace'),
        beforeHash: row.approved_schema_hash,
        afterHash: expectedSchemaHash
      })
      const approved = db.prepare('select * from tool_definitions where id = ?').get(row.id) as DefinitionRow
      return toDefinitionRecord(approved)
    })()
  }

  function discardClient(sourceId: string): void {
    const pooled = pool.get(sourceId)
    if (!pooled) return
    pool.delete(sourceId)
    void pooled.client.then((client) => client.close()).catch(() => undefined)
  }

  async function clientFor(source: McpSourceConfig): Promise<McpClient> {
    const key = configKeyOf(source)
    const existing = pool.get(source.id)
    if (existing && existing.configKey === key) return existing.client
    if (existing) {
      pool.delete(source.id)
      void existing.client.then((client) => client.close()).catch(() => undefined)
    }
    const connecting = clients.connect(source)
    pool.set(source.id, { configKey: key, client: connecting })
    try {
      return await connecting
    } catch (error) {
      pool.delete(source.id)
      throw error
    }
  }

  async function call(
    sourceId: string,
    toolName: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ): Promise<McpToolCallResult> {
    assertSourceId(sourceId)
    assertToolName(toolName)
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_timeout' })
    }
    const sourceRow = db.prepare('select * from tool_sources where id = ?').get(sourceId) as
      | SourceRow
      | undefined
    if (!sourceRow) throw new AppError('TOOL_SOURCE_UNAVAILABLE', { sourceId })
    if (sourceRow.status !== 'healthy') throw new AppError('TOOL_SOURCE_UNAVAILABLE', { sourceId })
    const source = parseSourceConfig(sourceRow)
    if (!source) throw new AppError('TOOL_SOURCE_UNAVAILABLE', { sourceId })
    const definition = db
      .prepare('select * from tool_definitions where source_id = ? and tool_name = ?')
      .get(sourceId, toolName) as DefinitionRow | undefined
    if (!definition) throw new AppError('TOOL_NOT_FOUND', {})
    if (
      definition.status !== 'approved' ||
      definition.approved_schema_hash === null ||
      definition.approved_schema_hash !== definition.schema_hash
    ) {
      throw new AppError('TOOL_SCHEMA_CHANGED', {
        sourceId,
        toolName,
        ...(definition.approved_schema_hash === null
          ? {}
          : { expectedSchemaHash: definition.approved_schema_hash }),
        actualSchemaHash: definition.schema_hash
      })
    }
    let client: McpClient
    try {
      client = await clientFor(source)
    } catch {
      discardClient(sourceId)
      throw new AppError('TOOL_SOURCE_UNAVAILABLE', { sourceId })
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([input.signal, controller.signal])
    const invocation = client.callTool(toolName, args, {
      signal,
      timeoutMs: input.timeoutMs
    })
    // 超时先于客户端响应时，调用本身仍可能在后台拒绝；先挂上处理器避免未处理拒绝。
    invocation.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('MCP_CALL_TIMEOUT'))
        reject(new AppError('TOOL_TIMEOUT', {}))
      }, input.timeoutMs)
    })
    try {
      return await Promise.race([invocation, timeout])
    } catch (error) {
      if (error instanceof AppError) {
        discardClient(sourceId)
        throw error
      }
      if (input.signal.aborted) throw error
      discardClient(sourceId)
      throw new AppError('TOOL_SOURCE_UNAVAILABLE', { sourceId })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async function close(): Promise<void> {
    const pending = [...pool.values()]
    pool.clear()
    await Promise.all(
      pending.map((entry) => entry.client.then((client) => client.close()).catch(() => undefined))
    )
  }

  return {
    sync,
    syncAll,
    listSources,
    listApproved,
    listDefinitions,
    approve,
    call,
    close
  }
}
