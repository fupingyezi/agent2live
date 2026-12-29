import { safeToolView, type OperationPresentation } from '../operations/presentation'
import { hashCanonical, type PermissionCapability } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type ToolScope } from '../policy/types'
import {
  toolInternalsOf,
  type ToolApproval,
  type ToolContext,
  type ToolExecute,
  type ToolGuard,
  type ToolHandle,
  type ToolHook,
  type ToolHookCall,
  type ToolHookOutcome,
  type ToolHookResult,
  type ToolSideEffect,
  type ToolSpecification,
  toolSpecOf
} from './definition'
import {
  normalizeAdditionalContexts,
  normalizeToolError,
  summarizeToolFailure,
  type ToolErrorNormalizer
} from './errors'

export type ExecuteOutcome =
  | {
      ok: true
      output: unknown
      outputHash: string
      additionalContexts?: string[]
      view?: OperationPresentation
    }
  | {
      ok: false
      code: string
      detail?: string
      diagnostics?: Record<string, unknown>
      unknownOutcome?: boolean
      additionalContexts?: string[]
    }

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
  readonly requiresApproval?: boolean
  readonly capabilities?: readonly PermissionCapability[]
  readonly scope: ToolScope | undefined
  readonly parsedInput: unknown
  readonly inputHash: string
  readonly schemaHash: string
}

export type PrepareOutcome =
  | { ok: true; call: PreparedToolCall }
  | { ok: false; code: string; detail?: string }

export interface ToolRegistryOptions {
  isEnabled?: (id: string) => boolean
  unavailableIds?: ReadonlySet<string>
  readonly toolGuards?: readonly ToolGuard[]
  readonly normalizeError?: ToolErrorNormalizer
}

interface RegisteredTool {
  spec: ToolSpecification<unknown, unknown>
  execute: ToolExecute<unknown, unknown>
}

interface ToolPipeline {
  readonly hooks: readonly ToolHook[]
  readonly guards: readonly ToolGuard[]
  readonly normalizeError?: ToolErrorNormalizer
}

interface ExecutionControls {
  timedOut(): boolean
  timeoutOutcome(): ExecuteOutcome
}

export interface ToolRegistry {
  register(handle: ToolHandle): void
  attachHostHooks(hook: ToolHook): void
  attachHostGuards(guard: ToolGuard): void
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

function validateSerializedOutput(
  value: unknown,
  maxBytes: number
): { ok: true } | { ok: false; detail: string } {
  let serialized: string | null = null
  try {
    const json = JSON.stringify(value)
    if (typeof json === 'string') serialized = json
  } catch {
    serialized = null
  }
  if (serialized === null) return { ok: false, detail: 'output is not JSON-serializable' }
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    return { ok: false, detail: 'output exceeds maxOutputBytes' }
  }
  return { ok: true }
}

function hookOutcomeOf(outcome: ExecuteOutcome): ToolHookOutcome {
  if (outcome.ok) return { ok: true, output: outcome.output }
  return { ok: false, code: outcome.code, detail: outcome.detail ?? null }
}

function pipelineFailure(
  pipeline: ToolPipeline,
  error: unknown,
  fallbackReason?: string
): Extract<ExecuteOutcome, { ok: false }> {
  const normalized = normalizeToolError(error, pipeline.normalizeError, fallbackReason)
  return { ok: false, ...summarizeToolFailure(normalized) }
}

function outputInvalid(detail: string): Extract<ExecuteOutcome, { ok: false }> {
  return { ok: false, code: 'TOOL_OUTPUT_INVALID', detail }
}

function withAdditionalContexts(outcome: ExecuteOutcome, contexts: readonly string[]): ExecuteOutcome {
  const normalized = normalizeAdditionalContexts(contexts)
  return normalized === undefined ? outcome : { ...outcome, additionalContexts: normalized }
}

