import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../contracts'
import {
  toolInternalsOf,
  type ToolContext,
  type ToolExecute,
  type ToolHandle,
  type ToolHook,
  type ToolSpecification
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

export function createToolRegistry(): ToolRegistry {
  const tools = new Map<string, RegisteredTool>()
  const prepared = new WeakMap<PreparedToolCall, RegisteredTool>()
  const hooks: ToolHook[] = []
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
      const call: PreparedToolCall = Object.freeze({
        toolId: tool.spec.id,
        toolVersion: tool.spec.version,
        parsedInput: validated.data,
        inputHash: hashCanonical(validated.data),
        schemaHash: hashCanonical({
          toolId: tool.spec.id,
          toolVersion: tool.spec.version,
          parameters: tool.spec.parametersJson ?? null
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
      try {
        for (const hook of hooks) {
          await hook.onPreExecute?.(
            { toolId: tool.spec.id, version: tool.spec.version, input: call.parsedInput },
            toolContext
          )
        }
      } catch {
        return { ok: false, code: 'TOOL_EXECUTION_BLOCKED' }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort(new Error('TOOL_TIMEOUT'))
          reject(new Error('TOOL_TIMEOUT'))
        }, tool.spec.timeoutMs)
      })
      let output: unknown
      try {
        output = await Promise.race([tool.execute(call.parsedInput, toolContext), timeout])
      } catch (error) {
        if (error instanceof AgentRuntimeError) return { ok: false, code: error.code }
        if (timedOut) {
          const uncertain = tool.spec.sideEffect === 'workspace-write' || tool.spec.sideEffect === 'external'
          return { ok: false, code: 'TOOL_TIMEOUT', ...(uncertain ? { unknownOutcome: true } : {}) }
        }
        return { ok: false, code: 'TOOL_EXECUTION_BLOCKED' }
      } finally {
        if (timer) clearTimeout(timer)
      }
      const validatedOutput = tool.spec.outputSchema.safeParse(output)
      if (!validatedOutput.success) {
        return { ok: false, code: 'TOOL_OUTPUT_INVALID', detail: validatedOutput.error.message.slice(0, 500) }
      }
      const serialized = JSON.stringify(validatedOutput.data)
      if (Buffer.byteLength(serialized, 'utf8') > tool.spec.maxOutputBytes) {
        return { ok: false, code: 'TOOL_OUTPUT_INVALID', detail: 'output exceeds maxOutputBytes' }
      }
      try {
        for (const hook of hooks) {
          await hook.onPostExecute?.(
            { toolId: tool.spec.id, version: tool.spec.version, output: validatedOutput.data },
            toolContext
          )
        }
      } catch {
        return { ok: false, code: 'TOOL_EXECUTION_BLOCKED' }
      }
      return { ok: true, output: validatedOutput.data, outputHash: hashCanonical(validatedOutput.data) }
    }
  }
}
