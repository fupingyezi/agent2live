import {
  AGENT_CHILD_RESULT_PAYLOAD_LIMIT,
  externalRunSummarySchema,
  hashCanonical
} from '@agent2live/contracts'
import { z } from 'zod'
import { AgentRuntimeError, type ArtifactStore, type ChildResultNovelty } from '../contracts'
import type {
  ExternalAgentRegistry,
  ExternalAgentRegistryEntry,
  ExternalAgentTerminal,
  ExternalRunSummary
} from '../external/adapter'
import { defineTool, type ToolContext, type ToolHandle } from '../tools/definition'
import {
  checkDispatch,
  type DispatchDecision,
  type DispatchNodeType,
  type DispatchState,
  type WorkflowDefinition
} from './dispatch'

/** 子 run 的终态；派发工具只接受已收敛的子 run，不把运行中的子 run 当结果。 */
export type ChildRunStatus = 'completed' | 'failed' | 'cancelled' | 'unknown_outcome'

/** 异步宿主用更小的 inline 阈值，保证多条结算通知不会挤爆模型上下文。 */
const ASYNC_CHILD_RESULT_INLINE_LIMIT = 4 * 1024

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

/** 子 run 的终态回执；异步结算回调与工具回执共用。 */
export interface ChildTerminal {
  status: ChildRunStatus
  output: unknown | null
  resultSchema: string
  errorCode: string | null
  durationMs: number
}

/** 宿主创建并观察子 run 的接口；dispatch 工具只依赖这一组动作，不直接持有 Harness。 */
export interface ChildRunFactory {
  /** created 为 false 表示命中幂等键复用了已有子 run，本次调用不得再次落子结果。 */
  createChildRun(input: ChildRunRequest): Promise<{ runId: string; created: boolean }>
  /** 兼容旧宿主：没有 watchChild 时工具退回同步等待。 */
  awaitChildTerminal?(runId: string, signal: AbortSignal): Promise<ChildTerminal>
  /** 异步宿主：子 run 收敛后回调一次；实现方负责幂等。 */
  watchChild?(runId: string, callId: string, onSettled: (terminal: ChildTerminal) => Promise<void>): void
  interruptChild(runId: string): Promise<void>
  /** 等待当前编排 run 的在途子 run 全部收敛；用于阶段顺序拒绝后的单次等待。 */
  waitForActiveChildren?(parentRunId: string, signal: AbortSignal): Promise<void>
}

/** 异步派发刚创建子 run 时的待定回执；终态由后续结算通知推进。 */
export interface DispatchPendingReceipt {
  childRunId: string
  definitionId: string
  status: 'pending'
  output: null
  resultSchema: 'pending'
  resultHash: null
  novelty: 'not_applicable'
  errorCode: null
  durationMs: 0
}

export type DispatchReceipt = ChildRunResult | DispatchPendingReceipt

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
  recordStart(input: { type: DispatchNodeType; writesCandidate: boolean; definitionId?: string }): void
  /** 子 run 尚未创建就失败时退回配额：模型可修正参数后重试同一阶段，而不是整条运行作废。 */
  recordFailedStart(input: { type: DispatchNodeType; definitionId?: string }): void
  recordEnd(input: { type: DispatchNodeType; writesCandidate: boolean; definitionId?: string }): void
  recordCompleted(input: { definitionId?: string }): void
  recordChildResult(input: { completed: boolean; resultHash: string | null }): ChildResultNovelty
}

export interface DispatchToolConfig {
  factory: ChildRunFactory
  workflow: WorkflowDefinition
  tracker: DispatchTracker
  parentRunId: string
  /** 大结果必须写入可按 Run 授权读取的存储，不能以不可读占位对象冒充完整结果。 */
  artifacts?: ArtifactStore
  /** 结果回执回调：宿主持久化子结果，保证恢复时能按同一 hash/新颖度重建证据链。 */
  onResult?: (result: ChildRunResult) => Promise<void>
  /** 是否使用异步派发；恢复重放等需要同步回执的路径置 false。 */
  asyncDispatch?: boolean
  /** 外部运行器注册表；缺省时 external_agent 节点一律按不可用拒绝。 */
  externalAgents?: ExternalAgentRegistry
  /** 摘要出口：外部运行收敛后由宿主持久化为 external_agent.summary，工具不持有事件通道。 */
  emitSummary?: (summary: ExternalRunSummary) => Promise<void>
}

