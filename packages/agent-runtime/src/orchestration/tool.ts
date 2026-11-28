import { AGENT_CHILD_RESULT_PAYLOAD_LIMIT, hashCanonical } from '@agent2live/contracts'
import { z } from 'zod'
import { AgentRuntimeError, type ChildResultNovelty } from '../contracts'
import { defineTool, type ToolContext, type ToolHandle } from '../tools/definition'
import { checkDispatch, type DispatchNodeType, type DispatchState, type WorkflowDefinition } from './dispatch'

/** 子 run 的终态；派发工具只接受已收敛的子 run，不把运行中的子 run 当结果。 */
export type ChildRunStatus = 'completed' | 'failed' | 'cancelled' | 'unknown_outcome'

export interface ChildRunRequest {
  parentRunId: string
  definitionId: string
  definitionVersion: string
  task: string
  context: Record<string, unknown>
  label: string
  /** 触发本次派发的工具调用 id；宿主据此形成子 run 的创建幂等键。 */
  callId: string
  signal: AbortSignal
}

/** 宿主创建并等待子 run 的接口；dispatch 工具只依赖这一组动作，不直接持有 Harness。 */
export interface ChildRunFactory {
  /** created 为 false 表示命中幂等键复用了已有子 run，本次调用不得再次落子结果。 */
  createChildRun(input: ChildRunRequest): Promise<{ runId: string; created: boolean }>
  awaitChildTerminal(
    runId: string,
    signal: AbortSignal
  ): Promise<{
    status: ChildRunStatus
    output: unknown | null
    resultSchema: string
    errorCode: string | null
    durationMs: number
  }>
  interruptChild(runId: string): Promise<void>
}

/** 一次派发的结构化回执；output 是子 run 的 child result payload，不再二次包裹。 */
export interface ChildRunResult {
  childRunId: string
  definitionId: string
  status: ChildRunStatus
  output: unknown | null
  resultSchema: string
  resultHash: string | null
  novelty: ChildResultNovelty
  errorCode: string | null
  durationMs: number
}

export interface DispatchTracker {
  state(): DispatchState
  recordStart(input: { type: DispatchNodeType; writesCandidate: boolean }): void
  recordEnd(input: { type: DispatchNodeType; writesCandidate: boolean }): void
  recordChildResult(input: { completed: boolean; resultHash: string | null }): ChildResultNovelty
}

export interface DispatchToolConfig {
  factory: ChildRunFactory
  workflow: WorkflowDefinition
  tracker: DispatchTracker
  parentRunId: string
  /** 结果回执回调：宿主持久化子结果，保证恢复时能按同一 hash/新颖度重建证据链。 */
  onResult?: (result: ChildRunResult) => Promise<void>
}

const dispatchNodeTypes = ['agent', 'tool', 'validator', 'sandbox', 'external_agent'] as const

const dispatchInputSchema = z
  .object({
    nodeType: z.enum(dispatchNodeTypes),
    definitionId: z.string().min(1).max(64),
    definitionVersion: z.string().min(1).max(32),
    label: z.string().min(1).max(64),
    task: z.string().min(1).max(4000),
    context: z.record(z.string(), z.unknown()),
    writesCandidate: z.boolean()
  })
  .strict()

const childRunResultSchema = z
  .object({
    childRunId: z.string().min(1).max(64),
    definitionId: z.string().min(1).max(64),
    status: z.enum(['completed', 'failed', 'cancelled', 'unknown_outcome']),
    output: z.unknown().nullable(),
    resultSchema: z.string().min(1).max(128),
    resultHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    novelty: z.enum(['new', 'duplicate', 'not_applicable']),
    errorCode: z.string().min(1).max(80).nullable(),
    durationMs: z.number().int().nonnegative()
  })
  .strict()

/**
 * 内存态派发账本：配额按已派发次数累计，活跃读写计数随 recordStart/recordEnd 增减，
 * 证据链由子结果 hash 维护。Harness 按工作流 run 持有一份，恢复时用历史子结果重建。
 */
