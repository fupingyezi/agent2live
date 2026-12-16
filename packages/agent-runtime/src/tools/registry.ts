import { hashCanonical, type PermissionCapability } from '@agent2live/contracts'
import { AgentRuntimeError, type ToolScope } from '../contracts'
import {
  toolInternalsOf,
  type ToolApproval,
  type ToolContext,
  type ToolExecute,
  type ToolHandle,
  type ToolHook,
  type ToolProof,
  type ToolSideEffect,
  type ToolSpecification,
  toolSpecOf
} from './definition'

export type ExecuteOutcome =
  | { ok: true; output: unknown; outputHash: string }
  | { ok: false; code: string; detail?: string; unknownOutcome?: boolean }

export interface PrepareInput {
  toolId: string
  version: string
  argumentsJson: string
  allowedTools: readonly string[]
}

export interface PreparedToolCall {
  readonly toolId: string
  readonly toolVersion: string
  readonly sideEffect: ToolSideEffect
  readonly approval: ToolApproval
  readonly capabilities?: readonly PermissionCapability[]
  readonly proof: ToolProof
  readonly scope: ToolScope | undefined
  readonly parsedInput: unknown
  readonly inputHash: string
  readonly schemaHash: string
}

export type PrepareOutcome =
  | { ok: true; call: PreparedToolCall }
  | { ok: false; code: string; detail?: string }

interface RegisteredTool {
  spec: ToolSpecification<unknown, unknown>
  execute: ToolExecute<unknown, unknown>
}

export interface ToolRegistry {
  register(handle: ToolHandle): void
  attachHostHooks(hook: ToolHook): void
  resolve(toolId: string, version?: string): ToolSpecification<unknown, unknown> | null
  listFor(allowedTools: readonly string[]): ToolSpecification<unknown, unknown>[]
  prepare(input: PrepareInput): PrepareOutcome
  executePrepared(call: PreparedToolCall, context: ToolContext): Promise<ExecuteOutcome>
}

/** 哈希要求值可规范化为 JSON；无法规范化时返回 null，由调用方映射为契约错误。 */
function canonicalHashOrNull(value: unknown): string | null {
  try {
    return hashCanonical(value)
  } catch {
    return null
  }
}

