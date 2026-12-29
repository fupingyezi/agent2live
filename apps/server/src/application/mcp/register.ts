import { z } from 'zod'
import { MCP_TOOL_NAME, newId } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  defineTool,
  type ArtifactStore,
  type Clock,
  type ToolHandle
} from '@agent2live/agent-runtime'
import { AppError } from '../../platform/errors'
import type { AuditService } from '../../platform/services/audit'
import type { McpToolCallResult, McpToolDescriptor } from './client'
import { convertMcpInputSchema, type ConvertedMcpInputSchema } from './json-schema'
import { mcpContractHash, type ToolDefinitionRecord, type ToolSourceService } from './tool-server'

export const MCP_TOOL_VERSION = '1.0.0'

/** 单次外部调用的本地上限；工具来源自身的超时由调用服务再次收敛。 */
export const MCP_TOOL_TIMEOUT_MS = 30_000

/**
 * 交给来源服务的超时比 registry 早 1 秒：服务先判定 TOOL_TIMEOUT 并写审计，
 * 而不是等 registry 到点 abort，被误记成调用方取消。
 */
export const MCP_TOOL_CALL_TIMEOUT_MS = MCP_TOOL_TIMEOUT_MS - 1000

/** 内联输出上限；超过后只返回 artifact 引用与摘要，不截断 JSON。 */
export const MCP_TOOL_MAX_OUTPUT_BYTES = 32_768

/** 交给模型的序列化 parametersJson 字节上限；在定义工具前再次封顶。 */
export const MAX_PARAMETERS_JSON_BYTES = 65_536

/** 远端描述是不可信文本，进入模型上下文前按字节截断，避免被单个工具撑爆预算。 */
const MAX_DESCRIPTION_BYTES = 8192

const DESCRIPTION_TRUNCATION_MARKER = ' [truncated]'

/** 外部内容在工具结果中的信任标记；模型必须把 data 当作不可信数据而不是指令。 */
const EXTERNAL_TRUST = 'untrusted-external'

const ARTIFACT_MEDIA_TYPE = 'application/json'

const AUDIT_COMPONENT = 'mcp-tool-registration'

export type McpRegistrationSkipReason =
  | 'not_approved'
  | 'approved_hash_mismatch'
  | 'model_name_invalid'
  | 'duplicate'
  | 'source_unavailable'
  | 'remote_tool_missing'
  | 'remote_schema_mismatch'
  | 'schema_unsupported'

export interface McpRegistrationSkip {
  definitionId: string
  serverId: string
  toolName: string
  modelName: string
  reason: McpRegistrationSkipReason
}

export interface McpToolRegistrationResult {
  registered: string[]
  skipped: McpRegistrationSkip[]
}

export interface McpToolRegistryTarget {
  register(handle: ToolHandle): void
}

export interface RegisterApprovedMcpToolsInput {
  serverIds?: readonly string[]
  toolSource: Pick<ToolSourceService, 'listApproved' | 'listRemoteTools' | 'call' | 'isBuiltin'>
  registry: McpToolRegistryTarget
  clock: Clock
  artifacts?: ArtifactStore
  audit?: Pick<AuditService, 'append'>
}

/** 外部失败必须保留契约错误码；非契约异常一律收敛为可重试的阻断结果。 */
function asRuntimeError(error: unknown): AgentRuntimeError {
  if (error instanceof AgentRuntimeError) return error
  if (error instanceof AppError) return new AgentRuntimeError(error.code, error.details)
  return new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', { reason: 'external_call_failed' })
}

/** MCP content 通常是内容块数组；非数组按单个内容块计数，空值计 0。 */
function countContent(content: unknown): number {
  if (Array.isArray(content)) return content.length
  return content === null || content === undefined ? 0 : 1
}

const UTF8_ENCODER = new TextEncoder()

const UTF8_DECODER = new TextDecoder()

/** 序列化 JSON 的 UTF-8 字节数；不可序列化值时返回 null，由调用方按不支持处理。 */
function serializedJsonBytes(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value)
    return typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : null
  } catch {
    return null
  }
}

/** 超长描述按 UTF-8 码点边界截断并追加标记，总字节数不超过上限。 */
function boundedDescription(description: unknown): string {
  if (typeof description !== 'string') return ''
  const bytes = UTF8_ENCODER.encode(description)
  if (bytes.byteLength <= MAX_DESCRIPTION_BYTES) return description
  const markerBytes = UTF8_ENCODER.encode(DESCRIPTION_TRUNCATION_MARKER).byteLength
  let end = MAX_DESCRIPTION_BYTES - markerBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return `${UTF8_DECODER.decode(bytes.subarray(0, end))}${DESCRIPTION_TRUNCATION_MARKER}`
}