function successView(spec: ToolSpecification<unknown, unknown>, input: unknown, output: unknown) {
  if (spec.ui.success) return safeToolView(() => spec.ui.success!(input, output))
  if (!spec.mediaOutputs) return undefined
  return safeToolView(() => {
    const view = spec.ui.pending(input)
    const media = spec.mediaOutputs!(output).slice(0, 16)
    return {
      ...view,
      content: [
        ...view.content,
        ...media.map((item) => ({
          type: 'image' as const,
          assetId: item.assetId,
          mimeType: item.mimeType,
          filename: item.label ?? null
        }))
      ]
    }
  })
}

function processRawOutput(
  spec: ToolSpecification<unknown, unknown>,
  rawOutput: unknown,
  parsedInput: unknown,
  fail: (error: unknown, fallbackReason?: string) => ExecuteOutcome
): ExecuteOutcome {
  const validated = spec.outputSchema.safeParse(rawOutput)
  if (!validated.success) return outputInvalid(validated.error.message.slice(0, 500))
  let projected: unknown
  try {
    projected = spec.projectContent === undefined ? validated.data : spec.projectContent(validated.data)
  } catch (error) {
    return fail(error, 'project_failed')
  }
  const serialized = validateSerializedOutput(projected, spec.maxOutputBytes)
  if (!serialized.ok) return outputInvalid(serialized.detail)
  const view = successView(spec, parsedInput, validated.data)
  return { ok: true, output: projected, outputHash: '', ...(view ? { view } : {}) }
}

function prepareCall(tool: RegisteredTool, parsedInput: unknown, inputHash: string): PreparedToolCall {
  return Object.freeze({
    toolId: tool.spec.id,
    toolVersion: tool.spec.version,
    sideEffect: tool.spec.sideEffect,
    approval: tool.spec.approval,
    ...(tool.spec.requiresApproval ? { requiresApproval: true } : {}),
    capabilities: tool.spec.capabilities ?? [],
    scope: tool.spec.scope,
    parsedInput,
    inputHash,
    schemaHash: hashCanonical({
      toolId: tool.spec.id,
      toolVersion: tool.spec.version,
      parameters: toolSpecOf(tool.spec).parametersJson
    })
  })
}

async function runPreHooks(
  pipeline: ToolPipeline,
  call: ToolHookCall,
  context: ToolContext,
  controls: ExecutionControls
): Promise<ExecuteOutcome | null> {
  for (const hook of pipeline.hooks) {
    if (controls.timedOut()) return controls.timeoutOutcome()
    try {
      const result = await hook.preExecute?.(call, context)
      if (controls.timedOut()) return controls.timeoutOutcome()
      if (result?.block !== undefined) return pipelineFailure(pipeline, result.block)
    } catch (error) {
      return pipelineFailure(pipeline, error, 'hook_failed')
    }
  }
  return null
}

async function runGuards(
  pipeline: ToolPipeline,
  call: ToolHookCall,
  context: ToolContext,
  controls: ExecutionControls
): Promise<ExecuteOutcome | null> {
  for (const guard of pipeline.guards) {
    if (controls.timedOut()) return controls.timeoutOutcome()
    try {
      const denial = await guard.guard(call, context)
      if (controls.timedOut()) return controls.timeoutOutcome()
      if (denial !== null && denial !== undefined) return pipelineFailure(pipeline, denial)
    } catch (error) {
      return pipelineFailure(pipeline, error, 'guard_failed')
    }
  }
  return null
}

interface PostHookInput {
  pipeline: ToolPipeline
  call: ToolHookCall
  context: ToolContext
  spec: ToolSpecification<unknown, unknown>
  outcome: ExecuteOutcome
  guardDenied: boolean
  contexts: string[]
  controls: ExecutionControls
}