const dispatchNodeTypes = ['agent', 'tool', 'validator', 'sandbox', 'external_agent'] as const

/** 声明 stages 时模型只能看到阶段实际使用的节点类型，避免先选到再被拒。 */
function dispatchNodeTypesFor(workflow: WorkflowDefinition): DispatchNodeType[] {
  if (!workflow.stages) return [...dispatchNodeTypes]
  const staged = new Set<DispatchNodeType>()
  for (const stage of workflow.stages) staged.add(stage.nodeType ?? 'agent')
  const allowed = dispatchNodeTypes.filter((type) => staged.has(type))
  return allowed.length > 0 ? [...allowed] : ['agent']
}

function dispatchInputSchemaFor(nodeTypes: readonly DispatchNodeType[]) {
  const first = nodeTypes[0] ?? 'agent'
  return z
    .object({
      nodeType: z.enum([first, ...nodeTypes.slice(1)]),
      definitionId: z.string().min(1).max(64),
      definitionVersion: z.string().min(1).max(32),
      label: z.string().min(1).max(64),
      task: z.string().min(1).max(4000),
      context: z.record(z.string(), z.unknown()),
      writesCandidate: z.boolean(),
      // 外部节点按注册键定位运行器；其它节点不允许携带，避免同一字段被两种语义复用。
      externalAgentId: z.string().min(1).max(128).optional()
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.nodeType === 'external_agent' && value.externalAgentId === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['externalAgentId'],
          message: 'externalAgentId is required for external_agent nodes'
        })
      }
      if (value.nodeType !== 'external_agent' && value.externalAgentId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['externalAgentId'],
          message: 'externalAgentId is only allowed for external_agent nodes'
        })
      }
    })
}

