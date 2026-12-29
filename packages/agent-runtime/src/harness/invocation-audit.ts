import type { AgentRunStore } from '../ports/store'
import type { Clock } from '../ports/runtime'
import type { PersistedAgentEvent } from '../events/types'
import { eventRecord, stringField } from './event-payload'

/** 已开始但未收敛的调用：身份与参数都来自 requested 事件，恢复重放只信任这两者。 */
export interface InterruptedCall {
  callId: string
  toolId: string
  argumentsJson: string
  inputHash: string | null
}

/** 恢复审计只需要调用行存储与时钟：调用行按 callId 定位，终态时间统一取自时钟。 */
export interface InvocationAuditDeps {
  runStore: AgentRunStore
  clock: Clock
}

/**
 * 已开始但还没有 completed/result 的调用，按开始顺序返回。调用身份来自 requested 事件；
 * 任一 started 事件无法与 requested 配对时返回 null——没有身份的调用不能安全重放。
 */
export function interruptedStartedCalls(events: PersistedAgentEvent[]): InterruptedCall[] | null {
  const calls = new Map<
    string,
    {
      toolId: string
      argumentsJson: string
      inputHash: string | null
      started: boolean
      finished: boolean
    }
  >()
  let unparsedStart = false
  for (const event of events) {
    const payload = eventRecord(event)
    if (event.kind === 'tool.call.requested') {
      const rawCall = payload?.call
      if (typeof rawCall !== 'object' || rawCall === null || Array.isArray(rawCall)) continue
      const call = rawCall as Record<string, unknown>
      const id = stringField(call, 'id')
      const name = stringField(call, 'name')
      const argumentsJson = stringField(call, 'argumentsJson')
      if (id === null || name === null || argumentsJson === null) continue
      calls.set(id, {
        toolId: name,
        argumentsJson,
        inputHash: null,
        started: false,
        finished: false
      })
      continue
    }
    const callId = stringField(payload, 'callId')
    if (callId === null) {
      if (event.kind === 'tool.call.started') unparsedStart = true
      continue
    }
    const call = calls.get(callId)
    if (event.kind === 'tool.call.prepared' && call) {
      const inputHash = stringField(payload, 'inputHash')
      if (inputHash !== null) call.inputHash = inputHash
    }
    if (event.kind === 'tool.call.started') {
      if (call) call.started = true
      else unparsedStart = true
    }
    if (event.kind === 'tool.call.completed' || event.kind === 'tool.result') {
      if (call) call.finished = true
    }
  }
  if (unparsedStart) return null
  const unresolved: InterruptedCall[] = []
  for (const [callId, call] of calls) {
    if (!call.started || call.finished) continue
    unresolved.push({
      callId,
      toolId: call.toolId,
      argumentsJson: call.argumentsJson,
      inputHash: call.inputHash
    })
  }
  return unresolved
}

/** 恢复后的调用行按 callId 落终态；行缺失时 completed/result 仍是权威记录。 */
export async function markRecoveredInvocation(
  deps: InvocationAuditDeps,
  runId: string,
  callId: string,
  status: 'succeeded' | 'failed',
  patch: { outputHash?: string; errorCode?: string }
): Promise<void> {
  let recordId: string | null = null
  try {
    for (const record of await deps.runStore.listToolCalls(runId)) {
      if (record.callId === callId) recordId = record.id
    }
  } catch {
    recordId = null
  }
  if (recordId === null) return
  await deps.runStore.updateToolCallStatus(recordId, status, {
    ...patch,
    finishedAt: deps.clock.now()
  })
}
