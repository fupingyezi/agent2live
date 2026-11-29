import { z } from 'zod'
import { hashCanonical, MCP_TOOL_NAME, newId } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  defineTool,
  type ArtifactStore,
  type Clock,
  type ToolHandle
} from '@agent2live/agent-runtime'
import { AppError } from '../errors'
import type { AuditService } from '../services/audit'
import type { McpToolCallResult, McpToolDescriptor } from './client'
import { convertMcpInputSchema, type ConvertedMcpInputSchema } from './json-schema'
import type { ToolDefinitionRecord, ToolSourceService } from './tool-source'

export const MCP_TOOL_VERSION = '1.0.0'

/** 单次外部调用的本地上限；工具来源自身的超时由调用服务再次收敛。 */
export const MCP_TOOL_TIMEOUT_MS = 30_000

/** 内联输出上限；超过后只返回 artifact 引用与摘要，不截断 JSON。 */
export const MCP_TOOL_MAX_OUTPUT_BYTES = 32_768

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
  sourceId: string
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
  toolSource: Pick<ToolSourceService, 'listApproved' | 'listRemoteTools' | 'call'>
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
      metadata: { sourceId: skip.sourceId, reason: skip.reason }
    })
  } catch {
    // 审计不可用不能阻断其余工具注册；跳过原因仍通过返回值暴露给调用方。
  }
}

function createHandle(input: {
  definition: ToolDefinitionRecord
  description: string
  converted: ConvertedMcpInputSchema
  toolSource: Pick<ToolSourceService, 'call'>
  clock: Clock
  artifacts?: ArtifactStore
}): ToolHandle {
  const { definition, description, converted, toolSource, clock, artifacts } = input
  return defineTool(
    {
      id: definition.modelName,
      version: MCP_TOOL_VERSION,
      description,
      inputSchema: converted.schema,
      outputSchema: z.unknown(),
      parametersJson: converted.parametersJson,
      sideEffect: 'external',
      approval: 'policy',
      proof: 'none',
      timeoutMs: MCP_TOOL_TIMEOUT_MS,
      maxOutputBytes: MCP_TOOL_MAX_OUTPUT_BYTES,
      concurrency: 'exclusive'
    },
    async (args, context) => {
      let outcome: McpToolCallResult
      try {
        outcome = await toolSource.call(definition.sourceId, definition.toolName, args, {
          signal: context.signal,
          timeoutMs: MCP_TOOL_TIMEOUT_MS
        })
      } catch (error) {
        throw asRuntimeError(error)
      }
      if (outcome.isError) {
        throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', {
          reason: 'external_tool_error',
          tool: definition.modelName
        })
      }
      const retrievedAt = clock.now()
      const contentCount = countContent(outcome.content)
      const payload = {
        tool: definition.modelName,
        trust: EXTERNAL_TRUST,
        retrievedAt,
        data: outcome.content
      }
      let serialized: string
      try {
        const json = JSON.stringify(payload)
        if (typeof json !== 'string') throw new Error('payload is not JSON')
        serialized = json
      } catch {
        throw new AgentRuntimeError('TOOL_OUTPUT_INVALID', { reason: 'output_not_json' })
      }
      const bytes = Buffer.byteLength(serialized, 'utf8')
      if (bytes <= MCP_TOOL_MAX_OUTPUT_BYTES) return payload
      if (!artifacts) {
        throw new AgentRuntimeError('TOOL_OUTPUT_INVALID', {
          reason: 'artifact_store_unavailable',
          bytes
        })
      }
      let artifactId: string
      try {
        const stored = await artifacts.put({
          runId: context.runId,
          kind: 'staging',
          mediaType: ARTIFACT_MEDIA_TYPE,
          bytes: Buffer.from(serialized, 'utf8'),
          meta: { tool: definition.modelName, contentCount }
        })
        artifactId = stored.artifactId
      } catch {
        throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', { reason: 'artifact_store_failed' })
      }
      return {
        tool: definition.modelName,
        trust: EXTERNAL_TRUST,
        retrievedAt,
        truncated: true,
        artifactId,
        summary: { bytes, contentCount }
      }
    }
  )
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
      sourceId: definition.sourceId,
      toolName: definition.toolName,
      modelName: definition.modelName,
      reason
    }
    result.skipped.push(skip)
    appendSkipAudit(audit, skip)
  }

  const seen = new Set<string>()
  const bySource = new Map<string, ToolDefinitionRecord[]>()
  for (const definition of toolSource.listApproved()) {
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
    const group = bySource.get(definition.sourceId)
    if (group) group.push(definition)
    else bySource.set(definition.sourceId, [definition])
  }

  for (const [sourceId, definitions] of bySource) {
    let remoteTools: McpToolDescriptor[]
    try {
      remoteTools = await toolSource.listRemoteTools(sourceId)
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
      let remoteHash: string
      try {
        remoteHash = hashCanonical(descriptor.inputSchema)
      } catch {
        recordSkip(definition, 'remote_schema_mismatch')
        continue
      }
      if (remoteHash !== definition.schemaHash || remoteHash !== definition.approvedSchemaHash) {
        recordSkip(definition, 'remote_schema_mismatch')
        continue
      }
      const converted = convertMcpInputSchema(descriptor.inputSchema)
      if (!converted.ok) {
        recordSkip(definition, 'schema_unsupported')
        continue
      }
      registry.register(
        createHandle({
          definition,
          description: typeof descriptor.description === 'string' ? descriptor.description : '',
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