const childRunResultSchema = z
  .object({
    childRunId: z.string().min(1).max(64),
    definitionId: z.string().min(1).max(64),
    status: z.enum(['completed', 'failed', 'cancelled', 'unknown_outcome', 'pending']),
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
/** 记录一次子结果 hash 的新颖度；返回更新后的连续重复计数。 */
function childResultNovelty(
  seenHashes: Set<string>,
  duplicateCount: number,
  completed: boolean,
  resultHash: string | null
): { novelty: ChildResultNovelty; duplicateCount: number } {
  if (!completed || resultHash === null) return { novelty: 'not_applicable', duplicateCount }
  if (seenHashes.has(resultHash)) {
    return { novelty: 'duplicate', duplicateCount: duplicateCount + 1 }
  }
  seenHashes.add(resultHash)
  return { novelty: 'new', duplicateCount: 0 }
}

type DispatchHistoryEntry = {
  resultHash: string | null
  definitionId: string
  evidenceOnly?: boolean
}

interface SeededDispatchHistory {
  dispatchedByDefinition: Record<string, number>
  completedByDefinition: Record<string, number>
  seenHashes: Set<string>
  duplicateAnalysisResults: number
}

/** 历史只提供 hash 序列：本 run 记录重建配额与新颖度；其他根 run 的证据只补阶段完成计数。 */
function seedDispatchHistory(history: readonly DispatchHistoryEntry[] = []): SeededDispatchHistory {
  const dispatchedByDefinition: Record<string, number> = {}
  const completedByDefinition: Record<string, number> = {}
  const seenHashes = new Set<string>()
  let duplicateAnalysisResults = 0
  for (const entry of history) {
    if (entry.evidenceOnly !== true) {
      dispatchedByDefinition[entry.definitionId] = (dispatchedByDefinition[entry.definitionId] ?? 0) + 1
      const next = childResultNovelty(
        seenHashes,
        duplicateAnalysisResults,
        entry.resultHash !== null,
        entry.resultHash
      )
      duplicateAnalysisResults = next.duplicateCount
    }
    if (entry.resultHash !== null) {
      completedByDefinition[entry.definitionId] = (completedByDefinition[entry.definitionId] ?? 0) + 1
    }
  }
  return { dispatchedByDefinition, completedByDefinition, seenHashes, duplicateAnalysisResults }
}

export function createDispatchTracker(
  workflow: WorkflowDefinition,
  history?: DispatchHistoryEntry[],
  depth = 0
): DispatchTracker {
  // 配额、深度与并发规则由 checkDispatch 读取同一份 workflow；tracker 只维护计数，不重复判断规则。
  void workflow
  const dispatched: Partial<Record<DispatchNodeType, number>> = {}
  const activeByDefinition: Record<string, number> = {}
  const seeded = seedDispatchHistory(history)
  const { dispatchedByDefinition, completedByDefinition, seenHashes } = seeded
  let activeReadOnly = 0
  let activeWrite = 0
  let duplicateAnalysisResults = seeded.duplicateAnalysisResults

  const recordChildResult = (completed: boolean, resultHash: string | null): ChildResultNovelty => {
    const next = childResultNovelty(seenHashes, duplicateAnalysisResults, completed, resultHash)
    duplicateAnalysisResults = next.duplicateCount
    return next.novelty
  }

  return {
    state() {
      return {
        dispatched: { ...dispatched },
        dispatchedByDefinition: { ...dispatchedByDefinition },
        activeByDefinition: { ...activeByDefinition },
        completedByDefinition: { ...completedByDefinition },
        depth,
        activeReadOnly,
        activeWrite,
        duplicateAnalysisResults
      }
    },
    recordStart(input) {
      if (input.definitionId !== undefined) {
        dispatchedByDefinition[input.definitionId] = (dispatchedByDefinition[input.definitionId] ?? 0) + 1
        activeByDefinition[input.definitionId] = (activeByDefinition[input.definitionId] ?? 0) + 1
      }
      dispatched[input.type] = (dispatched[input.type] ?? 0) + 1
      if (input.writesCandidate) activeWrite += 1
      else activeReadOnly += 1
    },
    recordEnd(input) {
      if (input.definitionId !== undefined) {
        const active = activeByDefinition[input.definitionId] ?? 0
        if (active <= 1) delete activeByDefinition[input.definitionId]
        else activeByDefinition[input.definitionId] = active - 1
      }
      if (input.writesCandidate) activeWrite = Math.max(0, activeWrite - 1)
      else activeReadOnly = Math.max(0, activeReadOnly - 1)
    },
    recordCompleted(input) {
      if (input.definitionId === undefined) return
      completedByDefinition[input.definitionId] = (completedByDefinition[input.definitionId] ?? 0) + 1
    },
    recordFailedStart(input) {
      if (input.definitionId !== undefined) {
        const used = dispatchedByDefinition[input.definitionId] ?? 0
        dispatchedByDefinition[input.definitionId] = Math.max(0, used - 1)
      }
      const used = dispatched[input.type] ?? 0
      dispatched[input.type] = Math.max(0, used - 1)
    },
    recordChildResult(input) {
      return recordChildResult(input.completed, input.resultHash)
    }
  }
}

/** 中止只结束等待本身；底层等待继续由适配器收敛，调用方负责中断外部运行。 */
function awaitAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (apply: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      apply()
    }
    const onAbort = (): void => finish(() => reject(new AgentRuntimeError('AGENT_RUN_CANCELLED')))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    )
    if (signal.aborted) onAbort()
  })
}

/** 外部运行没有启动成功时没有真实 run id，用调用 id 派生一个受长度约束的占位标识。 */
function unstartedRunId(callId: string): string {
  return `external-unavailable:${callId}`.slice(0, 64)
}

/** 适配器抛出的结构化错误保留 code；非结构化失败统一按外部不可用回执。 */
function externalErrorCode(error: unknown): string {
  if (error instanceof AgentRuntimeError && error.code.length > 0) return error.code.slice(0, 80)
  return 'AGENT_EXTERNAL_UNAVAILABLE'
}

/** 外部计量先归一化为契约允许的有限非负整数，畸形值按 0 处理。 */
function normalizedDuration(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
}

/** 成本缺失或非有限时记 null，不把 NaN 写进摘要。 */
function normalizedCost(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? value : null
}

