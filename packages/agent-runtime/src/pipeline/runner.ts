import { hashCanonical, type AgentProposalOutput } from '@agent2live/contracts'
import { AgentRuntimeError, type AgentBudgetReason } from '../contracts'
import type { RolloutBudget } from '../budget/rollout-budget'
import type { ChunkEmitter } from '../events/emitter'
import { budgetErrorCode, createRunBudget, type CompletionGuardResult } from '../loop/engine'
import { applyDegradedBy, emitFinalChunk } from '../loop/final-output'
import { createPipelineContext, readStageJournal, type PipelineContextRuntime } from './context'
import { combineSignals } from './signals'
import type { PipelineRunInput, PipelineRunResult } from './types'

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

async function emitBudgetFailure(
  emitter: ChunkEmitter,
  reason: AgentBudgetReason,
  usage: {
    steps: number
    toolCalls: number
    inputTokens: number
    outputTokens: number
    costUsd: number
    consecutiveCompactionFailures?: number
  }
): Promise<PipelineRunResult> {
  const code = budgetErrorCode(reason)
  await emitter.emit({ kind: 'budget.exhausted', reason, usage })
  await emitter.emit({ kind: 'error', code, retryable: false })
  return { status: 'failed', code }
}

async function emitOutputInvalid(emitter: ChunkEmitter): Promise<PipelineRunResult> {
  await emitter.emit({ kind: 'error', code: 'AGENT_PIPELINE_OUTPUT_INVALID', retryable: false })
  return { status: 'failed', code: 'AGENT_PIPELINE_OUTPUT_INVALID' }
}

function uniqueIds(...groups: ReadonlyArray<readonly string[] | undefined>): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const group of groups) {
    for (const id of group ?? []) {
      if (seen.has(id)) continue
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

async function guardResultOf(
  guard: (() => Promise<CompletionGuardResult>) | undefined
): Promise<CompletionGuardResult | null> {
  if (!guard) return null
  try {
    return await guard()
  } catch {
    return { ok: false, code: 'AGENT_COMPLETION_GUARD_FAILED' }
  }
}

async function finalizeOutput(
  input: PipelineRunInput,
  contextRuntime: PipelineContextRuntime,
  raw: unknown
): Promise<PipelineRunResult> {
  const { definition, emitter } = input
  const validated = definition.outputSchema.safeParse(raw)
  if (!validated.success) return emitOutputInvalid(emitter)
  const guard = await guardResultOf(input.completionGuard)
  if (guard !== null && !guard.ok) {
    await emitter.emit({
      kind: 'error',
      code: guard.code,
      retryable: false,
      ...(guard.details === undefined ? {} : { details: guard.details })
    })
    return { status: 'failed', code: guard.code }
  }
  const degradedBy = uniqueIds(
    contextRuntime.degradedBy(),
    guard !== null && guard.ok ? guard.degradedBy : undefined
  )
  const payload = validated.data
  const rawOutput: AgentProposalOutput = {
    kind: 'proposal',
    proposalSchema: definition.proposalSchema,
    proposalHash: hashCanonical(payload),
    payload
  }
  const output = applyDegradedBy(rawOutput, degradedBy.length > 0 ? degradedBy : undefined)
  if (output.kind !== 'proposal') return emitOutputInvalid(emitter)
  await emitFinalChunk(emitter, output)
  return { status: 'completed', output }
}

async function failureOutcome(input: {
  run: PipelineRunInput
  emitter: ChunkEmitter
  budget: ReturnType<typeof createRunBudget>
  deadlineExceeded: boolean
  error: unknown
}): Promise<PipelineRunResult> {
  const { run, emitter, budget, deadlineExceeded, error } = input
  if (deadlineExceeded && !run.signal.aborted) {
    return emitBudgetFailure(emitter, 'wall_time', budget.snapshot())
  }
  if (run.signal.aborted) return { status: 'cancelled' }
  if (error instanceof AgentRuntimeError) {
    if (error.code === 'AGENT_RUN_CANCELLED') return { status: 'cancelled' }
    await emitter.emit({
      kind: 'error',
      code: error.code,
      retryable: false,
      ...(Object.keys(error.details).length > 0 ? { details: error.details } : {})
    })
    return { status: 'failed', code: error.code }
  }
  await emitter.emit({ kind: 'error', code: 'SYS_INTERNAL', retryable: false })
  return { status: 'failed', code: 'SYS_INTERNAL' }
}

function startDeadline(remainingWallTimeMs: number): {
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
  exceeded: () => boolean
} {
  const controller = new AbortController()
  let fired = false
  const timer = setTimeout(
    () => {
      fired = true
      controller.abort()
    },
    Math.max(0, remainingWallTimeMs)
  )
  ;(timer as { unref?: () => void }).unref?.()
  return { controller, timer, exceeded: () => fired }
}

/** 运行一个 pipeline 定义：控制流由 pipeline 函数拥有，运行时负责阶段事件、等待、预算与取消。 */
export async function runPipeline(input: PipelineRunInput): Promise<PipelineRunResult> {
  if (input.signal.aborted) return { status: 'cancelled' }
  const { definition, run, emitter, clock } = input
  const budget = createRunBudget(definition.limits, clock, {
    ...(input.rolloutBudget ? { rolloutBudget: input.rolloutBudget } : {}),
    startedAt: run.createdAt
  })
  const initialStatus = budget.status()
  if (initialStatus.stage === 'exhausted') {
    return emitBudgetFailure(emitter, initialStatus.reason ?? 'wall_time', initialStatus.usage)
  }
  const deadline = startDeadline(initialStatus.remainingWallTimeMs)
  const combined = combineSignals([input.signal, deadline.controller.signal])
  try {
    const contextRuntime = createPipelineContext({
      runId: run.id,
      snapshot: input.snapshot,
      input: recordOf(run.context) ?? {},
      signal: combined.signal,
      emitter,
      definition,
      journal: readStageJournal(input.existingEvents),
      childRuntime: input.childRuntime,
      ...(input.host === undefined ? {} : { host: input.host })
    })
    const raw = await definition.pipeline(contextRuntime.context)
    if (combined.signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
    const finalBudget = budget.status()
    if (finalBudget.stage === 'exhausted') {
      return emitBudgetFailure(emitter, finalBudget.reason ?? 'wall_time', finalBudget.usage)
    }
    return await finalizeOutput(input, contextRuntime, raw)
  } catch (error) {
    return failureOutcome({
      run: input,
      emitter,
      budget,
      deadlineExceeded: deadline.exceeded(),
      error
    })
  } finally {
    clearTimeout(deadline.timer)
    combined.dispose()
  }
}

export type { PipelineRunInput, PipelineRunResult, PipelineChildRuntime } from './types'
export type { RolloutBudget }
