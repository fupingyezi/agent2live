import { AgentRuntimeError } from '../agent/errors'
import { type AgentMessage, type AgentUsage } from '../loop/messages'
import { type AgentProviderCapabilities } from '../ports/provider'
import { type ContextAccounting, type ContextSection, type ContextTruncation } from './types'
import { type NonPipelineAgentDefinition } from '../agent/definitions'
import type { ChunkEmitter } from '../events/emitter'
import type { RunBudget } from '../loop/step-budget'
import type { CompiledOutputContract } from '../output/contract'
import {
  type CompactionStage,
  type CompactionStrategy,
  type CompactionStrategyName,
  type SummaryCompactionContext
} from './compaction-strategy'
import { fitSkillDirectory } from './tool-budget'
import { historyForNextStep } from './history'
import { createTokenCalibrator, type TokenCalibrator } from './tokens'

export interface ContextAssembleRequest {
  definition: NonPipelineAgentDefinition
  snapshot: unknown
  steers: readonly string[]
  injected: readonly string[]
  history: AgentMessage[]
  skillSections?: ContextSection[]
  /** 运行中工具产出的图；投影按启动快照求值，只有这里能把新图带进下一步。 */
  runtimeMedia?: ContextSection
  /** 预算提醒；随步重算，不进入投影与检查点。 */
  budgetReminder?: ContextSection
  /** 本次装配生效的输入 token 预算（已按校准比例换算）。 */
  budgetTokens: number
  outputContract?: CompiledOutputContract
}

export interface AssembledLoopContext {
  messages: AgentMessage[]
  contextHash: string
  estimatedTokens: number
  accounting?: ContextAccounting
  truncations: ContextTruncation[]
}

export type ContextAssembler = (input: ContextAssembleRequest) => Promise<AssembledLoopContext>

export interface ContextManagerOptions {
  definition: NonPipelineAgentDefinition
  capabilities: AgentProviderCapabilities | null
  messageBudgetTokens: number
  snapshot: unknown
  skillSections?: ContextSection[]
  outputContract?: CompiledOutputContract
  assemble: ContextAssembler
  emitter: ChunkEmitter
  budget: RunBudget
  strategy: CompactionStrategy
  history: AgentMessage[]
  toolResultSeqs: ReadonlyMap<string, number>
  assistantSeqs: Map<number, AgentMessage>
  messageEventSeq: WeakMap<AgentMessage, number>
  fromIndex: number
  signal: AbortSignal
  summary: Omit<SummaryCompactionContext, 'stepIndex'> | null
  calibrator?: TokenCalibrator
  maxCompactionFailures?: number
}

export interface ContextStepInput {
  toolTokens?: number
  steers: readonly string[]
  injected: readonly string[]
  runtimeMedia?: ContextSection
  budgetReminder?: ContextSection
}

export type ContextStepResult = { ok: true; assembled: AssembledLoopContext } | { ok: false; code: string }

export interface ContextManager {
  readonly messageBudgetTokens: number
  readonly strategyName: CompactionStrategyName
  compactAtStep(toolTokens?: number): Promise<{ ok: true } | { ok: false; code: string }>
  assembleStep(input: ContextStepInput): Promise<ContextStepResult>
  availableToolTokens(input: ContextStepInput): Promise<number>
  compactAfterOverflow(): Promise<{ ok: true } | { ok: false; code: string }>
  observeUsage(usage: AgentUsage | null, estimatedTokens: number): void
  calibrationRatio(): number
}

const DEFAULT_MAX_COMPACTION_FAILURES = 3

type AssembleAttempt =
  | { kind: 'ok'; assembled: AssembledLoopContext }
  | { kind: 'overflow' }
  | { kind: 'failed'; code: string }

interface ManagerRuntime {
  readonly options: ContextManagerOptions
  readonly calibrator: TokenCalibrator
  readonly maxFailures: number
  toolTokens: number
}

function fatalCompactionCode(error: unknown): string | null {
  if (!(error instanceof AgentRuntimeError)) return null
  if (error.code === 'AGENT_RUN_CANCELLED') return error.code
  if (error.code.startsWith('AGENT_BUDGET_')) return error.code
  return null
}