type BoundedPayload = { ok: true; payload: unknown; resultHash: string | null } | { ok: false; code: string }

/**
 * 子 run 与外部运行共用同一限额。小结果直接进入事件链；大结果按内容寻址落 artifact，
 * 并显式授权产生者与父 Run。任何存储或序列化失败都收敛为失败结果，绝不返回不可读占位。
 */
async function boundedPayload(
  artifacts: ArtifactStore | undefined,
  output: unknown,
  input: {
    runId: string
    grantRunIds: readonly string[]
    meta: Record<string, unknown>
    inlineLimit?: number
  }
): Promise<BoundedPayload> {
  const normalized = output ?? null
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(normalized)
  } catch {
    return { ok: false, code: 'AGENT_OUTPUT_SCHEMA_INVALID' }
  }
  if (serialized === undefined) return { ok: false, code: 'AGENT_OUTPUT_SCHEMA_INVALID' }
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes <= (input.inlineLimit ?? AGENT_CHILD_RESULT_PAYLOAD_LIMIT)) {
    return {
      ok: true,
      payload: normalized,
      resultHash: normalized === null ? null : hashCanonical(normalized)
    }
  }
  if (!artifacts) return { ok: false, code: 'AGENT_RESULT_ARTIFACT_REQUIRED' }

  let stored: { artifactId: string; hash: string }
  try {
    stored = await artifacts.put({
      runId: input.runId,
      grantRunIds: input.grantRunIds,
      kind: 'child_result',
      mediaType: 'application/json',
      bytes: Buffer.from(serialized, 'utf8'),
      meta: input.meta
    })
  } catch {
    return { ok: false, code: 'AGENT_RESULT_ARTIFACT_WRITE_FAILED' }
  }
  const payload = {
    truncated: true,
    artifactId: stored.artifactId,
    hash: stored.hash,
    bytes
  }
  return { ok: true, payload, resultHash: hashCanonical(payload) }
}

/** 子 run 结算的统一收尾：载荷限额、证据新颖度与结果行持久化都在这里完成。 */
async function finalizeDispatch(
  config: DispatchToolConfig,
  child: { runId: string; created: boolean },
  input: { definitionId: string },
  terminal: ChildTerminal,
  inlineLimit?: number
): Promise<ChildRunResult> {
  const settledOutput = await boundedPayload(config.artifacts, terminal.output, {
    runId: child.runId,
    grantRunIds: [child.runId, config.parentRunId],
    meta: {
      childRunId: child.runId,
      definitionId: input.definitionId,
      resultSchema: terminal.resultSchema
    },
    ...(inlineLimit === undefined ? {} : { inlineLimit })
  })
  const status: ChildRunStatus = settledOutput.ok ? terminal.status : 'failed'
  const resultHash = settledOutput.ok ? settledOutput.resultHash : null
  const novelty = config.tracker.recordChildResult({
    completed: status === 'completed',
    resultHash
  })
  const result: ChildRunResult = {
    childRunId: child.runId,
    definitionId: input.definitionId,
    status,
    output: settledOutput.ok ? settledOutput.payload : null,
    resultSchema: terminal.resultSchema,
    resultHash,
    novelty,
    errorCode: settledOutput.ok ? terminal.errorCode : settledOutput.code,
    durationMs: terminal.durationMs
  }
  // 幂等重试复用同一子 run：再次落子结果行会把同一份证据记两遍。
  if (child.created) await config.onResult?.(result)
  if (status === 'completed') config.tracker.recordCompleted({ definitionId: input.definitionId })
  return result
}

function pendingDispatchReceipt(childRunId: string, definitionId: string): DispatchPendingReceipt {
  return {
    childRunId,
    definitionId,
    status: 'pending',
    output: null,
    resultSchema: 'pending',
    resultHash: null,
    novelty: 'not_applicable',
    errorCode: null,
    durationMs: 0
  }
}

