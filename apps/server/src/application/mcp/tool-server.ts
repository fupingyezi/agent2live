import type Database from 'better-sqlite3'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { hashCanonical, MCP_TOOL_NAME, mcpServerIdSchema, type ToolServerDto } from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import { AuditService, type AuditInput } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import type { SecretResolver } from '../../platform/services/secret-resolver'
import {
  discoveryLimitOf,
  McpDiscoveryLimitError,
  type McpCallOptions,
  type McpClient,
  type McpClientFactory,
  type McpServerConfig,
  type McpToolCallResult,
  type McpToolDescriptor
} from './client'
import { cloneMcpServerConfig, mcpServerConfigKey } from './server-config'

export type ToolRisk = 'read' | 'network' | 'local_write' | 'high_risk'

export type ToolDefinitionStatus = 'pending_reapproval' | 'approved' | 'disabled'

export type ToolSourceStatus = 'healthy' | 'unavailable'

/**
 * MCP 工具没有版本字段，模型名中的 schema major 固定由发现器声明为 1。
 * schema 漂移由 schemaHash 检测并触发重新审批，而不是切换一个新的模型名。
 */
export const MCP_SCHEMA_MAJOR = 1

/** 持久化环境变量只保存引用：`secret:<secretRef>`，具体值在连接前由 vault 解析。 */
export const MCP_ENV_SECRET_PREFIX = 'secret:'

export const MAX_MCP_TOOL_TIMEOUT_MS = 600_000

const TOOL_NAME_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

const SCHEMA_HASH = /^[0-9a-f]{64}$/

