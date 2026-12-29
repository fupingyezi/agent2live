import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { hashCanonical } from '@agent2live/contracts'
import type { AgentProposalOutput } from '@agent2live/contracts'
import type { AgentRunRecord } from '../../ports/store'
import type { PersistedAgentEvent } from '../../events/types'
import type { PipelineAgentDefinition, PipelineChildResult } from '../../agent/definitions'
import { createChunkEmitter } from '../../events/emitter'
import type { IdGenerator } from '../../ports/runtime'
import { readStageJournal } from '../context'
import { runPipeline } from '../runner'
import { createRolloutBudget } from '../../budget/rollout-budget'
import { projectSessionMessages } from '../../harness/session-messages'
import { modelHistoryEvents } from '../../harness/surface'
import type { PipelineChildRunInput, PipelineChildRuntime } from '../types'

const outputSchema = z.object({ answer: z.string(), extra: z.string().optional() }).strict()

function definitionOf(pipeline: PipelineAgentDefinition['pipeline']): PipelineAgentDefinition {
  return {
    id: 'test.pipeline',
    version: '1.0.0',
    kind: 'pipeline',
    outputSchema,
    proposalSchema: 'test.proposal/1',
    limits: { tokenBudget: 100_000 },
    allowedChildren: [
      { definitionId: 'test.child', definitionVersion: '1.0.0' },
      { definitionId: 'test.other', definitionVersion: '1.0.0' }
    ],
    pipeline
  }
}

function childResultOf(
  input: PipelineChildRunInput,
  status: PipelineChildResult['status'],
  payload?: unknown
): PipelineChildResult {
  return {
    slotId: input.slotId,
    childRunId: `run_${input.slotId}`,
    definitionId: input.definitionId,
    definitionVersion: input.definitionVersion,
    status,
    result:
      status === 'completed'
        ? {
            resultSchema: 'child/1',
            resultHash: hashCanonical(payload),
            payload
          }
        : null,
    errorCode: status === 'completed' ? null : 'CHILD_FAILED'
  }
}

function runtimeOf(
  handler: (
    input: PipelineChildRunInput,
    signal: AbortSignal
  ) => Promise<PipelineChildResult> | PipelineChildResult
): PipelineChildRuntime & { calls: PipelineChildRunInput[]; cancelled: string[][] } {
  const calls: PipelineChildRunInput[] = []
  const cancelled: string[][] = []
  return {
    calls,
    cancelled,
    async runChild(input, signal, onStarted) {
      calls.push(input)
      onStarted?.(`run_${input.slotId}`)
      return handler(input, signal)
    },
    async cancelChildren(ids) {
      cancelled.push([...ids])
    }
  }
}

function runOf() {
  return {
    id: 'arun_parent',
    sessionId: 'asess_parent',
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    workflowName: 'test.pipeline',
    definitionId: 'test.pipeline',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 't1' },
    status: 'running' as const,
    inputHash: 'a'.repeat(64),
    context: { intent: '修正' },
    baseHashes: {},
    provider: { connectionId: 'conn', modelId: 'model' },
    output: null,
    errorCode: null,
    createdAt: 1000,
    finishedAt: null
  }
}

function emitterOf(events: PersistedAgentEvent[]) {
  let seq = 0
  const ids = {
    next: (kind: string) => `${kind}_${++seq}`
  } as IdGenerator
  return createChunkEmitter({
    runId: 'arun_parent',
    parentRunId: null,
    clock: { now: () => 1000 + seq },
    ids,
    sink: {
      async appendDurable(event) {
        events.push(event)
      },
      appendLive() {},
      publishStatus() {}
    }
  })
}