/** post-tool hooks 可以阻断、替换成功输出并追加有界上下文；守卫拒绝时不允许改写结果。 */
function postHookOutcome(
  input: PostHookInput,
  current: ExecuteOutcome,
  result: ToolHookResult | void
): ExecuteOutcome {
  const contexts = normalizeAdditionalContexts(result?.additionalContexts)
  if (contexts !== undefined) input.contexts.push(...contexts)
  if (input.guardDenied) return current
  if (result?.block !== undefined) return pipelineFailure(input.pipeline, result.block)
  if (result?.replaceOutput === undefined || !current.ok) return current
  const checked = validateSerializedOutput(result.replaceOutput, input.spec.maxOutputBytes)
  return checked.ok
    ? { ok: true, output: result.replaceOutput, outputHash: '' }
    : outputInvalid(checked.detail)
}

async function applyPostHook(
  input: PostHookInput,
  hook: ToolHook,
  current: ExecuteOutcome
): Promise<ExecuteOutcome> {
  if (input.controls.timedOut()) return input.controls.timeoutOutcome()
  try {
    const result = await hook.postExecute?.({ ...input.call, outcome: hookOutcomeOf(current) }, input.context)
    if (input.controls.timedOut()) return input.controls.timeoutOutcome()
    return postHookOutcome(input, current, result)
  } catch (error) {
    return pipelineFailure(input.pipeline, error, 'hook_failed')
  }
}

function finalizeOutcome(input: PostHookInput, outcome: ExecuteOutcome): ExecuteOutcome {
  let current = outcome
  if (current.ok) {
    try {
      input.spec.finalizeContent?.(current.output)
    } catch (error) {
      current = pipelineFailure(input.pipeline, error, 'finalize_failed')
    }
  }
  if (!current.ok) return current
  const outputHash = canonicalHashOrNull(current.output)
  return outputHash === null ? outputInvalid('output is not canonicalizable') : { ...current, outputHash }
}

async function applyPostHooks(input: PostHookInput): Promise<ExecuteOutcome> {
  let current = input.outcome
  for (const hook of input.pipeline.hooks) {
    current = await applyPostHook(input, hook, current)
    if (input.controls.timedOut()) return input.controls.timeoutOutcome()
  }
  return withAdditionalContexts(finalizeOutcome(input, current), input.contexts)
}

async function notifyResult(
  pipeline: ToolPipeline,
  call: ToolHookCall,
  context: ToolContext,
  outcome: ExecuteOutcome
): Promise<void> {
  const summary = hookOutcomeOf(outcome)
  for (const hook of pipeline.hooks) {
    try {
      await hook.result?.({ ...call, outcome: summary }, context)
    } catch {
      // 结果观察者失败不改变已经确定的工具结果。
    }
  }
}

async function completeExecution(input: PostHookInput): Promise<ExecuteOutcome> {
  const outcome = await applyPostHooks(input)
  await notifyResult(input.pipeline, input.call, input.context, outcome)
  return outcome
}

async function executeToolCore(
  tool: RegisteredTool,
  call: PreparedToolCall,
  context: ToolContext,
  pipeline: ToolPipeline,
  controls: ExecutionControls
): Promise<ExecuteOutcome> {
  const hookCall: ToolHookCall = {
    toolId: tool.spec.id,
    version: tool.spec.version,
    input: call.parsedInput
  }
  const contexts: string[] = []
  const post = (outcome: ExecuteOutcome, guardDenied: boolean): Promise<ExecuteOutcome> =>
    completeExecution({
      pipeline,
      call: hookCall,
      context,
      spec: tool.spec,
      outcome,
      guardDenied,
      contexts,
      controls
    })
  const preFailure = await runPreHooks(pipeline, hookCall, context, controls)
  if (preFailure !== null) return post(preFailure, false)
  const guardFailure = await runGuards(pipeline, hookCall, context, controls)
  if (guardFailure !== null) return post(guardFailure, true)
  let rawOutput: unknown
  try {
    rawOutput = await tool.execute(call.parsedInput, context)
  } catch (error) {
    if (controls.timedOut()) return controls.timeoutOutcome()
    const uncertain = tool.spec.sideEffect === 'workspace-write' || tool.spec.sideEffect === 'external'
    if (error instanceof AgentRuntimeError && error.code === 'TOOL_TIMEOUT' && uncertain) {
      return controls.timeoutOutcome()
    }
    return post(pipelineFailure(pipeline, error), false)
  }
  if (controls.timedOut()) return controls.timeoutOutcome()
  const base = processRawOutput(tool.spec, rawOutput, call.parsedInput, (error, reason) =>
    pipelineFailure(pipeline, error, reason)
  )
  return post(base, false)
}

