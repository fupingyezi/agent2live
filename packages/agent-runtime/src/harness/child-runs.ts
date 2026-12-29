import { hashCanonical, isTerminalRunStatus } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { validateAgentDefinition } from '../agent/definition-validation'
import { type AgentChildTerminalStatus } from '../events/chunks'
import {
  type AgentDefinition,
  type ChildAgentDefinition,
  type PipelineAgentDefinition,
  type PipelineChildResult
} from '../agent/definitions'
import { type AgentRunRecord, type AgentRunStore } from '../ports/store'
import { type ArtifactStore, type Clock, type IdGenerator, type SnapshotProvider } from '../ports/runtime'
import type { PipelineChildRunInput, PipelineChildRuntime } from '../pipeline/types'
import type { HarnessState } from './harness-state'
import { resolveRunSnapshot } from './snapshot'

export interface ChildRunHost {
  requireRun(runId: string): Promise<AgentRunRecord>
  findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null
  settleCancelled(runId: string): Promise<void>
  reconcileParentStatus(parentRunId: string): Promise<void>
  bindLoadedSkills(run: AgentRunRecord, definition: AgentDefinition): Promise<void>
  scheduleLoop(run: AgentRunRecord, controller?: AbortController): void
  awaitTerminal(runId: string, signal: AbortSignal): Promise<AgentRunRecord>
  interruptChild(runId: string): Promise<void>
}

export interface ChildRunDeps {
  state: HarnessState
  runStore: AgentRunStore
  ids: IdGenerator
  clock: Clock
  snapshots?: SnapshotProvider
  artifacts?: ArtifactStore
  host: ChildRunHost
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function registerActiveChild(deps: ChildRunDeps, parentRunId: string, childRunId: string): void {
  const set = deps.state.activeChildren.get(parentRunId)
  if (set) {
    set.add(childRunId)
    return
  }
  deps.state.activeChildren.set(parentRunId, new Set([childRunId]))
}

function unregisterActiveChild(deps: ChildRunDeps, parentRunId: string, childRunId: string): void {
  const set = deps.state.activeChildren.get(parentRunId)
  if (!set) return
  set.delete(childRunId)
  if (set.size === 0) deps.state.activeChildren.delete(parentRunId)
}

function sameProvider(left: AgentRunRecord['provider'], right: AgentRunRecord['provider']): boolean {
  if (left === null || right === null) return left === right
  return left.connectionId === right.connectionId && left.modelId === right.modelId
}

function assertChildRequestMatches(
  existing: AgentRunRecord,
  inputHash: string,
  provider: AgentRunRecord['provider'],
  slotId: string
): void {
  if (existing.inputHash !== inputHash || !sameProvider(existing.provider, provider)) {
    throw new AgentRuntimeError('AGENT_PIPELINE_REPLAY_MISMATCH', {
      slotId,
      childRunId: existing.id,
      reason: 'CHILD_REQUEST_CHANGED'
    })
  }
}

async function cancelUnstartedChild(
  deps: ChildRunDeps,
  parentRunId: string,
  childRunId: string,
  controller: AbortController
): Promise<void> {
  if (deps.state.controllers.get(childRunId) === controller) deps.state.controllers.delete(childRunId)
  controller.abort()
  unregisterActiveChild(deps, parentRunId, childRunId)
  try {
    const current = await deps.runStore.getRun(childRunId)
    if (current && !isTerminalRunStatus(current.status)) {
      try {
        await deps.host.settleCancelled(childRunId)
      } catch (error) {
        if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
          throw error
        }
      }
    }
  } finally {
    await deps.host.reconcileParentStatus(parentRunId)
  }
}

function ignoreParentTransitionError(error: unknown): void {
  if (error instanceof AgentRuntimeError && error.code === 'AGENT_STATE_TRANSITION_INVALID') return
  throw error
}

function childNotAllowed(parentDefinitionId: string, input: PipelineChildRunInput): AgentRuntimeError {
  return new AgentRuntimeError('AGENT_PIPELINE_CHILD_NOT_ALLOWED', {
    parentDefinitionId,
    definitionId: input.definitionId,
    definitionVersion: input.definitionVersion
  })
}