describe('runPipeline stage execution', () => {
  it('executes stages in code order and returns a proposal from stage data', async () => {
    const events: PersistedAgentEvent[] = []
    const childRuntime = runtimeOf((input) => childResultOf(input, 'completed', { value: input.task }))
    const definition = definitionOf(async (ctx) => {
      const first = await ctx.stage('analyze', () =>
        ctx.runAgent('analyze.one', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: '第一阶段',
          context: { frozen: true }
        })
      )
      const second = await ctx.stage('finalize', () =>
        ctx.runAgent('finalize.one', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: `基于 ${String((first.result?.payload as { value?: string } | undefined)?.value)}`,
          context: { frozen: true }
        })
      )
      return { answer: String((second.result?.payload as { value?: string } | undefined)?.value) }
    })

    const outcome = await runPipeline({
      run: runOf(),
      definition,
      snapshot: { frozen: true },
      emitter: emitterOf(events),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime
    })

    expect(outcome.status).toBe('completed')
    const output = outcome.status === 'completed' ? (outcome.output as AgentProposalOutput) : null
    expect(output?.kind).toBe('proposal')
    expect(output?.payload).toEqual({ answer: '基于 第一阶段' })
    expect(childRuntime.calls.map((call) => call.slotId)).toEqual(['analyze.one', 'finalize.one'])
    expect(events.map((event) => event.kind)).toEqual([
      'pipeline.stage.started',
      'child.settled',
      'pipeline.stage.completed',
      'pipeline.stage.started',
      'child.settled',
      'pipeline.stage.completed',
      'proposal'
    ])
    expect(events.filter((event) => event.kind === 'pipeline.stage.started')[1]?.payload).toMatchObject({
      kind: 'pipeline.stage.started',
      stageId: 'finalize'
    })
  })
})

describe('runPipeline child result statuses', () => {
  it('runs parallel stage children and marks the stage failed while keeping failed child statuses as data', async () => {
    const events: PersistedAgentEvent[] = []
    const childRuntime = runtimeOf((input) => {
      if (input.slotId === 'analyze.bad') return childResultOf(input, 'failed')
      return childResultOf(input, 'completed', { ok: true })
    })
    const definition = definitionOf(async (ctx) => {
      const results = await ctx.stage('analyze', () =>
        Promise.all([
          ctx.runAgent('analyze.ok', {
            definitionId: 'test.child',
            definitionVersion: '1.0.0',
            task: 'ok',
            context: {}
          }),
          ctx.runAgent('analyze.bad', {
            definitionId: 'test.child',
            definitionVersion: '1.0.0',
            task: 'bad',
            context: {}
          })
        ])
      )
      expect(results[1]?.status).toBe('failed')
      return { answer: `${results[0]?.status}/${results[1]?.status}` }
    })

    const outcome = await runPipeline({
      run: runOf(),
      definition,
      snapshot: {},
      emitter: emitterOf(events),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime
    })

    expect(outcome.status).toBe('completed')
    const output = outcome.status === 'completed' ? (outcome.output as AgentProposalOutput) : null
    const degradedBy = output?.degradedBy ?? []
    expect(degradedBy).toEqual(['run_analyze.bad'])
    expect(output?.payload).toEqual({
      answer: 'completed/failed',
      degradedBy: ['run_analyze.bad']
    })
    expect(output?.proposalHash).toBe(
      hashCanonical({ answer: 'completed/failed', degradedBy: ['run_analyze.bad'] })
    )
    const completedStage = events.find((event) => event.kind === 'pipeline.stage.completed')
    expect(completedStage?.payload).toMatchObject({
      stageId: 'analyze',
      status: 'failed',
      childrenSummary: { completed: 1, failed: 1, cancelled: 0, unknownOutcome: 0 },
      children: [
        { slotId: 'analyze.ok', status: 'completed', resultHash: hashCanonical({ ok: true }) },
        { slotId: 'analyze.bad', status: 'failed', resultHash: null, errorCode: 'CHILD_FAILED' }
      ]
    })
  })
})