function resultOf(attempt: Exclude<AssembleAttempt, { kind: 'overflow' }>): ContextStepResult {
  if (attempt.kind === 'failed') return { ok: false, code: attempt.code }
  return { ok: true, assembled: attempt.assembled }
}

function failureOf(code = 'CONTEXT_BUDGET_EXCEEDED'): { ok: false; code: string } {
  return { ok: false, code }
}

function compactionInputOf(
  runtime: ManagerRuntime,
  reason: 'threshold' | 'overflow'
): {
  history: AgentMessage[]
  toolResultSeqs: ReadonlyMap<string, number>
  assistantSeqs: Map<number, AgentMessage>
  messageBudgetTokens: number
  fromIndex: number
  reason: 'threshold' | 'overflow'
  emitter: ChunkEmitter
  budget: RunBudget
  signal: AbortSignal
  messageEventSeq: WeakMap<AgentMessage, number>
  summary: (Omit<SummaryCompactionContext, 'stepIndex'> & { stepIndex: number }) | null
} {
  const { options, calibrator } = runtime
  return {
    history: options.history,
    toolResultSeqs: options.toolResultSeqs,
    assistantSeqs: options.assistantSeqs,
    messageBudgetTokens: Math.max(
      1,
      calibrator.effectiveBudget(options.messageBudgetTokens) - runtime.toolTokens
    ),
    fromIndex: options.fromIndex,
    reason,
    emitter: options.emitter,
    budget: options.budget,
    signal: options.signal,
    messageEventSeq: options.messageEventSeq,
    summary:
      options.summary === null ? null : { ...options.summary, stepIndex: options.budget.snapshot().steps }
  }
}

function runStage(runtime: ManagerRuntime, stage: CompactionStage, reason: 'threshold' | 'overflow') {
  return runtime.options.strategy.compact(compactionInputOf(runtime, reason), stage)
}

function assembleParamsOf(runtime: ManagerRuntime, input: ContextStepInput): ContextAssembleRequest {
  const { options, calibrator } = runtime
  return {
    definition: options.definition,
    snapshot: options.snapshot,
    steers: input.steers,
    injected: input.injected,
    history: historyForNextStep(options.history),
    budgetTokens: Math.max(
      0,
      calibrator.effectiveBudget(options.messageBudgetTokens) - (input.toolTokens ?? 0)
    ),
    ...(options.outputContract === undefined ? {} : { outputContract: options.outputContract }),
    ...(input.runtimeMedia === undefined ? {} : { runtimeMedia: input.runtimeMedia }),
    ...(input.budgetReminder === undefined ? {} : { budgetReminder: input.budgetReminder }),
    ...(options.skillSections === undefined
      ? {}
      : {
          skillSections: fitSkillDirectory(
            options.skillSections,
            calibrator.effectiveBudget(options.messageBudgetTokens)
          )
        })
  }
}

async function attemptAssemble(runtime: ManagerRuntime, input: ContextStepInput): Promise<AssembleAttempt> {
  try {
    const params = assembleParamsOf(runtime, input)
    if (params.budgetTokens <= 0) return { kind: 'overflow' }
    const assembled = await runtime.options.assemble(params)
    return {
      kind: 'ok',
      assembled: {
        ...assembled,
        estimatedTokens: assembled.estimatedTokens + (input.toolTokens ?? 0),
        ...(assembled.accounting
          ? { accounting: { ...assembled.accounting, toolTokens: input.toolTokens ?? 0 } }
          : {})
      }
    }
  } catch (error) {
    if (error instanceof AgentRuntimeError && error.code === 'CONTEXT_BUDGET_EXCEEDED') {
      return { kind: 'overflow' }
    }
    return {
      kind: 'failed',
      code: error instanceof AgentRuntimeError ? error.code : 'SYS_INTERNAL'
    }
  }
}