export function createToolRegistry(hostHooks: readonly ToolHook[] = []): ToolRegistry {
  const tools = new Map<string, RegisteredTool>()
  const prepared = new WeakMap<PreparedToolCall, RegisteredTool>()
  const hooks: ToolHook[] = [...hostHooks]
  const key = (id: string, version: string): string => `${id}@${version}`

  const byId = (toolId: string, version?: string): RegisteredTool | null => {
    if (version !== undefined) return tools.get(key(toolId, version)) ?? null
    for (const tool of tools.values()) {
      if (tool.spec.id === toolId) return tool
    }
    return null
  }

  return {
    register(handle) {
      const internals = toolInternalsOf(handle)
      if (!internals) throw new AgentRuntimeError('TOOL_HANDLE_INVALID')
      const k = key(internals.spec.id, internals.spec.version)
      if (tools.has(k)) throw new AgentRuntimeError('TOOL_DUPLICATE', { tool: k })
      tools.set(k, internals)
    },
    attachHostHooks(hook) {
      hooks.push(hook)
    },
    resolve(toolId, version) {
      return byId(toolId, version)?.spec ?? null
    },
    listFor(allowedTools) {
      return allowedTools
        .map((toolId) => byId(toolId)?.spec ?? null)
        .filter((spec): spec is ToolSpecification<unknown, unknown> => spec !== null)
    },
    prepare(input) {
      const tool = byId(input.toolId, input.version)
      if (!tool) return { ok: false, code: 'TOOL_NOT_FOUND' }
      if (!input.allowedTools.includes(input.toolId)) {
        return { ok: false, code: 'AGENT_TOOL_NOT_ALLOWED' }
      }
      let parsedInput: unknown
      try {
        parsedInput = JSON.parse(input.argumentsJson)
      } catch {
        return { ok: false, code: 'TOOL_INPUT_INVALID', detail: 'arguments are not JSON' }
      }
      const validated = tool.spec.inputSchema.safeParse(parsedInput)
      if (!validated.success) {
        return { ok: false, code: 'TOOL_INPUT_INVALID', detail: validated.error.message.slice(0, 500) }
      }
      const inputHash = canonicalHashOrNull(validated.data)
      if (inputHash === null) {
        return { ok: false, code: 'TOOL_INPUT_INVALID', detail: 'arguments are not canonicalizable' }
      }
      const call: PreparedToolCall = Object.freeze({
        toolId: tool.spec.id,
        toolVersion: tool.spec.version,
        sideEffect: tool.spec.sideEffect,
        approval: tool.spec.approval,
        capabilities: tool.spec.capabilities ?? [],
        proof: tool.spec.proof ?? 'none',
        scope: tool.spec.scope,
        parsedInput: validated.data,
        inputHash,
        schemaHash: hashCanonical({
          toolId: tool.spec.id,
          toolVersion: tool.spec.version,
          parameters: toolSpecOf(tool.spec).parametersJson
        })
      })
      prepared.set(call, tool)
      return { ok: true, call }
    },
    async executePrepared(call, context) {
      const tool = prepared.get(call)
      if (!tool) return { ok: false, code: 'TOOL_PREPARED_INVALID' }
      const controller = new AbortController()
      const signal = AbortSignal.any([context.signal, controller.signal])
      const toolContext: ToolContext = { ...context, signal }
      const uncertain = tool.spec.sideEffect === 'workspace-write' || tool.spec.sideEffect === 'external'
      const timeoutOutcome = (): ExecuteOutcome =>
        uncertain
          ? { ok: false, code: 'TOOL_TIMEOUT', unknownOutcome: true }
          : { ok: false, code: 'TOOL_TIMEOUT' }
      let timer: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      const timeout = new Promise<ExecuteOutcome>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort(new Error('TOOL_TIMEOUT'))
          resolve(timeoutOutcome())
        }, tool.spec.timeoutMs)
      })
      const execution = async (): Promise<ExecuteOutcome> => {
        try {
          for (const hook of hooks) {
            if (timedOut) return timeoutOutcome()
            await hook.onPreExecute?.(
              { toolId: tool.spec.id, version: tool.spec.version, input: call.parsedInput },
              toolContext
            )
          }
        } catch {
          return { ok: false, code: 'TOOL_EXECUTION_BLOCKED' }
        }
        if (timedOut) return timeoutOutcome()
        let output: unknown
        try {
          output = await tool.execute(call.parsedInput, toolContext)
        } catch (error) {
          if (timedOut) return timeoutOutcome()
          if (error instanceof AgentRuntimeError) {
            // 工具自身（如外部来源）报超时时，副作用可能已经发生；与 registry 计时器超时同等处理。
            if (error.code === 'TOOL_TIMEOUT' && uncertain) return timeoutOutcome()
            return { ok: false, code: error.code }
          }
          return { ok: false, code: 'TOOL_EXECUTION_BLOCKED' }
        }
        if (timedOut) return timeoutOutcome()
        const validatedOutput = tool.spec.outputSchema.safeParse(output)
        if (!validatedOutput.success) {
          return {
            ok: false,
            code: 'TOOL_OUTPUT_INVALID',
            detail: validatedOutput.error.message.slice(0, 500)
          }
        }
        let serialized: string | null = null
        try {
          const json = JSON.stringify(validatedOutput.data)
          if (typeof json === 'string') serialized = json
        } catch {
          serialized = null
        }
        if (serialized === null) {
          return { ok: false, code: 'TOOL_OUTPUT_INVALID', detail: 'output is not JSON-serializable' }
        }
        if (Buffer.byteLength(serialized, 'utf8') > tool.spec.maxOutputBytes) {
          return { ok: false, code: 'TOOL_OUTPUT_INVALID', detail: 'output exceeds maxOutputBytes' }
        }
        try {
          for (const hook of hooks) {
            if (timedOut) return timeoutOutcome()
            await hook.onPostExecute?.(
              { toolId: tool.spec.id, version: tool.spec.version, output: validatedOutput.data },
              toolContext
            )
          }
        } catch {
          return { ok: false, code: 'TOOL_EXECUTION_BLOCKED' }
        }
        const outputHash = canonicalHashOrNull(validatedOutput.data)
        if (outputHash === null) {
          return { ok: false, code: 'TOOL_OUTPUT_INVALID', detail: 'output is not canonicalizable' }
        }
        return { ok: true, output: validatedOutput.data, outputHash }
      }
      try {
        return await Promise.race([execution(), timeout])
      } catch {
        return timedOut ? timeoutOutcome() : { ok: false, code: 'TOOL_EXECUTION_BLOCKED' }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }
}