function requirePipelineParent(deps: ChildRunDeps, parent: AgentRunRecord): PipelineAgentDefinition {
  const parentDefinition = deps.host.findDefinition(parent.definitionId, parent.definitionVersion)
  if (!parentDefinition || parentDefinition.kind !== 'pipeline') {
    throw new AgentRuntimeError('AGENT_MODE_MISMATCH', {
      reason: 'PARENT_NOT_PIPELINE',
      runId: parent.id
    })
  }
  return parentDefinition
}

function resolveAllowedChild(
  deps: ChildRunDeps,
  parentDefinition: PipelineAgentDefinition,
  input: PipelineChildRunInput
): ChildAgentDefinition {
  const allowed = parentDefinition.allowedChildren.some(
    (ref) => ref.definitionId === input.definitionId && ref.definitionVersion === input.definitionVersion
  )
  if (!allowed) throw childNotAllowed(parentDefinition.id, input)
  const childDefinition = deps.host.findDefinition(input.definitionId, input.definitionVersion)
  if (!childDefinition) {
    throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion
    })
  }
  if (childDefinition.kind !== 'child') throw childNotAllowed(parentDefinition.id, input)
  const errors = validateAgentDefinition(childDefinition)
  if (errors.length > 0) throw new AgentRuntimeError('AGENT_MODE_MISMATCH', { errors })
  return childDefinition
}

function childRequestOf(
  deps: ChildRunDeps,
  parent: AgentRunRecord,
  input: PipelineChildRunInput,
  provider: AgentRunRecord['provider']
): { context: Record<string, unknown>; inputHash: string; idempotencyKey: string } {
  const parentContext = recordOf(parent.context) ?? {}
  const rawChildContext = { ...input.context, task: input.task, label: input.label }
  const context = deps.snapshots?.freezeChildContext
    ? deps.snapshots.freezeChildContext({
        scope: parent.scope,
        parentContext,
        childContext: rawChildContext
      })
    : rawChildContext
  return {
    context,
    inputHash: hashCanonical({
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion,
      scope: parent.scope,
      context
    }),
    idempotencyKey: `child:${parent.id}:${input.slotId}`
  }
}

async function createChildRow(
  deps: ChildRunDeps,
  parent: AgentRunRecord,
  parentDefinition: PipelineAgentDefinition,
  input: PipelineChildRunInput,
  request: { context: Record<string, unknown>; inputHash: string; idempotencyKey: string }
): Promise<{ runId: string; created: boolean }> {
  const provider = parent.provider
  const childId = deps.ids.next('agentRun')
  const snapshot = await resolveRunSnapshot(
    {
      ...(deps.snapshots ? { snapshots: deps.snapshots } : {}),
      ...(deps.artifacts ? { artifacts: deps.artifacts } : {})
    },
    childId,
    {
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion,
      scope: parent.scope,
      context: request.context,
      provider,
      idempotencyKey: request.idempotencyKey,
      sessionId: parent.sessionId
    }
  )
  try {
    const child = await deps.runStore.createRun({
      id: childId,
      sessionId: deps.ids.next('agentSession'),
      parentRunId: parent.id,
      parentSessionId: parent.sessionId,
      depth: parent.depth + 1,
      workflowName: parentDefinition.id,
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion,
      scope: parent.scope,
      inputHash: request.inputHash,
      context: request.context,
      baseHashes: snapshot.baseHashes,
      snapshotRef: snapshot.snapshotRef,
      provider,
      idempotencyKey: request.idempotencyKey,
      createdAt: deps.clock.now()
    })
    return { runId: child.id, created: true }
  } catch (error) {
    const winner = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
    if (!winner) throw error
    assertChildRequestMatches(winner, request.inputHash, provider, input.slotId)
    return { runId: winner.id, created: false }
  }
}

async function createOrReuseChildRun(
  deps: ChildRunDeps,
  input: PipelineChildRunInput
): Promise<{ runId: string; created: boolean }> {
  const parent = await deps.host.requireRun(input.parentRunId)
  if (isTerminalRunStatus(parent.status)) {
    throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId: parent.id, status: parent.status })
  }
  const parentDefinition = requirePipelineParent(deps, parent)
  const childDefinition = resolveAllowedChild(deps, parentDefinition, input)
  const provider = parent.provider
  if (provider === null) {
    throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED', { definitionId: childDefinition.id })
  }
  const request = childRequestOf(deps, parent, input, provider)
  const existing = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
  if (existing) {
    assertChildRequestMatches(existing, request.inputHash, provider, input.slotId)
    return { runId: existing.id, created: false }
  }
  return createChildRow(deps, parent, parentDefinition, input, request)
}