async function compactAtStepOf(runtime: ManagerRuntime): Promise<{ ok: true } | { ok: false; code: string }> {
  const { budget } = runtime.options
  for (const stage of runtime.options.strategy.stages) {
    try {
      await runStage(runtime, stage, 'threshold')
    } catch (error) {
      const fatal = fatalCompactionCode(error)
      if (fatal !== null) return failureOf(fatal)
      return budget.recordCompactionFailure() >= runtime.maxFailures ? failureOf() : { ok: true }
    }
  }
  return { ok: true }
}

async function compactOverflowStage(
  runtime: ManagerRuntime,
  stage: CompactionStage,
  input: ContextStepInput
): Promise<ContextStepResult | null> {
  const { budget } = runtime.options
  let changed = false
  try {
    changed = await runStage(runtime, stage, 'overflow')
  } catch (error) {
    const fatal = fatalCompactionCode(error)
    if (fatal !== null) return failureOf(fatal)
    budget.recordCompactionFailure()
    return budget.consecutiveCompactionFailures() >= runtime.maxFailures ? failureOf() : null
  }
  if (!changed) return null
  const retry = await attemptAssemble(runtime, input)
  if (retry.kind === 'overflow') return null
  if (retry.kind === 'ok') runtime.options.budget.resetCompactionFailures()
  return resultOf(retry)
}

async function assembleStepOf(runtime: ManagerRuntime, input: ContextStepInput): Promise<ContextStepResult> {
  const { budget } = runtime.options
  const first = await attemptAssemble(runtime, input)
  if (first.kind !== 'overflow') {
    if (first.kind === 'ok') budget.resetCompactionFailures()
    return resultOf(first)
  }
  if (budget.consecutiveCompactionFailures() >= runtime.maxFailures) return failureOf()
  for (const stage of runtime.options.strategy.stages) {
    const outcome = await compactOverflowStage(runtime, stage, input)
    if (outcome !== null) return outcome
  }
  budget.recordCompactionFailure()
  return failureOf()
}

async function compactAfterOverflowOf(
  runtime: ManagerRuntime
): Promise<{ ok: true } | { ok: false; code: string }> {
  const { budget } = runtime.options
  if (budget.consecutiveCompactionFailures() >= runtime.maxFailures) return failureOf()
  budget.recordCompactionFailure()
  let changed = false
  for (const stage of runtime.options.strategy.stages) {
    try {
      if (await runStage(runtime, stage, 'overflow')) changed = true
    } catch (error) {
      const fatal = fatalCompactionCode(error)
      if (fatal !== null) return failureOf(fatal)
    }
  }
  return changed ? { ok: true } : failureOf()
}

export function createContextManager(options: ContextManagerOptions): ContextManager {
  const runtime: ManagerRuntime = {
    options,
    calibrator:
      options.calibrator ??
      createTokenCalibrator(
        options.capabilities?.inputTokenEstimateRatio,
        options.capabilities?.recordInputTokenEstimateRatio
      ),
    maxFailures: options.maxCompactionFailures ?? DEFAULT_MAX_COMPACTION_FAILURES,
    toolTokens: 0
  }
  return {
    messageBudgetTokens: options.messageBudgetTokens,
    strategyName: options.strategy.name,
    compactAtStep: (toolTokens = 0) => {
      runtime.toolTokens = toolTokens
      return compactAtStepOf(runtime)
    },
    assembleStep: (input) => {
      runtime.toolTokens = input.toolTokens ?? 0
      return assembleStepOf(runtime, input)
    },
    async availableToolTokens(input) {
      const baseline = await attemptAssemble(runtime, { ...input, toolTokens: 0 })
      return baseline.kind === 'ok'
        ? Math.max(
            0,
            runtime.calibrator.effectiveBudget(options.messageBudgetTokens) -
              baseline.assembled.estimatedTokens
          )
        : 0
    },
    compactAfterOverflow: () => compactAfterOverflowOf(runtime),
    observeUsage(usage, estimatedTokens) {
      runtime.calibrator.observe(estimatedTokens, usage?.inputTokens ?? null)
    },
    calibrationRatio() {
      return runtime.calibrator.ratio()
    }
  }
}