/** 异步宿主注册一次结算：收尾失败也不能把异常抛回子 run 的收敛路径。 */
function watchDispatchSettlement(
  config: DispatchToolConfig,
  watchChild: NonNullable<ChildRunFactory['watchChild']>,
  child: { runId: string; created: boolean },
  definitionId: string,
  nodeType: DispatchNodeType,
  writesCandidate: boolean,
  callId: string
): void {
  let completed = false
  watchChild(child.runId, callId, async (terminal) => {
    if (completed) return
    completed = true
    try {
      await finalizeDispatch(config, child, { definitionId }, terminal, ASYNC_CHILD_RESULT_INLINE_LIMIT)
    } catch {
      // 结算落库失败由恢复对账收敛；回调本身不能把异常抛回子 run 的收敛路径。
    } finally {
      config.tracker.recordEnd({ type: nodeType, writesCandidate, definitionId })
    }
  })
}

/**
 * 外部派发的统一收尾：载荷限额、证据新颖度与摘要都走同一条路径。
 * 只有真实启动的外部 run 才产生摘要，启动失败没有外部标识可记录；
 * 输出不可序列化只降级回执载荷，摘要仍以 failed 与 null hash 记录成本。
 */
async function settleExternalDispatch(
  config: DispatchToolConfig,
  input: {
    externalRunId: string
    definitionId: string
    resultSchema: string
    status: ChildRunStatus
    output: unknown
    errorCode: string | null
    durationMs: number
    costUsd: number | null
    summary: boolean
  }
): Promise<ChildRunResult> {
  const settledOutput = await boundedPayload(config.artifacts, input.output, {
    runId: config.parentRunId,
    grantRunIds: [config.parentRunId],
    meta: {
      externalRunId: input.externalRunId,
      definitionId: input.definitionId,
      resultSchema: input.resultSchema
    }
  })
  const status: ChildRunStatus = settledOutput.ok ? input.status : 'failed'
  const resultHash = settledOutput.ok ? settledOutput.resultHash : null
  const novelty = config.tracker.recordChildResult({
    completed: status === 'completed',
    resultHash
  })
  const result: ChildRunResult = {
    childRunId: input.externalRunId,
    definitionId: input.definitionId,
    status,
    output: settledOutput.ok ? settledOutput.payload : null,
    resultSchema: input.resultSchema,
    resultHash,
    novelty,
    errorCode: settledOutput.ok ? input.errorCode : settledOutput.code,
    durationMs: input.durationMs
  }
  // 已启动的外部 run 无论输出能否序列化都必须留下摘要：成本与耗时只在这里进入账本。
  if (input.summary) {
    const summary: ExternalRunSummary = {
      externalRunId: input.externalRunId,
      status: result.status,
      outputHash: result.resultHash,
      costUsd: normalizedCost(input.costUsd),
      durationMs: result.durationMs,
      audit: 'summary_only'
    }
    const validated = externalRunSummarySchema.safeParse(summary)
    if (validated.success) {
      await config.emitSummary?.(validated.data)
    } else {
      // 摘要结构不合法时宁可不写：durable 事件链不接受无法复算的审计记录。
      console.error('agent external summary invalid', validated.error.message)
    }
  }
  return result
}

/** 构造派发拒绝错误：同一拒绝指纹的连续计数封顶为 3，避免重复派发的审计无限增长。 */
function dispatchRejectionError(
  decision: Extract<DispatchDecision, { ok: false }>,
  input: { nodeType: DispatchNodeType; definitionId: string },
  streaks: Map<string, number>
): AgentRuntimeError {
  const fingerprint = `${decision.code}:${input.nodeType}:${input.definitionId}`
  const repeatedRejections = Math.min((streaks.get(fingerprint) ?? 0) + 1, 3)
  streaks.set(fingerprint, repeatedRejections)
  return new AgentRuntimeError(decision.code, {
    ...(decision.waitForDefinitionIds === undefined
      ? {}
      : { waitForDefinitionIds: decision.waitForDefinitionIds }),
    ...(repeatedRejections > 1 ? { repeatedRejections } : {})
  })
}