async function executePreparedTool(
  tool: RegisteredTool,
  call: PreparedToolCall,
  context: ToolContext,
  pipeline: ToolPipeline
): Promise<ExecuteOutcome> {
  const controller = new AbortController()
  const signal = AbortSignal.any([context.signal, controller.signal])
  const toolContext: ToolContext = { ...context, signal }
  const uncertain = tool.spec.sideEffect === 'workspace-write' || tool.spec.sideEffect === 'external'
  const timeoutOutcome = (): ExecuteOutcome =>
    uncertain
      ? { ok: false, code: 'TOOL_TIMEOUT', unknownOutcome: true }
      : { ok: false, code: 'TOOL_TIMEOUT' }
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<ExecuteOutcome>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('TOOL_TIMEOUT'))
      resolve(timeoutOutcome())
    }, tool.spec.timeoutMs)
  })
  const controls: ExecutionControls = {
    timedOut: () => timedOut,
    timeoutOutcome
  }
  try {
    return await Promise.race([executeToolCore(tool, call, toolContext, pipeline, controls), timeout])
  } catch {
    return timedOut ? timeoutOutcome() : pipelineFailure(pipeline, new Error('tool execution failed'))
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function prepareRegisteredTool(tool: RegisteredTool, argumentsJson: string): PrepareOutcome {
  let parsedInput: unknown
  try {
    parsedInput = JSON.parse(argumentsJson)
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
  const call = prepareCall(tool, validated.data, inputHash)
  return { ok: true, call }
}

export function createToolRegistry(
  hostHooks: readonly ToolHook[] = [],
  options: ToolRegistryOptions = {}
): ToolRegistry {
  const tools = new Map<string, RegisteredTool>()
  const prepared = new WeakMap<PreparedToolCall, RegisteredTool>()
  const hooks: ToolHook[] = [...hostHooks]
  const guards: ToolGuard[] = [...(options.toolGuards ?? [])]
  const pipeline: ToolPipeline = {
    hooks,
    guards,
    ...(options.normalizeError === undefined ? {} : { normalizeError: options.normalizeError })
  }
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
    attachHostGuards(guard) {
      guards.push(guard)
    },
    resolve(toolId, version) {
      return byId(toolId, version)?.spec ?? null
    },
    listFor(allowedTools) {
      return allowedTools
        .filter((id) => options.isEnabled?.(id) !== false)
        .map((toolId) => byId(toolId)?.spec ?? null)
        .filter((spec): spec is ToolSpecification<unknown, unknown> => spec !== null)
    },
    prepare(input) {
      const tool = byId(input.toolId, input.version)
      if (!tool)
        return {
          ok: false,
          code: options.unavailableIds?.has(input.toolId) ? 'AGENT_TOOL_NOT_ALLOWED' : 'TOOL_NOT_FOUND'
        }
      if (options.isEnabled?.(input.toolId) === false || !input.allowedTools.includes(input.toolId)) {
        return { ok: false, code: 'AGENT_TOOL_NOT_ALLOWED' }
      }
      const outcome = prepareRegisteredTool(tool, input.argumentsJson)
      if (outcome.ok) prepared.set(outcome.call, tool)
      return outcome
    },
    async executePrepared(call, context) {
      const tool = prepared.get(call)
      if (!tool) return { ok: false, code: 'TOOL_PREPARED_INVALID' }
      if (options.isEnabled?.(call.toolId) === false) return { ok: false, code: 'AGENT_TOOL_NOT_ALLOWED' }
      return executePreparedTool(tool, call, context, pipeline)
    }
  }
}