async function ensureChildRunning(
  deps: ChildRunDeps,
  parentRunId: string,
  runId: string
): Promise<AgentRunRecord> {
  const child = await deps.runStore.getRun(runId)
  if (!child) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId })
  if (isTerminalRunStatus(child.status)) return child
  registerActiveChild(deps, parentRunId, runId)
  if (!deps.state.controllers.has(runId)) {
    const controller = new AbortController()
    deps.state.controllers.set(runId, controller)
    try {
      await deps.host.reconcileParentStatus(parentRunId)
    } catch (error) {
      ignoreParentTransitionError(error)
    }
    const latestParent = await deps.runStore.getRun(parentRunId)
    if (
      deps.state.cancelledParents.has(parentRunId) ||
      !latestParent ||
      isTerminalRunStatus(latestParent.status)
    ) {
      await cancelUnstartedChild(deps, parentRunId, runId, controller)
      const current = await deps.runStore.getRun(runId)
      if (!current) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId })
      return current
    }
    const definition = deps.host.findDefinition(child.definitionId, child.definitionVersion)
    if (!definition) {
      await cancelUnstartedChild(deps, parentRunId, runId, controller)
      throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
        definitionId: child.definitionId,
        definitionVersion: child.definitionVersion
      })
    }
    await deps.host.bindLoadedSkills(child, definition)
    deps.host.scheduleLoop(child, controller)
    return child
  }
  try {
    await deps.host.reconcileParentStatus(parentRunId)
  } catch (error) {
    ignoreParentTransitionError(error)
  }
  return child
}

function terminalResultOf(input: PipelineChildRunInput, settled: AgentRunRecord): PipelineChildResult {
  if (!isTerminalRunStatus(settled.status)) {
    throw new AgentRuntimeError('SYS_INTERNAL', { reason: 'CHILD_NOT_TERMINAL' })
  }
  const status = settled.status as AgentChildTerminalStatus
  const output = settled.output
  if (status === 'completed') {
    if (output === null || output.kind !== 'child_result') {
      throw new AgentRuntimeError('AGENT_PIPELINE_FAILED', {
        slotId: input.slotId,
        childRunId: settled.id,
        errorCode: 'AGENT_PIPELINE_OUTPUT_INVALID',
        reason: 'CHILD_RESULT_MISSING'
      })
    }
    return {
      slotId: input.slotId,
      childRunId: settled.id,
      sessionId: settled.sessionId,
      definitionId: settled.definitionId,
      definitionVersion: settled.definitionVersion,
      status,
      result: {
        resultSchema: output.resultSchema,
        resultHash: output.resultHash,
        payload: output.payload
      },
      errorCode: null
    }
  }
  return {
    slotId: input.slotId,
    childRunId: settled.id,
    sessionId: settled.sessionId,
    definitionId: settled.definitionId,
    definitionVersion: settled.definitionVersion,
    status,
    result: null,
    errorCode: settled.errorCode
  }
}

/** 创建 pipeline 子 run 的门面：确定性幂等键、恢复复用与阶段等待都在这一层收敛。 */
export function createPipelineChildRuntime(deps: ChildRunDeps): PipelineChildRuntime {
  return {
    async runChild(input, signal, onStarted) {
      if (signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
      const created = await createOrReuseChildRun(deps, input)
      onStarted?.(created.runId)
      const running = await ensureChildRunning(deps, input.parentRunId, created.runId)
      if (isTerminalRunStatus(running.status)) return terminalResultOf(input, running)
      const settled = await deps.host.awaitTerminal(created.runId, signal)
      return terminalResultOf(input, settled)
    },
    async cancelChildren(childRunIds) {
      await Promise.allSettled(
        childRunIds.map((runId) => deps.host.interruptChild(runId).catch(() => undefined))
      )
    }
  }
}