describe('runPipeline failure convergence', () => {
  it('turns a pipeline failure into durable error and failed outcome', async () => {
    const events: PersistedAgentEvent[] = []
    const childRuntime = runtimeOf((input) => childResultOf(input, 'failed'))
    const definition = definitionOf(async (ctx) => {
      await ctx.stage('edit', () =>
        ctx.runAgent('edit.one', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: 'edit',
          context: {}
        })
      )
      throw new Error('pipeline failure')
    })

    const outcome = await runPipeline({
      run: runOf(),
      definition,
      snapshot: {},
      emitter: emitterOf(events),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime
    })

    expect(outcome).toEqual({ status: 'failed', code: 'SYS_INTERNAL' })
    expect(events.some((event) => event.kind === 'error')).toBe(true)
    expect(events.some((event) => event.kind === 'proposal')).toBe(false)
  })
})

describe('runPipeline budget exhaustion', () => {
  it('emits a rollout ledger snapshot when the shared budget is already exhausted', async () => {
    const events: PersistedAgentEvent[] = []
    const outcome = await runPipeline({
      run: runOf(),
      definition: definitionOf(async () => ({ answer: 'never' })),
      snapshot: {},
      emitter: emitterOf(events),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      rolloutBudget: createRolloutBudget({ tokens: 500_000 }, { tokens: 500_000 }),
      childRuntime: runtimeOf((input) => childResultOf(input, 'completed', {}))
    })
    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_BUDGET_ROLLOUT_BUDGET' })
    expect(events.find((event) => event.kind === 'budget.exhausted')?.payload).toMatchObject({
      reason: 'rollout_budget',
      scope: 'rollout',
      ledger: { usedTokens: 500_000, limitTokens: 500_000 }
    })
  })
})

describe('runPipeline resume journal', () => {
  it('resumes without re-emitting completed stage events or recreating children', async () => {
    const firstEvents: PersistedAgentEvent[] = []
    const firstRuntime = runtimeOf((input) => childResultOf(input, 'completed', { value: input.slotId }))
    const pipeline = vi.fn(async (ctx: Parameters<PipelineAgentDefinition['pipeline']>[0]) => {
      const result = await ctx.stage('analyze', () =>
        ctx.runAgent('analyze.one', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: '分析',
          context: { frozen: true }
        })
      )
      return { answer: String(result.result?.payload) }
    })
    const definition = definitionOf(pipeline)
    const initial = await runPipeline({
      run: runOf(),
      definition,
      snapshot: { frozen: true },
      emitter: emitterOf(firstEvents),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime: firstRuntime
    })
    expect(initial.status).toBe('completed')

    const resumedEvents: PersistedAgentEvent[] = []
    const resumedRuntime = runtimeOf((input) => childResultOf(input, 'completed', { value: input.slotId }))
    const resumed = await runPipeline({
      run: runOf(),
      definition,
      snapshot: { frozen: true },
      emitter: emitterOf(resumedEvents),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: firstEvents.slice(0, 3),
      childRuntime: resumedRuntime
    })

    expect(resumed.status).toBe('completed')
    expect(resumedRuntime.calls).toHaveLength(1)
    expect(resumedEvents.map((event) => event.kind)).toEqual(['proposal'])
    expect(pipeline).toHaveBeenCalledTimes(2)
  })

  it('does not repeat child settlement messages when a partially completed stage resumes', async () => {
    const firstEvents: PersistedAgentEvent[] = []
    const pipeline = vi.fn(async (ctx: Parameters<PipelineAgentDefinition['pipeline']>[0]) => {
      const result = await ctx.stage('analyze', () =>
        ctx.runAgent('analyze.one', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: '分析',
          context: { frozen: true }
        })
      )
      return { answer: String(result.result?.payload) }
    })
    const definition = definitionOf(pipeline)
    await runPipeline({
      run: runOf(),
      definition,
      snapshot: { frozen: true },
      emitter: emitterOf(firstEvents),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime: runtimeOf((input) => childResultOf(input, 'completed', { value: input.slotId }))
    })
    const partial = firstEvents.slice(0, 2)
    expect(partial.map((event) => event.kind)).toEqual(['pipeline.stage.started', 'child.settled'])

    const resumedEvents: PersistedAgentEvent[] = []
    const resumed = await runPipeline({
      run: runOf(),
      definition,
      snapshot: { frozen: true },
      emitter: emitterOf(resumedEvents),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: partial,
      childRuntime: runtimeOf((input) => childResultOf(input, 'completed', { value: input.slotId }))
    })

    expect(resumed.status).toBe('completed')
    expect(resumedEvents.map((event) => event.kind)).toEqual(['pipeline.stage.completed', 'proposal'])
  })
})