/** 阶段顺序被仍在途的前置子 run 阻挡时先等待一次收敛，再重判派发。 */
async function dispatchDecisionFor(
  config: DispatchToolConfig,
  request: { type: DispatchNodeType; writesCandidate: boolean; definitionId: string },
  signal: AbortSignal
): Promise<DispatchDecision> {
  const decision = checkDispatch(config.workflow, request, config.tracker.state())
  if (
    decision.ok ||
    decision.waitForDefinitionIds === undefined ||
    config.factory.waitForActiveChildren === undefined
  ) {
    return decision
  }
  await config.factory.waitForActiveChildren(config.parentRunId, signal)
  return checkDispatch(config.workflow, request, config.tracker.state())
}

/**
 * 注册编排派发工具。每次调用先由 checkDispatch 判定配额、总节点数、深度、并发与冗余，
 * 通过后把创建与等待完全委托给 ChildRunFactory；子 run 失败或取消是正常结果而非异常。
 * 子结果超过载荷上限时只回传字节数摘要并对摘要取 hash，完整内容保留在子 run 记录中。
 */
export function createDispatchTool(config: DispatchToolConfig): ToolHandle {
  /**
   * external_agent 节点：注册表定位运行器后启动并等待外部终止，完成态输出必须通过
   * 节点声明的 schema 才作为结果，其余状态原样回执。等待被中止时先中断外部运行，
   * 再以取消收敛；并发槽位由外层 finally 释放。
   */
  async function dispatchExternal(
    input: {
      definitionId: string
      task: string
      context: Record<string, unknown>
      externalAgentId?: string
    },
    context: ToolContext
  ): Promise<ChildRunResult> {
    const entry: ExternalAgentRegistryEntry | null =
      input.externalAgentId === undefined ? null : (config.externalAgents?.get(input.externalAgentId) ?? null)
    if (entry === null) {
      throw new AgentRuntimeError(
        'AGENT_EXTERNAL_UNAVAILABLE',
        input.externalAgentId === undefined ? {} : { externalAgentId: input.externalAgentId }
      )
    }
    let externalRunId: string
    try {
      const started = await entry.adapter.start({
        task: input.task,
        context: input.context,
        signal: context.signal
      })
      externalRunId = started.externalRunId
    } catch (error) {
      // 启动失败时外部 run 不存在：没有可中断目标与摘要，只回执失败或取消。
      return settleExternalDispatch(config, {
        externalRunId: unstartedRunId(context.callId),
        definitionId: input.definitionId,
        resultSchema: entry.resultSchema,
        status: context.signal.aborted ? 'cancelled' : 'failed',
        output: null,
        errorCode: context.signal.aborted ? null : externalErrorCode(error),
        durationMs: 0,
        costUsd: null,
        summary: false
      })
    }
    // 派发回执的 childRunId 上限为 64；越界的运行句柄不可等待也不可中断。
    if (typeof externalRunId !== 'string' || externalRunId.length === 0 || externalRunId.length > 64) {
      return settleExternalDispatch(config, {
        externalRunId: unstartedRunId(context.callId),
        definitionId: input.definitionId,
        resultSchema: entry.resultSchema,
        status: 'failed',
        output: null,
        errorCode: 'AGENT_EXTERNAL_UNAVAILABLE',
        durationMs: 0,
        costUsd: null,
        summary: false
      })
    }
    const startedAt = context.clock.now()
    let terminal: ExternalAgentTerminal
    try {
      terminal = await awaitAbortable(
        entry.adapter.awaitTerminal(externalRunId, context.signal),
        context.signal
      )
    } catch (error) {
      if (context.signal.aborted) {
        // 等待被中止时外部 run 可能仍在运行：先中断，再按取消收敛；
        // 中断的同步抛错或拒绝都不能把取消结果变成工具执行失败。
        try {
          await entry.adapter.interrupt(externalRunId)
        } catch {
          // 外部进程清理失败由适配器自行收尾，本次派发仍返回取消回执。
        }
        return settleExternalDispatch(config, {
          externalRunId,
          definitionId: input.definitionId,
          resultSchema: entry.resultSchema,
          status: 'cancelled',
          output: null,
          errorCode: null,
          durationMs: normalizedDuration(context.clock.now() - startedAt),
          costUsd: null,
          summary: true
        })
      }
      return settleExternalDispatch(config, {
        externalRunId,
        definitionId: input.definitionId,
        resultSchema: entry.resultSchema,
        status: 'failed',
        output: null,
        errorCode: externalErrorCode(error),
        durationMs: normalizedDuration(context.clock.now() - startedAt),
        costUsd: null,
        summary: true
      })
    }
    const durationMs = normalizedDuration(terminal.durationMs)
    if (terminal.status !== 'completed') {
      return settleExternalDispatch(config, {
        externalRunId,
        definitionId: input.definitionId,
        resultSchema: entry.resultSchema,
        status: terminal.status,
        output: terminal.output,
        errorCode: null,
        durationMs,
        costUsd: terminal.costUsd,
        summary: true
      })
    }
    const validated = entry.outputSchema.safeParse(terminal.output)
    if (!validated.success) {
      return settleExternalDispatch(config, {
        externalRunId,
        definitionId: input.definitionId,
        resultSchema: entry.resultSchema,
        status: 'failed',
        output: null,
        errorCode: 'AGENT_OUTPUT_SCHEMA_INVALID',
        durationMs,
        costUsd: terminal.costUsd,
        summary: true
      })
    }
    return settleExternalDispatch(config, {
      externalRunId,
      definitionId: input.definitionId,
      resultSchema: entry.resultSchema,
      status: 'completed',
      output: validated.data,
      errorCode: null,
      durationMs,
      costUsd: terminal.costUsd,
      summary: true
    })
  }

  const rejectionStreaks = new Map<string, number>()

  return defineTool(
    {
      id: 'orchestration.dispatch',
      version: '1.0.0',
      description:
        '向当前编排工作流派发一个子 Agent、工具、验证器、沙箱或外部 Agent 节点，等待其收敛并返回结构化结果与证据新颖度。external_agent 节点必须提供 externalAgentId。',
      inputSchema: dispatchInputSchemaFor(dispatchNodeTypesFor(config.workflow)),
      outputSchema: childRunResultSchema,
      sideEffect: 'external',
      approval: 'never',
      proof: 'none',
      timeoutMs: 600_000,
      maxOutputBytes: 65_536,
      concurrency: 'safe'
    },
    async (input, context: ToolContext) => {
      if (context.signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
      const request = {
        type: input.nodeType,
        writesCandidate: input.writesCandidate,
        definitionId: input.definitionId
      }
      const decision = await dispatchDecisionFor(config, request, context.signal)
      if (!decision.ok) throw dispatchRejectionError(decision, input, rejectionStreaks)
      rejectionStreaks.clear()
      config.tracker.recordStart({
        type: input.nodeType,
        writesCandidate: input.writesCandidate,
        definitionId: input.definitionId
      })
      // 只有子 run 真正建成才保留这次配额；定义不存在、参数被拒等失败不消耗阶段名额。
      let childCreated = false
      let asyncDispatch = false
      try {
        if (input.nodeType === 'external_agent') {
          return await dispatchExternal(
            {
              definitionId: input.definitionId,
              task: input.task,
              context: input.context,
              ...(input.externalAgentId === undefined ? {} : { externalAgentId: input.externalAgentId })
            },
            context
          )
        }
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
        childCreated = true
        const watchChild = config.asyncDispatch === true ? config.factory.watchChild : undefined
        if (!watchChild) {
          if (!config.factory.awaitChildTerminal) {
            throw new AgentRuntimeError('SYS_INTERNAL', { reason: 'CHILD_FACTORY_UNSUPPORTED' })
          }
          const settled = await config.factory.awaitChildTerminal(child.runId, context.signal)
          return await finalizeDispatch(config, child, input, settled)
        }
        watchDispatchSettlement(
          config,
          watchChild,
          child,
          input.definitionId,
          input.nodeType,
          input.writesCandidate,
          context.callId
        )
        asyncDispatch = true
        return pendingDispatchReceipt(child.runId, input.definitionId)
      } catch (error) {
        if (!childCreated) {
          config.tracker.recordFailedStart({ type: input.nodeType, definitionId: input.definitionId })
        }
        throw error
      } finally {
        if (!asyncDispatch) {
          config.tracker.recordEnd({
            type: input.nodeType,
            writesCandidate: input.writesCandidate,
            definitionId: input.definitionId
          })
        }
      }
    }
  )
}
