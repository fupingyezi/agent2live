import type { ApprovalReviewKind, PermissionCapability, ToolSideEffect } from '@agent2live/contracts'
import type { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { AgentRuntimeError } from '../agent/errors'
import type { Clock } from '../ports/runtime'
import type { ToolScope } from '../policy/types'
import type { ToolProgress, ToolUI } from '../operations/presentation'

export interface ToolContext {
  sessionId?: string
  definitionId?: string
  scope?: { kind: string; id: string }
  runId: string
  callId: string
  signal: AbortSignal
  /** Structured, rate-limited UI-only updates; ignored after this invocation settles. */
  reportProgress?(progress: ToolProgress): Promise<void>
  clock: Clock
  budget: { remainingContextTokens: number }
  /** run 创建时冻结的快照；只供宿主工具读取，不进入模型上下文。 */
  snapshot: unknown
}

export type { ToolSideEffect } from '@agent2live/contracts'
export type ToolApproval = 'never' | 'policy' | 'always'

/**
 * 单条 assistant 消息的全部工具结果共享的模型可见预算。工具声明、循环记录与压缩占位
 * 都以此为准；超出时折叠为可读回占位文本，而不是让整轮运行失败。
 */
export const AGENT_TOOL_RESULT_MESSAGE_LIMIT = 200_000

/** 模型可见的单条工具结果上限；超出时返回头尾预览占位，完整结果留待按需回读。 */
export const AGENT_TOOL_OUTPUT_LIMIT = 40_000

/** 工具契约的序列化输出上限；为信封与转义开销预留余量，保证单条结果不突破消息预算。 */
export const AGENT_TOOL_CONTRACT_OUTPUT_LIMIT = AGENT_TOOL_RESULT_MESSAGE_LIMIT - 1024

/** 工具产物里可以被模型直接看到的图；assetId 必须已能在媒体解析器里取到字节。 */
export interface ToolMediaOutput {
  assetId: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  /** 一句话说明这张图是什么，进入上下文文本；不占用媒体预算。 */
  label?: string
}

export type ToolResultKind = 'text' | 'media' | 'structured' | 'artifact'

export interface ToolSpecification<Input = unknown, Output = unknown> {
  /** Detailed approval belongs to the trusted tool definition, not its ID. */
  approvalReview?: ApprovalReviewKind
  approvalPreview?(input: NoInfer<Input>, runId: string): string
  id: string
  version: string
  description: string
  /** 可选扩展仅在上下文不足时延迟装入；默认常驻。 */
  exposure?: 'deferred'
  inputSchema: z.ZodType<Input>
  outputSchema: z.ZodType<Output>
  parametersJson?: Record<string, unknown>
  sideEffect: ToolSideEffect
  approval: ToolApproval
  /** 不允许助手定义降低工具自身的审批要求。 */
  requiresApproval?: boolean
  /** 宿主权限策略检查的能力集合；省略表示不参与 capability 审批。 */
  capabilities?: readonly PermissionCapability[]
  /** 未声明表示不限制资源作用域，也不要求 run 携带基底 hash。 */
  scope?: ToolScope
  timeoutMs: number
  maxOutputBytes: number
  concurrency: 'safe' | 'exclusive'
  /**
   * 声明产物里的图片。投影在 run 启动时按快照求值，之后不再重算，
   * 所以运行中产生的图只能靠这里回传；返回值里的 assetId 缺失会让该张图被跳过。
   */
  mediaOutputs?: (output: unknown) => ToolMediaOutput[]
  /** 工具自有的展示语义，不读取未校验输入。 */
  ui: ToolUI<Input, Output>
  resultKind?: ToolResultKind
  /** 把已通过 outputSchema 的工具输出投影为模型可见内容；省略时直接使用输出。 */
  projectContent?: (output: Output) => unknown
  /** 最终内容不变量：投影与 post-tool hook 之后的同步校验，抛错按工具失败收敛。 */
  finalizeContent?: (output: unknown) => void
}

export type ToolExecute<Input = unknown, Output = unknown> = (
  input: Input,
  context: ToolContext
) => Promise<Output>

export interface ToolHandle {
  readonly id: string
  readonly version: string
}

/** 宿主提供的工具来源；Harness 启动时读取一次并注册。 */
export interface AgentToolGateway {
  list(): readonly ToolHandle[]
  /** 动态来源首次装载完成信号；仅引用外部工具的定义需要在构建 registry 前等待。 */
  ready?(serverIds?: readonly string[]): Promise<void>
}

interface ToolInternals {
  spec: ToolSpecification<unknown, unknown>
  execute: ToolExecute<unknown, unknown>
}

const internals = new WeakMap<ToolHandle, ToolInternals>()

/** @internal registry 专用；不从包根导出。 */
export function toolInternalsOf(handle: ToolHandle): ToolInternals | null {
  return internals.get(handle) ?? null
}

export type Tool<Input = unknown, Output = unknown> = ToolSpecification<Input, Output> & {
  execute: ToolExecute<Input, Output>
}

export function defineTool<Input, Output>(tool: Tool<Input, Output>): ToolHandle {
  const { execute, ...spec } = tool
  const frozenSpec = Object.freeze({ ...spec })
  const handle: ToolHandle = Object.freeze({ id: frozenSpec.id, version: frozenSpec.version })
  internals.set(handle, {
    spec: frozenSpec as ToolSpecification<unknown, unknown>,
    execute: execute as ToolExecute<unknown, unknown>
  })
  return handle
}

/** 读取注册句柄的只读规格；执行闭包仍只存在于 registry 私有的映射中。 */
export function toolSpecOfHandle(handle: ToolHandle): ToolSpecification<unknown, unknown> | null {
  return internals.get(handle)?.spec ?? null
}

export function toolParametersJson(schema: z.ZodType<unknown>): Record<string, unknown> {
  return zodToJsonSchema(schema, { target: 'jsonSchema7', $refStrategy: 'none' }) as Record<string, unknown>
}

export function toolSpecOf(spec: ToolSpecification<unknown, unknown>): {
  name: string
  description: string
  parametersJson: Record<string, unknown>
} {
  return {
    name: spec.id,
    description: spec.description,
    parametersJson: spec.parametersJson ?? toolParametersJson(spec.inputSchema)
  }
}

export interface ToolHookCall {
  toolId: string
  version: string
  input: unknown
}

export type ToolHookOutcome =
  | { ok: true; output: unknown }
  | { ok: false; code: string; detail: string | null }

export interface ToolHookResult {
  /** 结构化阻断；registry 统一归一化为失败结果。 */
  block?: AgentRuntimeError
  /** 仅对成功结果生效；替换后的内容仍受序列化与字节上限约束。 */
  replaceOutput?: unknown
  /** 有界的后续上下文，进入下一工具步骤。 */
  additionalContexts?: readonly string[]
}

export interface ToolHook {
  preExecute?(call: ToolHookCall, context: ToolContext): Promise<ToolHookResult | void>
  postExecute?(
    call: ToolHookCall & { outcome: ToolHookOutcome },
    context: ToolContext
  ): Promise<ToolHookResult | void>
  result?(call: ToolHookCall & { outcome: ToolHookOutcome }, context: ToolContext): Promise<void>
}

/** 单调守卫：只在返回错误时拒绝，不能撤销已经做出的拒绝决定。 */
export interface ToolGuard {
  guard(call: ToolHookCall, context: ToolContext): Promise<AgentRuntimeError | null | void>
}