describe('runPipeline child delivery', () => {
  it('projects the default parent settlement into session history only', async () => {
    const events: PersistedAgentEvent[] = []
    const definition = definitionOf(async (ctx) => {
      const result = await ctx.stage('run', () =>
        ctx.runAgent('slot.worker', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: '分析',
          context: {}
        })
      )
      return { answer: JSON.stringify(result.result?.payload) }
    })
    const outcome = await runPipeline({
      run: runOf(),
      definition,
      snapshot: {},
      emitter: emitterOf(events),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime: runtimeOf((input) => childResultOf(input, 'completed', { answer: 'ok' }))
    })

    expect(outcome.status).toBe('completed')
    const settled = events.filter((event) => event.kind === 'child.settled')
    expect(settled).toHaveLength(1)
    expect(settled[0]?.source).toMatchObject({
      kind: 'subagent-settled',
      form: 'notice',
      senderSessionId: 'run_slot.worker',
      status: 'completed'
    })
    const messages = projectSessionMessages({
      runs: [runOf() as unknown as AgentRunRecord],
      events,
      definitionOf: () => definition
    })
    expect(messages).toContainEqual(expect.objectContaining({ role: 'system', kind: 'subagent-settled' }))
    expect(modelHistoryEvents(events).some((event) => event.kind === 'child.settled')).toBe(false)
    expect(events.find((event) => event.kind === 'pipeline.stage.completed')?.payload).toMatchObject({
      children: [expect.objectContaining({ slotId: 'slot.worker', status: 'completed' })]
    })
  })

  it('keeps caller delivery out of parent history while returning the child result', async () => {
    const events: PersistedAgentEvent[] = []
    let received: unknown = null
    const definition = definitionOf(async (ctx) => {
      const result = await ctx.stage('run', () =>
        ctx.runAgent('slot.worker', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: '分析',
          context: {},
          delivery: 'caller'
        })
      )
      received = result.result?.payload
      return { answer: JSON.stringify(result.result?.payload) }
    })
    const runtime = runtimeOf((input) => childResultOf(input, 'completed', { answer: 'ok' }))
    const outcome = await runPipeline({
      run: runOf(),
      definition,
      snapshot: {},
      emitter: emitterOf(events),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime: runtime
    })

    expect(outcome.status).toBe('completed')
    expect(runtime.calls[0]?.delivery).toBe('caller')
    expect(received).toEqual({ answer: 'ok' })
    expect(events.some((event) => event.kind === 'child.settled')).toBe(false)
    expect(events.find((event) => event.kind === 'pipeline.stage.completed')?.payload).toMatchObject({
      children: [expect.objectContaining({ slotId: 'slot.worker', status: 'completed' })]
    })
  })
})

describe('runPipeline contract checks', () => {
  it('rejects stage, slot and child contract violations before calling the child runtime', async () => {
    const childRuntime = runtimeOf((input) => childResultOf(input, 'completed', {}))
    const outside = definitionOf(async (ctx) => {
      await ctx.runAgent('slot.outside', {
        definitionId: 'test.child',
        definitionVersion: '1.0.0',
        task: 'x',
        context: {}
      })
      return { answer: 'x' }
    })
    const outsideOutcome = await runPipeline({
      run: runOf(),
      definition: outside,
      snapshot: {},
      emitter: emitterOf([]),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime
    })
    expect(outsideOutcome).toEqual({ status: 'failed', code: 'AGENT_PIPELINE_STAGE_REQUIRED' })
    expect(childRuntime.calls).toHaveLength(0)

    const disallowed = definitionOf(async (ctx) =>
      ctx.stage('analyze', () =>
        ctx.runAgent('slot.one', {
          definitionId: 'test.unknown',
          definitionVersion: '1.0.0',
          task: 'x',
          context: {}
        })
      )
    )
    const disallowedOutcome = await runPipeline({
      run: runOf(),
      definition: disallowed,
      snapshot: {},
      emitter: emitterOf([]),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime
    })
    expect(disallowedOutcome).toEqual({ status: 'failed', code: 'AGENT_PIPELINE_CHILD_NOT_ALLOWED' })

    const duplicateSlot = definitionOf(async (ctx) =>
      ctx.stage('analyze', async () => {
        await ctx.runAgent('slot.one', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: 'x',
          context: {}
        })
        await ctx.runAgent('slot.one', {
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          task: 'x',
          context: {}
        })
        return { answer: 'x' }
      })
    )
    const duplicateOutcome = await runPipeline({
      run: runOf(),
      definition: duplicateSlot,
      snapshot: {},
      emitter: emitterOf([]),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime
    })
    expect(duplicateOutcome).toEqual({ status: 'failed', code: 'AGENT_PIPELINE_SLOT_CONFLICT' })
  })
})