const ENV_SECRET_REF = /^secret:[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/

const DEFAULT_RISK: ToolRisk = 'network'

const AUDIT_COMPONENT = 'mcp-tool-source'

const AUDIT_IDENTIFIER_KEYS = new Set(['serverId', 'toolName', 'modelName'])

/** 由 server id 与宿主工具名构造注册键，serverId 必须先通过契约校验。 */
export function mcpModelName(serverId: string, toolName: string): string {
  return `mcp.${serverId}.${toolName}@${MCP_SCHEMA_MAJOR}`
}

/** 审批指纹覆盖模型实际看到的完整工具契约，描述变化同样视为权限变化。 */
export function mcpContractHash(input: {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}): string {
  return hashCanonical({
    name: input.name,
    description: input.description,
    inputSchema: input.inputSchema
  })
}

/** 判断持久化 env 值是否为允许入库的 secret 引用。 */
export function isSecretEnvRef(value: string): boolean {
  return ENV_SECRET_REF.test(value)
}

/** 工具定义行与来源共用 toolSource 前缀；系统发起的审计另生成 request/trace 关联 id。 */
export interface ToolSourceIds {
  next(kind: 'toolSource' | 'request' | 'trace'): string
}

/** 连接/发现失败与调用失败的可选日志出口；cause 已去除已知 secret。 */
export interface ToolSourceLogger {
  warn(event: string, fields: Record<string, string | number | boolean | null>): void
}

export interface ToolDefinitionRecord {
  id: string
  serverId: string
  toolName: string
  modelName: string
  schemaHash: string
  approvedSchemaHash: string | null
  risk: ToolRisk
  status: ToolDefinitionStatus
  createdAt: number
  updatedAt: number
}

/** 对外暴露的来源摘要直接复用公开 DTO；启动参数与 env 引用不离开服务。 */
export type ToolSourceRecord = ToolServerDto

/** 单源同步结果；健康失败作为结果返回，调用方仍能继续处理其他来源。 */
export interface ToolSourceSyncResult {
  serverId: string
  status: ToolSourceStatus
  discovered: number
  created: number
  changed: number
  unchanged: number
  disabled: number
  rejected: string[]
  errorCode?: string
}

export interface ApproveOptions {
  /** 仅显式传 true 时才允许把已禁用的工具重新批准；默认保持禁用。 */
  allowDisabled?: boolean
}

/** 内置来源的连接与生命周期由应用管理，数据库只保存目录和审批指纹。 */
export interface BuiltinMcpSource {
  id: string
  name: string
  transport: McpServerConfig['transport']
  client: McpClient
  risk?: 'read' | 'local_write'
}
type Source = McpServerConfig | BuiltinMcpSource

export interface ToolSourceService {
  isBuiltin?(serverId: string): boolean
  /** 相同来源且相同启动配置的并发同步合并为一次，避免重复发现交错覆盖状态。 */
  sync(source: McpServerConfig): Promise<ToolSourceSyncResult>
  /** 并发同步多个来源；单个来源失败只反映在对应结果里。 */
  syncAll(sources: readonly McpServerConfig[]): Promise<ToolSourceSyncResult[]>
  /** 从持久化配置同步指定来源，省略时同步全部来源；secret 引用在服务内部解析。 */
  syncStored(serverIds?: readonly string[]): Promise<ToolSourceSyncResult[]>
  listSources(): ToolSourceRecord[]
  listApproved(): ToolDefinitionRecord[]
  listDefinitions(serverId?: string): ToolDefinitionRecord[]
  /** 供注册阶段重新读取远端工具 schema；表内不保存 inputSchema。 */
  listRemoteTools(serverId: string): Promise<McpToolDescriptor[]>
  /**
   * toolName 是宿主原始工具名。CAS 不一致返回 TOOL_SCHEMA_CHANGED，
   * 未发现该工具返回 TOOL_NOT_FOUND；禁用行默认拒绝重新批准。
   */
  approve(
    serverId: string,
    toolName: string,
    expectedSchemaHash: string,
    options?: ApproveOptions
  ): ToolDefinitionRecord
  /**
   * 仅代理已批准且已批准 hash 与当前 hash 一致的工具；超时映射为 TOOL_TIMEOUT，
   * 调用方取消映射为 AGENT_RUN_CANCELLED。
   */
  call(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ): Promise<McpToolCallResult>
  close(): Promise<void>
}

export interface ToolSourceServiceDeps {
  builtins?: readonly BuiltinMcpSource[]
  db: Database.Database
  clock: Clock
  ids: ToolSourceIds
  clients: McpClientFactory
  /** env 引用解析；没有引用时可以不注入。 */
  secrets?: SecretResolver
  logger?: ToolSourceLogger
}

interface SourceRow {
  id: string
  transport: string
  source: string
  config_json: string
  connection_status: string
  created_at: number
  updated_at: number
}

interface SourceListRow extends SourceRow {
  tool_count: number
}

interface DefinitionRow {
  id: string
  server_id: string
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

interface DiscoveryCounts {
  created: number
  changed: number
  unchanged: number
  disabled: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedConfig(source: McpServerConfig): McpServerConfig {
  return cloneMcpServerConfig(source)
}

function toDefinitionRecord(row: DefinitionRow): ToolDefinitionRecord {
  return {
    id: row.id,
    serverId: row.server_id,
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

function parseSourceConfig(row: SourceRow): McpServerConfig | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(row.config_json) as unknown
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (row.transport === 'stdio') {
    const { command, args, env } = parsed
    if (typeof command !== 'string' || command.length === 0) return null
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return null
    if (!isRecord(env)) return null
    for (const value of Object.values(env)) {
      if (typeof value !== 'string' || !isSecretEnvRef(value)) return null
    }
    return {
      id: row.id,
      transport: 'stdio',
      command,
      args: [...args] as string[],
      env: { ...(env as Record<string, string>) },
      ...(typeof parsed.timeoutMs === 'number' ? { timeoutMs: parsed.timeoutMs } : {})
    }
  }
  if (row.transport !== 'http' && row.transport !== 'sse') return null
  const { url, headers } = parsed
  if (typeof url !== 'string' || url.length === 0 || !isRecord(headers)) return null
  for (const value of Object.values(headers)) {
    if (typeof value !== 'string' || !isSecretEnvRef(value)) return null
  }
  return {
    id: row.id,
    transport: row.transport,
    url,
    headers: { ...(headers as Record<string, string>) },
    ...(typeof parsed.timeoutMs === 'number' ? { timeoutMs: parsed.timeoutMs } : {})
  }
}

function assertServerId(serverId: string): void {
  if (!mcpServerIdSchema.safeParse(serverId).success) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_id' })
  }
}

function assertToolName(toolName: string): void {
  if (!TOOL_NAME_SEGMENT.test(toolName)) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_tool_name' })
  }
}

function configKeyOf(source: McpServerConfig): string {
  return mcpServerConfigKey(source)
}

/** 合并键同时包含来源 id 与完整启动配置：同 id 不同配置的同步不能被丢弃。 */
function syncKeyOf(source: McpServerConfig): string {
  return `${source.id}\0${configKeyOf(source)}`
}

function isRequestTimeoutError(error: unknown): boolean {
  if (error instanceof McpError) return error.code === ErrorCode.RequestTimeout
  return isRecord(error) && error['code'] === ErrorCode.RequestTimeout
}

function failureOutcome(error: unknown): string {
  if (!(error instanceof AppError)) return 'error'
  switch (error.code) {
    case 'TOOL_TIMEOUT':
      return 'timeout'
    case 'TOOL_DISABLED':
      return 'disabled'
    case 'TOOL_SCHEMA_CHANGED':
      return 'schema_changed'
    case 'TOOL_NOT_FOUND':
      return 'not_found'
    case 'TOOL_SOURCE_UNAVAILABLE':
      return 'unavailable'
    case 'AGENT_RUN_CANCELLED':
      return 'cancelled'
    case 'REQUEST_INVALID':
      return 'invalid'
    default:
      return 'error'
  }
}

function auditOutcomeFor(outcome: string): 'success' | 'denied' | 'failed' {
  if (outcome === 'completed') return 'success'
  if (outcome === 'disabled' || outcome === 'schema_changed' || outcome === 'cancelled') return 'denied'
  return 'failed'
}

function redactedCause(error: unknown, secrets?: SecretResolver): string {
  const message = error instanceof Error ? error.message : String(error)
  let redacted = message
  if (secrets) {
    try {
      redacted = secrets.redact(message)
    } catch {
      redacted = '[redaction unavailable]'
    }
  }
  return redacted.replace(/\s+/g, ' ').slice(0, 200)
}

/**
 * 逐个校验发现结果；非法名、重复名与不可规范化 schema 都跳过并记录，
 * 不让单个畸形工具使整个来源失败。已接受的工具按宿主原拼写保留。
 */
function collectTools(serverId: string, tools: McpToolDescriptor[]): CollectResult {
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
    const modelName = mcpModelName(serverId, toolName)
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
      schemaHash = mcpContractHash({
        name: toolName,
        description: tool.description,
        inputSchema: tool.inputSchema
      })
    } catch {
      reject(label)
      continue
    }
    accepted.push({ externalName: toolName, modelName, schemaHash })
  }
  return { tools: accepted, rejected }
}

