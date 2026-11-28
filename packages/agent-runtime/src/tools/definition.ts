import type { z } from 'zod'
import type { Clock } from '../contracts'

export interface ToolContext {
  runId: string
  callId: string
  signal: AbortSignal
  clock: Clock
  budget: { remainingContextTokens: number }
}

export type ToolSideEffect = 'none' | 'read' | 'proposal' | 'workspace-write' | 'external'
export type ToolApproval = 'never' | 'policy' | 'always'

export interface ToolSpecification<Input = unknown, Output = unknown> {
  id: string
  version: string
  description: string
  inputSchema: z.ZodType<Input>
  outputSchema: z.ZodType<Output>
  parametersJson?: Record<string, unknown>
  sideEffect: ToolSideEffect
  approval: ToolApproval
  timeoutMs: number
  maxOutputBytes: number
  concurrency: 'safe' | 'exclusive'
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

export function defineTool<Input, Output>(
  spec: ToolSpecification<Input, Output>,
  execute: ToolExecute<Input, Output>
): ToolHandle {
  const frozenSpec = Object.freeze({ ...spec })
  const handle: ToolHandle = Object.freeze({ id: frozenSpec.id, version: frozenSpec.version })
  internals.set(handle, {
    spec: frozenSpec as ToolSpecification<unknown, unknown>,
    execute: execute as ToolExecute<unknown, unknown>
  })
  return handle
}

export function toolSpecOf(spec: ToolSpecification<unknown, unknown>): {
  name: string
  description: string
  parametersJson: Record<string, unknown>
} {
  return {
    name: spec.id,
    description: spec.description,
    parametersJson: spec.parametersJson ?? { type: 'object', properties: {} }
  }
}

export interface ToolHook {
  onPreExecute?(
    call: { toolId: string; version: string; input: unknown },
    context: ToolContext
  ): Promise<void>
  onPostExecute?(
    call: { toolId: string; version: string; output: unknown },
    context: ToolContext
  ): Promise<void>
}