describe('runPipeline output validation', () => {
  it('returns failed when the pipeline output does not satisfy the definition schema', async () => {
    const events: PersistedAgentEvent[] = []
    const definition = definitionOf(async () => ({ wrong: true }))

    const outcome = await runPipeline({
      run: runOf(),
      definition,
      snapshot: {},
      emitter: emitterOf(events),
      clock: { now: () => 1000 },
      signal: new AbortController().signal,
      existingEvents: [],
      childRuntime: runtimeOf((input) => childResultOf(input, 'completed', {}))
    })

    expect(outcome).toEqual({ status: 'failed', code: 'AGENT_PIPELINE_OUTPUT_INVALID' })
    expect(events.some((event) => event.kind === 'error')).toBe(true)
  })
})

describe('readStageJournal children summaries', () => {
  function stageEvents(summary?: unknown): PersistedAgentEvent[] {
    const completed: Record<string, unknown> = {
      kind: 'pipeline.stage.completed',
      stageId: 'analyze',
      status: 'failed',
      children: [
        {
          slotId: 'analyze.ok',
          childRunId: 'run_ok',
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          status: 'completed',
          resultHash: null,
          errorCode: null
        },
        {
          slotId: 'analyze.bad',
          childRunId: 'run_bad',
          definitionId: 'test.child',
          definitionVersion: '1.0.0',
          status: 'failed',
          resultHash: null,
          errorCode: 'CHILD_FAILED'
        }
      ]
    }
    if (summary !== undefined) completed.childrenSummary = summary
    return [
      {
        seq: 1,
        kind: 'pipeline.stage.started',
        payload: { kind: 'pipeline.stage.started', stageId: 'analyze' }
      } as PersistedAgentEvent,
      { seq: 2, kind: 'pipeline.stage.completed', payload: completed } as PersistedAgentEvent
    ]
  }

  it('derives the same child status and counts for legacy and current events', () => {
    const legacy = readStageJournal(stageEvents())
    const current = readStageJournal(
      stageEvents({ completed: 1, failed: 1, cancelled: 0, unknownOutcome: 0 })
    )
    const expected = { completed: 1, failed: 1, cancelled: 0, unknownOutcome: 0 }
    expect(legacy.get('analyze')?.completed?.childrenSummary).toEqual(expected)
    expect(current.get('analyze')?.completed?.childrenSummary).toEqual(expected)
    expect(current.get('analyze')?.completed?.status).toBe(legacy.get('analyze')?.completed?.status)
    expect(current.get('analyze')?.completed?.children).toEqual(legacy.get('analyze')?.completed?.children)
  })

  it('rejects a persisted childrenSummary that disagrees with its children', () => {
    let caught: unknown
    try {
      readStageJournal(stageEvents({ completed: 2, failed: 0, cancelled: 0, unknownOutcome: 0 }))
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({
      code: 'AGENT_PIPELINE_REPLAY_MISMATCH',
      details: { reason: 'STAGE_EVENT_INVALID', stageId: 'analyze' }
    })
  })
})