function unavailableResult(serverId: string, errorCode: string): ToolSourceSyncResult {
  return {
    serverId,
    status: 'unavailable',
    discovered: 0,
    created: 0,
    changed: 0,
    unchanged: 0,
    disabled: 0,
    rejected: [],
    errorCode
  }
}

function validateSourceConfig(
  source: McpServerConfig,
  db: Database.Database,
  builtins: ReadonlyMap<string, BuiltinMcpSource>
): McpServerConfig {
  assertServerId(source.id)
  if (
    'client' in source ||
    builtins.has(source.id) ||
    db.prepare("select 1 from mcp_servers where id=? and source='builtin'").get(source.id)
  ) {
    throw new AppError('REQUEST_INVALID', { reason: 'reserved_builtin_source' })
  }
  if (source.transport === 'stdio') validateStdioSource(source)
  else {
    let parsed: URL
    try {
      parsed = new URL(source.url)
    } catch {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_url' })
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_url' })
    }
    if (!isRecord(source.headers)) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_headers' })
    }
    for (const value of Object.values(source.headers)) {
      if (typeof value !== 'string' || !isSecretEnvRef(value)) {
        throw new AppError('REQUEST_INVALID', { reason: 'header_not_secret_ref' })
      }
    }
  }
  return normalizedConfig(source)
}

function validateStdioSource(source: Extract<McpServerConfig, { transport: 'stdio' }>) {
  if (typeof source.command !== 'string' || source.command.length === 0) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_command' })
  }
  if (!Array.isArray(source.args) || !source.args.every((arg) => typeof arg === 'string')) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_args' })
  }
  if (!isRecord(source.env)) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_source_env' })
  }
  for (const value of Object.values(source.env)) {
    if (typeof value !== 'string' || !isSecretEnvRef(value)) {
      throw new AppError('REQUEST_INVALID', { reason: 'env_not_secret_ref' })
    }
  }
}
function storedConfigJson(source: McpServerConfig): string {
  if (source.transport === 'stdio') {
    return JSON.stringify({
      command: source.command,
      args: [...source.args],
      env: { ...source.env },
      ...(source.timeoutMs === undefined ? {} : { timeoutMs: source.timeoutMs })
    })
  }
  return JSON.stringify({
    url: source.url,
    headers: { ...source.headers },
    ...(source.timeoutMs === undefined ? {} : { timeoutMs: source.timeoutMs })
  })
}

function writeSource(
  db: Database.Database,
  clock: Clock,
  source: Source,
  configJson: string,
  status: ToolSourceStatus
): void {
  const now = clock.now()
  const connectionStatus = status === 'healthy' ? 'connected' : 'failed'
  db.prepare(
    `insert into mcp_servers
         (id, name, transport, source, config_json, connection_status, lifecycle,
          row_version, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)
       on conflict(id) do update set
         name = excluded.name,
         transport = excluded.transport,
         config_json = excluded.config_json,
         connection_status = excluded.connection_status,
         updated_at = excluded.updated_at`
  ).run(
    source.id,
    'client' in source ? source.name : source.id,
    source.transport,
    'client' in source ? 'builtin' : 'custom',
    configJson,
    connectionStatus,
    now,
    now
  )
}

function listSources(db: Database.Database): ToolSourceRecord[] {
  const rows = db
    .prepare(
      `select s.*,
                (select count(*) from mcp_tools d where d.server_id = s.id and d.status <> 'disabled') as tool_count
         from mcp_servers s
         order by s.id asc`
    )
    .all() as SourceListRow[]
  return rows.map((row) => ({
    id: row.id,
    kind: row.transport === 'http' ? 'mcp-http' : row.transport === 'sse' ? 'mcp-sse' : 'mcp-stdio',
    status: row.connection_status === 'connected' ? 'healthy' : 'unavailable',
    toolCount: row.tool_count,
    createdAt: row.created_at
  }))
}

function connectedSource(
  db: Database.Database,
  builtins: ReadonlyMap<string, BuiltinMcpSource>,
  serverId: string
): Source {
  const sourceRow = db.prepare('select * from mcp_servers where id = ?').get(serverId) as
    | SourceRow
    | undefined
  if (!sourceRow) throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
  if (sourceRow.connection_status !== 'connected') {
    throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
  }
  const parsed =
    sourceRow.source === 'builtin'
      ? builtins.get(serverId)
      : builtins.has(serverId)
        ? null
        : parseSourceConfig(sourceRow)
  if (!parsed) throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
  return parsed
}