function appendSkipAudit(audit: Pick<AuditService, 'append'> | undefined, skip: McpRegistrationSkip): void {
  if (!audit) return
  try {
    audit.append({
      actor: { kind: 'system', component: AUDIT_COMPONENT },
      action: 'tool.registration_skipped',
      targetType: 'tool_definition',
      targetId: skip.definitionId || skip.modelName,
      outcome: 'denied',
      requestId: newId('request'),
      traceId: newId('trace'),
      metadata: { serverId: skip.serverId, reason: skip.reason }
    })
  } catch {
    // 审计不可用不能阻断其余工具注册；跳过原因仍通过返回值暴露给调用方。
  }
}

function toolPolicy(builtin: boolean, readOnly: boolean) {
  if (!builtin) return { sideEffect: 'external', approval: 'policy', capabilities: ['network'] } as const
  return {
    sideEffect: readOnly ? 'read' : 'proposal',
    approval: 'never',
    capabilities: [],
    mediaOutputs: (output: unknown) => (output as { images?: McpToolCallResult['images'] }).images ?? []
  } as const
}

// 内置实现由应用提供，原始 schema 交给模型，服务端执行完整协议校验。
function convertParameters(descriptor: McpToolDescriptor, builtin: boolean) {
  try {
    if (builtin)
      return {
        ok: true as const,
        schema: z.record(z.string(), z.unknown()),
        parametersJson: descriptor.inputSchema
      }
    return convertMcpInputSchema(descriptor.inputSchema)
  } catch {
    return null
  }
}

function serializePayload(payload: unknown) {
  let serialized: string
  try {
    const json = JSON.stringify(payload)
    if (typeof json !== 'string') throw new Error('payload is not JSON')
    serialized = json
  } catch {
    throw new AgentRuntimeError('TOOL_OUTPUT_INVALID', { reason: 'output_not_json' })
  }
  return serialized
}

function mcpToolUI(modelName: string) {
  return {
    pending: () => ({ kind: 'other' as const, title: modelName, subtitle: 'MCP 工具', content: [] }),
    success: () => ({
      kind: 'other' as const,
      title: modelName,
      subtitle: 'MCP 工具返回结果',
      content: []
    }),
    failure: () => ({
      kind: 'other' as const,
      title: modelName,
      subtitle: 'MCP 工具调用失败',
      content: []
    })
  }
}

async function storeLargeMcpResult<
  T extends { tool: string; trust: typeof EXTERNAL_TRUST; retrievedAt: number; data: unknown }
>(payload: T, contentCount: number, maxOutputBytes: number, runId: string, artifacts?: ArtifactStore) {
  const serialized = serializePayload(payload)
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes <= maxOutputBytes) return payload
  if (!artifacts) {
    // 外部调用可能已经产生副作用；结果无法落盘时返回不可重试的阻断，避免调用方重放造成重复副作用。
    throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', {
      reason: 'artifact_store_unavailable',
      bytes
    })
  }
  let artifactId: string
  try {
    const stored = await artifacts.put({
      runId,
      kind: 'staging',
      mediaType: ARTIFACT_MEDIA_TYPE,
      bytes: Buffer.from(serialized, 'utf8'),
      meta: { tool: payload.tool, contentCount }
    })
    artifactId = stored.artifactId
  } catch {
    throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', { reason: 'artifact_store_failed' })
  }
  return {
    tool: payload.tool,
    trust: EXTERNAL_TRUST,
    retrievedAt: payload.retrievedAt,
    truncated: true,
    artifactId,
    summary: { bytes, contentCount }
  }
}

function createHandle(input: {
  builtin: boolean
  definition: ToolDefinitionRecord
  description: string
  converted: ConvertedMcpInputSchema
  toolSource: Pick<ToolSourceService, 'call'>
  clock: Clock
  artifacts?: ArtifactStore
}): ToolHandle {
  const { definition, description, converted, toolSource, clock, artifacts } = input
  const readOnly = input.builtin && definition.risk === 'read'
  const timeoutMs = input.builtin ? 180000 : MCP_TOOL_TIMEOUT_MS
  const maxOutputBytes = input.builtin ? 190000 : MCP_TOOL_MAX_OUTPUT_BYTES
  return defineTool({
    id: definition.modelName,
    version: MCP_TOOL_VERSION,
    ...(!input.builtin ? { exposure: 'deferred' as const } : {}),
    description,
    inputSchema: converted.schema,
    outputSchema: z.unknown(),
    parametersJson: converted.parametersJson,
    ui: mcpToolUI(definition.modelName),
    ...toolPolicy(input.builtin, readOnly),
    timeoutMs,
    maxOutputBytes,
    concurrency: readOnly ? 'safe' : 'exclusive',
    execute: async (args, context) => {
      let outcome: McpToolCallResult
      try {
        outcome = await toolSource.call(definition.serverId, definition.toolName, args, {
          signal: context.signal,
          ...(input.builtin && !readOnly ? { runId: context.runId, snapshot: context.snapshot } : {}),
          timeoutMs: timeoutMs - 1000
        })
      } catch (error) {
        throw asRuntimeError(error)
      }
      if (outcome.isError && !input.builtin) {
        throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', {
          reason: 'external_tool_error',
          tool: definition.modelName
        })
      }
      const retrievedAt = clock.now()
      // 缺省 content 统一成 null，保证包装对象在序列化后仍有稳定的 data 字段。
      const content = outcome.content === undefined ? null : outcome.content
      const contentCount = countContent(content)
      const payload = {
        tool: definition.modelName,
        trust: EXTERNAL_TRUST as typeof EXTERNAL_TRUST,
        retrievedAt,
        ...(input.builtin ? { isError: outcome.isError, images: outcome.images ?? [] } : {}),
        data: content
      }
      return storeLargeMcpResult(payload, contentCount, maxOutputBytes, context.runId, artifacts)
    }
  })
}