export function createDispatchTracker(
  workflow: WorkflowDefinition,
  history?: Array<{ resultHash: string | null; definitionId: string }>,
  depth = 0
): DispatchTracker {
  // 配额、深度与并发规则由 checkDispatch 读取同一份 workflow；tracker 只维护计数，不重复判断规则。
  void workflow
  const dispatched: Partial<Record<DispatchNodeType, number>> = {}
  const seenHashes = new Set<string>()
  let activeReadOnly = 0
  let activeWrite = 0
  // 自上次新 hash 以来连续收到的重复结果数；失败、取消与无 hash 的结果不改变证据链。
  let duplicateAnalysisResults = 0

  const recordChildResult = (completed: boolean, resultHash: string | null): ChildResultNovelty => {
    if (!completed || resultHash === null) return 'not_applicable'
    if (seenHashes.has(resultHash)) {
      duplicateAnalysisResults += 1
      return 'duplicate'
    }
    seenHashes.add(resultHash)
    duplicateAnalysisResults = 0
    return 'new'
  }

  // 历史只提供 hash 序列：definitionId 供宿主定位来源，证据链本身按 hash 精确去重。
  for (const entry of history ?? []) recordChildResult(entry.resultHash !== null, entry.resultHash)

  return {
    state() {
      return {
        dispatched: { ...dispatched },
        depth,
        activeReadOnly,
        activeWrite,
        duplicateAnalysisResults
      }
    },
    recordStart(input) {
      dispatched[input.type] = (dispatched[input.type] ?? 0) + 1
      if (input.writesCandidate) activeWrite += 1
      else activeReadOnly += 1
    },
    recordEnd(input) {
      if (input.writesCandidate) activeWrite = Math.max(0, activeWrite - 1)
      else activeReadOnly = Math.max(0, activeReadOnly - 1)
    },
    recordChildResult(input) {
      return recordChildResult(input.completed, input.resultHash)
    }
  }
}

/**
 * 注册编排派发工具。每次调用先由 checkDispatch 判定配额、总节点数、深度、并发与冗余，
 * 通过后把创建与等待完全委托给 ChildRunFactory；子 run 失败或取消是正常结果而非异常。
 * 子结果超过载荷上限时只回传字节数摘要并对摘要取 hash，完整内容保留在子 run 记录中。
 */
export function createDispatchTool(config: DispatchToolConfig): ToolHandle {
  return defineTool(
    {
      id: 'orchestration.dispatch',
      version: '1.0.0',
      description:
        '向当前编排工作流派发一个子 Agent、工具、验证器、沙箱或外部 Agent 节点，等待其收敛并返回结构化结果与证据新颖度。',
      inputSchema: dispatchInputSchema,
      outputSchema: childRunResultSchema,
      parametersJson: {
        type: 'object',
        properties: {
          nodeType: { enum: [...dispatchNodeTypes] },
          definitionId: { type: 'string' },
          definitionVersion: { type: 'string' },
          label: { type: 'string' },
          task: { type: 'string' },
          context: { type: 'object' },
          writesCandidate: { type: 'boolean' }
        },
        required: [
          'nodeType',
          'definitionId',
          'definitionVersion',
          'label',
          'task',
          'context',
          'writesCandidate'
        ]
      },
      sideEffect: 'external',
      approval: 'never',
      proof: 'none',
      timeoutMs: 600_000,
      maxOutputBytes: 65_536,
      concurrency: 'safe'
    },
    async (input, context: ToolContext) => {
      if (context.signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
      const state = config.tracker.state()
      const decision = checkDispatch(
        config.workflow,
        { type: input.nodeType, writesCandidate: input.writesCandidate },
        state
      )
      if (!decision.ok) throw new AgentRuntimeError(decision.code)
      config.tracker.recordStart({ type: input.nodeType, writesCandidate: input.writesCandidate })
      try {
        const child = await config.factory.createChildRun({
          parentRunId: config.parentRunId,
          definitionId: input.definitionId,
          definitionVersion: input.definitionVersion,
          task: input.task,
          context: input.context,
          label: input.label,
          callId: context.callId,
          signal: context.signal
        })
        const settled = await config.factory.awaitChildTerminal(child.runId, context.signal)
        const settledOutput = settled.output ?? null
        const serialized = settledOutput === null ? null : JSON.stringify(settledOutput)
        const payloadBytes = typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : 0
        const output =
          typeof serialized === 'string' && payloadBytes > AGENT_CHILD_RESULT_PAYLOAD_LIMIT
            ? { truncated: true, bytes: payloadBytes }
            : settledOutput
        const resultHash = output === null ? null : hashCanonical(output)
        const novelty = config.tracker.recordChildResult({
          completed: settled.status === 'completed',
          resultHash
        })
        const result: ChildRunResult = {
          childRunId: child.runId,
          definitionId: input.definitionId,
          status: settled.status,
          output,
          resultSchema: settled.resultSchema,
          resultHash,
          novelty,
          errorCode: settled.errorCode,
          durationMs: settled.durationMs
        }
        // 幂等重试复用同一子 run：再次落子结果行会把同一份证据记两遍。
        if (child.created) await config.onResult?.(result)
        return result
      } finally {
        config.tracker.recordEnd({ type: input.nodeType, writesCandidate: input.writesCandidate })
      }
    }
  )
}