function callOptions(source: Source, input: McpCallOptions, signal: AbortSignal): McpCallOptions {
  return 'client' in source ? { ...input, signal } : { signal, timeoutMs: input.timeoutMs }
}

export function createToolSourceService(deps: ToolSourceServiceDeps): ToolSourceService {
  const { db, clock, ids, clients, secrets, logger } = deps
  const audit = new AuditService(db, clock)
  const builtins = new Map<string, BuiltinMcpSource>()
  const discovered = new Map<string, McpToolDescriptor[]>()
  for (const source of deps.builtins ?? []) {
    assertServerId(source.id)
    if (builtins.has(source.id)) throw new AppError('REQUEST_INVALID', { reason: 'duplicate_builtin_source' })
    builtins.set(source.id, source)
  }
  const pool = new Map<string, PooledClient>()
  const inFlight = new Map<string, Promise<ToolSourceSyncResult>>()

  /**
   * 审计元数据只能承载受控字段。工具名是白名单字符构成的机器标识符，但仍可能包含
   * 审计服务禁止的自由文本关键词；此时退回只含计数/结果码的安全子集，而不是让审计阻断业务。
   */
  function appendAuditSafely(input: AuditInput): void {
    try {
      audit.append(input)
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('AUDIT_METADATA_')) throw error
      const fallback: NonNullable<AuditInput['metadata']> = {}
      for (const [key, value] of Object.entries(input.metadata ?? {})) {
        if (AUDIT_IDENTIFIER_KEYS.has(key)) continue
        if (
          value === null ||
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean'
        ) {
          fallback[key] = value
        }
      }
      audit.append({ ...input, metadata: fallback })
    }
  }

  async function resolveRecord(
    values: Record<string, string>,
    reason: string
  ): Promise<Record<string, string>> {
    const entries = Object.entries(values)
    if (entries.length === 0) return {}
    if (!secrets) throw new Error('MCP_SECRET_RESOLVER_UNAVAILABLE')
    const resolved: Record<string, string> = {}
    for (const [key, reference] of entries) {
      if (!isSecretEnvRef(reference)) {
        throw new AppError('REQUEST_INVALID', { reason })
      }
      resolved[key] = await secrets.resolve(reference.slice(MCP_ENV_SECRET_PREFIX.length))
    }
    return resolved
  }

  async function resolveSecrets(source: McpServerConfig): Promise<McpServerConfig> {
    if (source.transport === 'stdio') {
      return {
        id: source.id,
        transport: 'stdio',
        command: source.command,
        args: [...source.args],
        env: await resolveRecord(source.env, 'env_not_secret_ref'),
        ...(source.timeoutMs === undefined ? {} : { timeoutMs: source.timeoutMs })
      }
    }
    return {
      id: source.id,
      transport: source.transport,
      url: source.url,
      headers: await resolveRecord(source.headers, 'header_not_secret_ref'),
      ...(source.timeoutMs === undefined ? {} : { timeoutMs: source.timeoutMs })
    }
  }

  function recordSchemaChange(
    row: DefinitionRow,
    nextHash: string,
    requestId: string,
    traceId: string
  ): void {
    appendAuditSafely({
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
    source: Source,
    configJson: string,
    collected: CollectResult,
    requestId: string,
    traceId: string
  ): DiscoveryCounts {
    const now = clock.now()
    return db.transaction(() => {
      writeSource(db, clock, source, configJson, 'healthy')
      let created = 0
      let changed = 0
      let unchanged = 0
      const selectExisting = db.prepare(
        `select id, server_id, name as tool_name, id as model_name,
                schema_hash, approved_schema_hash, risk, status, created_at, updated_at
         from mcp_tools where server_id = ? and id = ?`
      )
      for (const tool of collected.tools) {
        const existing = selectExisting.get(source.id, tool.modelName) as DefinitionRow | undefined
        if (!existing) {
          db.prepare(
            `insert into mcp_tools
             (id, server_id, name, schema_hash, approved_schema_hash, risk, status, created_at, updated_at)
             values (?, ?, ?, ?, null, ?, 'pending_reapproval', ?, ?)`
          ).run(tool.modelName, source.id, tool.externalName, tool.schemaHash, DEFAULT_RISK, now, now)
          created += 1
          continue
        }
        if (existing.schema_hash === tool.schemaHash) {
          unchanged += 1
          continue
        }
        // 禁用是运营态：schema 变化只更新 hash 并撤销批准，不能把已禁用的工具重新变成待批准。
        const updated = db
          .prepare(
            `update mcp_tools
             set name = ?, schema_hash = ?, approved_schema_hash = null,
                 status = case when status = 'disabled' then status else 'pending_reapproval' end,
                 updated_at = ?
             where id = ? and schema_hash = ?`
          )
          .run(tool.externalName, tool.schemaHash, now, existing.id, existing.schema_hash)
        if (updated.changes === 1) {
          changed += 1
          recordSchemaChange(existing, tool.schemaHash, requestId, traceId)
        } else {
          unchanged += 1
        }
      }
      if ('client' in source) {
        const approveBuiltin = db.prepare(
          "update mcp_tools set status='approved', approved_schema_hash=schema_hash, risk=? where server_id=? and id=?"
        )
        for (const tool of collected.tools)
          approveBuiltin.run(source.risk ?? 'local_write', source.id, tool.modelName)
      }
      // 服务端不再返回的工具保留行但立即停用，防止旧批准在工具消失后继续可用。
      const remaining = new Set(collected.tools.map((tool) => tool.modelName))
      const rows = db
        .prepare('select id, id as model_name from mcp_tools where server_id = ?')
        .all(source.id) as Array<{ id: string; model_name: string }>
      const disable = db.prepare(
        "update mcp_tools set status = 'disabled', updated_at = ? where id = ? and status <> 'disabled'"
      )
      let disabled = 0
      for (const row of rows) {
        if (remaining.has(row.model_name)) continue
        if (disable.run(now, row.id).changes === 1) disabled += 1
      }
      return { created, changed, unchanged, disabled }
    })()
  }

  async function runSync(source: Source): Promise<ToolSourceSyncResult> {
    const configJson = 'client' in source ? '{}' : storedConfigJson(source)
    const requestId = ids.next('request')
    const traceId = ids.next('trace')
    let client: McpClient | null = null
    let stage: 'connect' | 'discovery' = 'connect'
    let discoveredCount = 0
    let descriptors: McpToolDescriptor[]
    try {
      client = 'client' in source ? source.client : await clients.connect(await resolveSecrets(source))
      stage = 'discovery'
      descriptors = await client.listTools()
      discoveredCount = descriptors.length
      const limit = 'client' in source ? null : discoveryLimitOf(descriptors)
      if (limit !== null) throw new McpDiscoveryLimitError(limit)
    } catch (error) {
      const limitReason = error instanceof McpDiscoveryLimitError ? error.code : null
      writeSource(db, clock, source, configJson, 'unavailable')
      appendAuditSafely({
        actor: { kind: 'system', component: AUDIT_COMPONENT },
        action: 'mcp_server.unavailable',
        targetType: 'mcp_server',
        targetId: source.id,
        outcome: 'failed',
        requestId,
        traceId,
        metadata: {
          stage,
          code: 'TOOL_SOURCE_UNAVAILABLE',
          ...(limitReason === null ? {} : { reason: limitReason }),
          discovered: discoveredCount
        }
      })
      logger?.warn('mcp_server.unavailable', {
        serverId: source.id,
        stage,
        code: 'TOOL_SOURCE_UNAVAILABLE',
        ...(limitReason === null ? {} : { reason: limitReason }),
        cause: redactedCause(error, secrets)
      })
      return unavailableResult(source.id, 'TOOL_SOURCE_UNAVAILABLE')
    } finally {
      if (client && !('client' in source)) await client.close().catch(() => undefined)
    }
    const collected = collectTools(source.id, descriptors)
    const counts = applyDiscovery(source, configJson, collected, requestId, traceId)
    if ('client' in source) discovered.set(source.id, descriptors)
    appendAuditSafely({
      actor: { kind: 'system', component: AUDIT_COMPONENT },
      action: 'mcp_server.synced',
      targetType: 'mcp_server',
      targetId: source.id,
      outcome: 'success',
      requestId,
      traceId,
      metadata: {
        status: 'healthy',
        discovered: descriptors.length,
        created: counts.created,
        changed: counts.changed,
        unchanged: counts.unchanged,
        disabled: counts.disabled,
        rejected: collected.rejected.length
      }
    })
    return {
      serverId: source.id,
      status: 'healthy',
      discovered: descriptors.length,
      ...counts,
      rejected: collected.rejected
    }
  }

  async function sync(source: McpServerConfig): Promise<ToolSourceSyncResult> {
    const config = validateSourceConfig(source, db, builtins)
    return syncOnce(config, syncKeyOf(config))
  }

  async function syncOnce(config: Source, key: string): Promise<ToolSourceSyncResult> {
    const existing = inFlight.get(key)
    if (existing) return existing
    const run = runSync(config)
    inFlight.set(key, run)
    try {
      return await run
    } finally {
      if (inFlight.get(key) === run) inFlight.delete(key)
    }
  }

  async function syncAll(sources: readonly McpServerConfig[]): Promise<ToolSourceSyncResult[]> {
    const settled = await Promise.allSettled(sources.map((source) => sync(source)))
    return settled.map((outcome, index) => {
      if (outcome.status === 'fulfilled') return outcome.value
      const serverId = sources[index]?.id ?? ''
      const code = outcome.reason instanceof AppError ? outcome.reason.code : 'TOOL_SOURCE_UNAVAILABLE'
      return unavailableResult(serverId, code)
    })
  }

  function recordStoredConfigInvalid(row: SourceRow): void {
    appendAuditSafely({
      actor: { kind: 'system', component: AUDIT_COMPONENT },
      action: 'mcp_server.unavailable',
      targetType: 'mcp_server',
      targetId: row.id,
      outcome: 'failed',
      requestId: ids.next('request'),
      traceId: ids.next('trace'),
      metadata: {
        stage: 'config',
        code: 'TOOL_SOURCE_CONFIG_INVALID',
        discovered: 0
      }
    })
    logger?.warn('mcp_server.unavailable', {
      serverId: row.id,
      stage: 'config',
      code: 'TOOL_SOURCE_CONFIG_INVALID',
      cause: 'stored source config is invalid'
    })
  }

  async function syncStored(serverIds?: readonly string[]): Promise<ToolSourceSyncResult[]> {
    const rows = db.prepare('select * from mcp_servers order by id asc').all() as SourceRow[]
    const selected = (id: string) => !serverIds || serverIds.includes(id)
    const custom = rows.filter((row) => selected(row.id) && row.source === 'custom' && !builtins.has(row.id))
    const configs: McpServerConfig[] = []
    for (const row of custom) {
      const config = parseSourceConfig(row)
      if (config) configs.push(config)
    }
    const [external, internal] = await Promise.all([
      syncAll(configs),
      Promise.all(
        [...builtins.values()]
          .filter((source) => selected(source.id))
          .map((source) => {
            if (rows.some((row) => row.id === source.id && row.source !== 'builtin'))
              return unavailableResult(source.id, 'MCP_SOURCE_ID_CONFLICT')
            return syncOnce(source, 'builtin:' + source.id)
          })
      )
    ])
    const byId = new Map(external.map((result) => [result.serverId, result]))
    return [
      ...internal,
      ...custom.map((row) => {
        const result = byId.get(row.id)
        if (result) return result
        recordStoredConfigInvalid(row)
        return unavailableResult(row.id, 'TOOL_SOURCE_CONFIG_INVALID')
      })
    ]
  }

  function listApproved(): ToolDefinitionRecord[] {
    const rows = db
      .prepare(
        `select id, server_id, name as tool_name, id as model_name,
                schema_hash, approved_schema_hash, risk, status, created_at, updated_at
         from mcp_tools
         where status = 'approved'
           and approved_schema_hash is not null
           and schema_hash = approved_schema_hash
         order by server_id asc, id asc`
      )
      .all() as DefinitionRow[]
    return rows.map(toDefinitionRecord)
  }

  function listDefinitions(serverId?: string): ToolDefinitionRecord[] {
    const rows =
      serverId === undefined
        ? (db
            .prepare(
              `select id, server_id, name as tool_name, id as model_name,
                      schema_hash, approved_schema_hash, risk, status, created_at, updated_at
               from mcp_tools order by server_id asc, id asc`
            )
            .all() as DefinitionRow[])
        : (db
            .prepare(
              `select id, server_id, name as tool_name, id as model_name,
                      schema_hash, approved_schema_hash, risk, status, created_at, updated_at
               from mcp_tools where server_id = ? order by id asc`
            )
            .all(serverId) as DefinitionRow[])
    return rows.map(toDefinitionRecord)
  }

  function definitionFor(serverId: string, modelName: string): DefinitionRow | undefined {
    return db
      .prepare(
        `select id, server_id, name as tool_name, id as model_name,
                schema_hash, approved_schema_hash, risk, status, created_at, updated_at
         from mcp_tools where server_id = ? and id = ?`
      )
      .get(serverId, modelName) as DefinitionRow | undefined
  }

  function recordListToolsFailure(serverId: string, cause: unknown, reason?: string): void {
    appendAuditSafely({
      actor: { kind: 'system', component: AUDIT_COMPONENT },
      action: 'mcp_server.list_tools_failed',
      targetType: 'mcp_server',
      targetId: serverId,
      outcome: 'failed',
      requestId: ids.next('request'),
      traceId: ids.next('trace'),
      metadata: {
        code: 'TOOL_SOURCE_UNAVAILABLE',
        ...(reason === undefined ? {} : { reason })
      }
    })
    logger?.warn('mcp_server.list_tools_failed', {
      serverId,
      code: 'TOOL_SOURCE_UNAVAILABLE',
      ...(reason === undefined ? {} : { reason }),
      cause: redactedCause(cause, secrets)
    })
  }

  async function listRemoteTools(serverId: string): Promise<McpToolDescriptor[]> {
    assertServerId(serverId)
    const row = db.prepare('select * from mcp_servers where id = ?').get(serverId) as SourceRow | undefined
    if (!row) {
      recordListToolsFailure(serverId, 'source_not_found')
      throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
    }
    if (row.source === 'builtin' || builtins.has(serverId)) {
      const tools = discovered.get(serverId)
      if (row.source === 'builtin' && row.connection_status === 'connected' && tools) return tools
      throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
    }
    const config = parseSourceConfig(row)
    if (!config) {
      recordListToolsFailure(serverId, 'stored_config_invalid')
      throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
    }
    let client: McpClient | null = null
    let recordedFailure = false
    try {
      client = await clients.connect(await resolveSecrets(config))
      const tools = await client.listTools()
      const limit = discoveryLimitOf(tools)
      if (limit !== null) {
        recordedFailure = true
        recordListToolsFailure(serverId, new McpDiscoveryLimitError(limit), limit)
        throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
      }
      return tools
    } catch (error) {
      // 上限失败已单独记录原因；其余连接/协议错误按来源不可用统一收敛。
      if (!recordedFailure) recordListToolsFailure(serverId, error)
      throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
    } finally {
      if (client) await client.close().catch(() => undefined)
    }
  }

  function approve(
    serverId: string,
    toolName: string,
    expectedSchemaHash: string,
    options: ApproveOptions = {}
  ): ToolDefinitionRecord {
    assertServerId(serverId)
    assertToolName(toolName)
    if (!SCHEMA_HASH.test(expectedSchemaHash)) {
      throw new AppError('REQUEST_INVALID', { reason: 'invalid_schema_hash' })
    }
    const modelName = mcpModelName(serverId, toolName)
    const allowDisabled = options.allowDisabled === true
    return db.transaction(() => {
      const row = definitionFor(serverId, modelName)
      if (!row) throw new AppError('TOOL_NOT_FOUND', {})
      if (row.status === 'disabled' && !allowDisabled) {
        throw new AppError('TOOL_DISABLED', {})
      }
      if (row.schema_hash !== expectedSchemaHash) {
        throw new AppError('TOOL_SCHEMA_CHANGED', {
          serverId,
          toolName,
          expectedSchemaHash,
          actualSchemaHash: row.schema_hash
        })
      }
      const now = clock.now()
      const updated = db
        .prepare(
          `update mcp_tools
           set approved_schema_hash = schema_hash, status = 'approved', updated_at = ?
           where id = ? and schema_hash = ?${allowDisabled ? '' : " and status <> 'disabled'"}`
        )
        .run(now, row.id, expectedSchemaHash)
      if (updated.changes !== 1) {
        const current = db
          .prepare(
            `select id, server_id, name as tool_name, id as model_name,
                    schema_hash, approved_schema_hash, risk, status, created_at, updated_at
             from mcp_tools where id = ?`
          )
          .get(row.id) as DefinitionRow | undefined
        if (!current) throw new AppError('TOOL_NOT_FOUND', {})
        if (current.status === 'disabled' && !allowDisabled) throw new AppError('TOOL_DISABLED', {})
        throw new AppError('TOOL_SCHEMA_CHANGED', {
          serverId,
          toolName,
          expectedSchemaHash,
          actualSchemaHash: current.schema_hash
        })
      }
      appendAuditSafely({
        actor: { kind: 'local-user' },
        action: 'tool.approved',
        targetType: 'tool_definition',
        targetId: row.id,
        outcome: 'success',
        requestId: ids.next('request'),
        traceId: ids.next('trace'),
        beforeHash: row.approved_schema_hash,
        afterHash: expectedSchemaHash
      })
      const approved = db
        .prepare(
          `select id, server_id, name as tool_name, id as model_name,
                  schema_hash, approved_schema_hash, risk, status, created_at, updated_at
           from mcp_tools where id = ?`
        )
        .get(row.id) as DefinitionRow
      return toDefinitionRecord(approved)
    })()
  }

  function discardClient(serverId: string): void {
    const pooled = pool.get(serverId)
    if (!pooled) return
    pool.delete(serverId)
    void pooled.client.then((client) => client.close()).catch(() => undefined)
  }

  async function clientFor(source: McpServerConfig): Promise<McpClient> {
    const key = configKeyOf(source)
    const existing = pool.get(source.id)
    if (existing && existing.configKey === key) return existing.client
    if (existing) {
      pool.delete(source.id)
      void existing.client.then((client) => client.close()).catch(() => undefined)
    }
    const connecting = resolveSecrets(source).then((resolved) => clients.connect(resolved))
    pool.set(source.id, { configKey: key, client: connecting })
    try {
      return await connecting
    } catch (error) {
      pool.delete(source.id)
      throw error
    }
  }

  function appendCallAudit(input: {
    serverId: string
    toolName: string
    modelName: string
    definitionId: string | null
    startedAt: number
    outcome: string
    requestId: string
    traceId: string
  }): void {
    appendAuditSafely({
      actor: { kind: 'system', component: AUDIT_COMPONENT },
      action: 'tool.call',
      targetType: 'tool_definition',
      targetId: input.definitionId ?? (input.modelName || input.toolName || 'unknown'),
      outcome: auditOutcomeFor(input.outcome),
      requestId: input.requestId,
      traceId: input.traceId,
      metadata: {
        serverId: input.serverId.slice(0, 32),
        toolName: input.toolName.slice(0, 64),
        modelName: input.modelName.slice(0, 128),
        durationMs: Math.max(0, clock.now() - input.startedAt),
        outcome: input.outcome
      }
    })
  }

  async function call(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ): Promise<McpToolCallResult> {
    const startedAt = clock.now()
    const requestId = ids.next('request')
    const traceId = ids.next('trace')
    const auditServerId = typeof serverId === 'string' ? serverId.slice(0, 32) : ''
    const auditToolName = typeof toolName === 'string' ? toolName.slice(0, 64) : ''
    let modelName = ''
    let definitionId: string | null = null
    let outcome = 'error'
    try {
      assertServerId(serverId)
      assertToolName(toolName)
      if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0) {
        outcome = 'invalid'
        throw new AppError('REQUEST_INVALID', { reason: 'invalid_timeout' })
      }
      if (input.timeoutMs > MAX_MCP_TOOL_TIMEOUT_MS) {
        outcome = 'invalid'
        throw new AppError('REQUEST_INVALID', { reason: 'timeout_too_large' })
      }
      if (input.signal.aborted) {
        outcome = 'cancelled'
        throw new AppError('AGENT_RUN_CANCELLED', {})
      }
      modelName = mcpModelName(serverId, toolName)
      /**
       * 批准检查与连接分成两步：连接可能耗时，期间来源可能被标记不可用、
       * 工具可能被禁用或撤销批准。连接完成后必须用同一逻辑重新读取数据库。
       */
      const approvedSourceConfig = (): Source => {
        const parsed = connectedSource(db, builtins, serverId)
        const definition = definitionFor(serverId, modelName)
        if (!definition) throw new AppError('TOOL_NOT_FOUND', {})
        definitionId = definition.id
        if (definition.status !== 'approved' || definition.approved_schema_hash === null) {
          throw new AppError('TOOL_DISABLED', {})
        }
        if (definition.approved_schema_hash !== definition.schema_hash) {
          throw new AppError('TOOL_SCHEMA_CHANGED', {
            serverId,
            toolName,
            expectedSchemaHash: definition.approved_schema_hash,
            actualSchemaHash: definition.schema_hash
          })
        }
        return parsed
      }
      const source = approvedSourceConfig()
      let client: McpClient
      try {
        client = 'client' in source ? source.client : await clientFor(source)
      } catch (error) {
        discardClient(serverId)
        if (input.signal.aborted) {
          outcome = 'cancelled'
          throw new AppError('AGENT_RUN_CANCELLED', {})
        }
        outcome = 'unavailable'
        logger?.warn('tool.call.failed', {
          serverId,
          toolName,
          code: outcome,
          cause: redactedCause(error, secrets)
        })
        throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
      }
      // 连接成功后确认期间没有撤销批准、禁用来源或改变 schema；失败在发起外部调用前收敛。
      approvedSourceConfig()
      // 连接期间调用方可能已经取消；不要在已中止的信号上发起请求。
      if (input.signal.aborted) {
        outcome = 'cancelled'
        throw new AppError('AGENT_RUN_CANCELLED', {})
      }
      const controller = new AbortController()
      const signal = AbortSignal.any([input.signal, controller.signal])
      const invocation = client.callTool(toolName, args, callOptions(source, input, signal))
      // 超时先于客户端响应时，调用本身仍可能在后台拒绝；先挂上处理器避免未处理拒绝。
      invocation.catch(() => undefined)
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort(new Error('MCP_CALL_TIMEOUT'))
          reject(new AppError('TOOL_TIMEOUT', {}))
        }, input.timeoutMs)
      })
      try {
        const result = await Promise.race([invocation, timeout])
        outcome = result.isError ? 'tool_error' : 'completed'
        return result
      } catch (error) {
        // SDK 会把调用方 abort 也包装成 RequestTimeout(-32001)；必须先看调用方信号。
        // timedOut 只由服务自己的计时器置位，超时后到达的取消不能改写已判定的超时。
        if (input.signal.aborted && !timedOut) {
          outcome = 'cancelled'
          throw new AppError('AGENT_RUN_CANCELLED', {})
        }
        if (
          timedOut ||
          isRequestTimeoutError(error) ||
          (error instanceof AppError && error.code === 'TOOL_TIMEOUT')
        ) {
          if (!controller.signal.aborted) controller.abort(new Error('MCP_CALL_TIMEOUT'))
          discardClient(serverId)
          outcome = 'timeout'
          throw new AppError('TOOL_TIMEOUT', {})
        }
        if (error instanceof AppError) {
          outcome = failureOutcome(error)
          throw error
        }
        discardClient(serverId)
        outcome = 'unavailable'
        logger?.warn('tool.call.failed', {
          serverId,
          toolName,
          code: outcome,
          cause: redactedCause(error, secrets)
        })
        throw new AppError('TOOL_SOURCE_UNAVAILABLE', { serverId })
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    } catch (error) {
      if (outcome === 'error') outcome = failureOutcome(error)
      throw error
    } finally {
      appendCallAudit({
        serverId: auditServerId,
        toolName: auditToolName,
        modelName,
        definitionId,
        startedAt,
        outcome,
        requestId,
        traceId
      })
    }
  }

  async function close(): Promise<void> {
    const pending = [...pool.values()]
    pool.clear()
    discovered.clear()
    await Promise.allSettled([...builtins.values()].map((source) => source.client.close()))
    await Promise.all(
      pending.map((entry) => entry.client.then((client) => client.close()).catch(() => undefined))
    )
  }

  return {
    isBuiltin: (id) => builtins.has(id),
    sync,
    syncAll,
    syncStored,
    listSources: () => listSources(db),
    listApproved,
    listDefinitions,
    listRemoteTools,
    approve,
    call,
    close
  }
}