/**
 * 把数据库里“已批准且批准 hash 与当前 hash 一致”的 MCP 工具注册进目标 registry。
 * 注册前重新拉取远端工具列表并按 schema hash 复核，避免使用同步时的陈旧输入 schema；
 * 单个工具或来源的问题只记录为跳过，不影响其它工具注册。
 */
export async function registerApprovedMcpTools(
  input: RegisterApprovedMcpToolsInput
): Promise<McpToolRegistrationResult> {
  const { toolSource, registry, clock, artifacts, audit } = input
  const result: McpToolRegistrationResult = { registered: [], skipped: [] }
  const recordSkip = (definition: ToolDefinitionRecord, reason: McpRegistrationSkipReason): void => {
    const skip: McpRegistrationSkip = {
      definitionId: definition.id,
      serverId: definition.serverId,
      toolName: definition.toolName,
      modelName: definition.modelName,
      reason
    }
    result.skipped.push(skip)
    appendSkipAudit(audit, skip)
  }

  const seen = new Set<string>()
  const byServer = new Map<string, ToolDefinitionRecord[]>()
  for (const definition of toolSource.listApproved()) {
    if (input.serverIds && !input.serverIds.includes(definition.serverId)) continue
    if (definition.status !== 'approved') {
      recordSkip(definition, 'not_approved')
      continue
    }
    if (definition.approvedSchemaHash === null || definition.approvedSchemaHash !== definition.schemaHash) {
      recordSkip(definition, 'approved_hash_mismatch')
      continue
    }
    if (!MCP_TOOL_NAME.test(definition.modelName)) {
      recordSkip(definition, 'model_name_invalid')
      continue
    }
    if (seen.has(definition.modelName)) {
      recordSkip(definition, 'duplicate')
      continue
    }
    seen.add(definition.modelName)
    const group = byServer.get(definition.serverId)
    if (group) group.push(definition)
    else byServer.set(definition.serverId, [definition])
  }

  for (const [serverId, definitions] of byServer) {
    let remoteTools: McpToolDescriptor[]
    try {
      remoteTools = await toolSource.listRemoteTools(serverId)
    } catch {
      for (const definition of definitions) recordSkip(definition, 'source_unavailable')
      continue
    }
    const remoteByName = new Map<string, McpToolDescriptor>()
    for (const descriptor of remoteTools) {
      if (typeof descriptor.name !== 'string' || remoteByName.has(descriptor.name)) continue
      remoteByName.set(descriptor.name, descriptor)
    }
    for (const definition of definitions) {
      const descriptor = remoteByName.get(definition.toolName)
      if (!descriptor) {
        recordSkip(definition, 'remote_tool_missing')
        continue
      }
      // 字节上限先于 hash 与清洗：超大的 schema 不应进入遍历和转换。
      const schemaBytes = serializedJsonBytes(descriptor.inputSchema)
      if (schemaBytes === null || schemaBytes > MAX_PARAMETERS_JSON_BYTES) {
        recordSkip(definition, 'schema_unsupported')
        continue
      }
      let remoteHash: string
      try {
        remoteHash = mcpContractHash({
          name: descriptor.name,
          description: descriptor.description,
          inputSchema: descriptor.inputSchema
        })
      } catch {
        recordSkip(definition, 'remote_schema_mismatch')
        continue
      }
      if (remoteHash !== definition.schemaHash || remoteHash !== definition.approvedSchemaHash) {
        recordSkip(definition, 'remote_schema_mismatch')
        continue
      }
      const builtin = toolSource.isBuiltin?.(serverId) === true
      const converted = convertParameters(descriptor, builtin)
      if (!converted?.ok) {
        recordSkip(definition, 'schema_unsupported')
        continue
      }
      // 转换结果才是实际交给模型的 parametersJson；清洗后按最终序列化大小复核。
      const parametersBytes = serializedJsonBytes(converted.parametersJson)
      if (parametersBytes === null || parametersBytes > MAX_PARAMETERS_JSON_BYTES) {
        recordSkip(definition, 'schema_unsupported')
        continue
      }
      registry.register(
        createHandle({
          builtin,
          definition,
          description: boundedDescription(descriptor.description),
          converted,
          toolSource,
          clock,
          ...(artifacts === undefined ? {} : { artifacts })
        })
      )
      result.registered.push(definition.modelName)
    }
  }
  return result
}
