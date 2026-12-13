import { hashCanonical, isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import type {
  AgentChildResultRecord,
  AgentRunRecord,
  AgentRunStore,
  Clock,
  PersistedAgentEvent
} from '../contracts'
import type { ChildRunResult, ChildRunStatus } from '../orchestration/tool'

/** 父链里仍处于 pending 的派发：childRunId → callId。 */
function pendingDispatchCalls(events: readonly PersistedAgentEvent[]): Map<string, string> {
  const calls = new Map<string, string>()
  for (const event of events) {
    if (event.kind !== 'tool.result') continue
    const payload = event.payload as Record<string, unknown> | null
    const callId = typeof payload?.['callId'] === 'string' ? payload['callId'] : null
    const result = payload?.['result']
    if (callId === null || typeof result !== 'object' || result === null) continue
    const wrapper = result as Record<string, unknown>
    const receipt = (wrapper['output'] ?? wrapper) as Record<string, unknown>
    if (receipt['status'] === 'pending' && typeof receipt['childRunId'] === 'string') {
      calls.set(receipt['childRunId'], callId)
    }
  }
  return calls
}

/** 已写入父链的结算调用与已向模型确认的调用；两者之差才是待注入通知。 */
function settledAndAcknowledged(events: readonly PersistedAgentEvent[]): {
  settled: Set<string>
  acknowledged: Set<string>
} {
  const settled = new Set<string>()
  const acknowledged = new Set<string>()
  for (const event of events) {
    const payload = event.payload as Record<string, unknown> | null
    if (event.kind === 'child.settled' && typeof payload?.['callId'] === 'string') {
      settled.add(payload['callId'])
    }
    if (event.kind === 'user.message' && Array.isArray(payload?.['childCallIds'])) {
      for (const callId of payload['childCallIds']) {
        if (typeof callId === 'string') acknowledged.add(callId)
      }
    }
  }
  return { settled, acknowledged }
}

/** 通知文本必须逐字稳定：只依赖持久 child result 与 run 终态字段。 */
function childNoticeOf(callId: string, child: AgentRunRecord, result: AgentChildResultRecord | null): string {
  const payload = result?.payload
  const artifactId =
    payload !== null &&
    typeof payload === 'object' &&
    typeof (payload as Record<string, unknown>)['artifactId'] === 'string'
      ? ((payload as Record<string, unknown>)['artifactId'] as string)
      : null
  const preview =
    artifactId === null && result !== null ? JSON.stringify(result.payload).slice(0, 2048) : null
  return [
    `[child settled] callId=${callId}`,
    `run=${child.id}`,
    `status=${child.status}`,
    `schema=${result?.resultSchema ?? 'unknown'}`,
    `hash=${result?.resultHash ?? 'none'}`,
    `artifact=${artifactId ?? 'none'}`,
    `error=${child.errorCode ?? 'none'}`,
    ...(preview === null ? [] : [`result=${preview}`])
  ].join(' ')
}

/** 收尾屏障依赖的门面能力：调度、状态迁移与事件写入都由宿主提供。 */
export interface ChildBarrierDeps {
  runStore: AgentRunStore
  clock: Clock
  transition(runId: string, next: AgentRunStatus): Promise<void>
  reconcileParentStatus(parentRunId: string): Promise<void>
  scheduleLoop(run: AgentRunRecord): void
  awaitTerminal(runId: string, signal: AbortSignal): Promise<AgentRunRecord>
  emitChildSettled(
    parentRunId: string,
    childRunId: string,
    callId: string,
    terminal: { status: AgentRunStatus; errorCode: string | null }
  ): Promise<void>
  appendChildResult(workflowRunId: string, result: ChildRunResult): Promise<void>
  /** 同进程内已注册的结算回调；重启后为空，需要按 child result 兜底。 */
  awaitSettlement?(childRunId: string): Promise<void> | null
}

export interface ChildBarrier {
  barrier(
    run: AgentRunRecord,
    signal: AbortSignal
  ): Promise<{ status: 'ready'; notices: string[]; acknowledgedCallIds: string[] } | { status: 'cancelled' }>
}

/** 缺失 child result 行时按子 run 输出补一条最简证据，避免通知只有状态没有载荷。 */
async function ensureChildResult(
  deps: ChildBarrierDeps,
  parentRunId: string,
  child: AgentRunRecord
): Promise<AgentChildResultRecord | null> {
  const output = child.output
  const childResult =
    output !== null && typeof output === 'object' && 'kind' in output && output.kind === 'child_result'
      ? (output as { kind: 'child_result'; payload: unknown; resultSchema: string })
      : null
  const payload = childResult?.payload ?? null
  try {
    await deps.appendChildResult(parentRunId, {
      childRunId: child.id,
      definitionId: child.definitionId,
      status: child.status as ChildRunStatus,
      output: payload,
      resultSchema: childResult?.resultSchema ?? 'unknown',
      resultHash: payload === null ? null : hashCanonical(payload),
      novelty: 'not_applicable',
      errorCode: child.errorCode,
      durationMs: Math.max(0, (child.finishedAt ?? deps.clock.now()) - child.createdAt)
    } satisfies ChildRunResult)
  } catch {
    return null
  }
  const results = await deps.runStore.listChildResults(parentRunId)
  return results.find((result) => result.childRunId === child.id) ?? null
}

/** 收集未确认的结算通知；缺失的 child.settled 事件在有父租约的循环里补发。 */
async function collectChildNotices(
  deps: ChildBarrierDeps,
  runId: string
): Promise<{ notices: string[]; acknowledgedCallIds: string[] }> {
  const events = await deps.runStore.readEvents(runId, 0)
  const pending = pendingDispatchCalls(events)
  const { settled, acknowledged } = settledAndAcknowledged(events)
  if (pending.size === 0) return { notices: [], acknowledgedCallIds: [] }
  // 先等同进程内已注册的结算收尾，避免 barrier 与 watchChild 同时补写 child result。
  const waits: Promise<void>[] = []
  for (const childRunId of pending.keys()) {
    const wait = deps.awaitSettlement?.(childRunId)
    if (wait) waits.push(wait)
  }
  await Promise.allSettled(waits)
  const children = await deps.runStore.listChildRuns(runId)
  const childById = new Map(children.map((child) => [child.id, child]))
  const results = await deps.runStore.listChildResults(runId)
  const notices: string[] = []
  const acknowledgedCallIds: string[] = []
  for (const [childRunId, callId] of pending) {
    const child = childById.get(childRunId)
    if (!child || !isTerminalRunStatus(child.status) || acknowledged.has(callId)) continue
    let result = results.find((entry) => entry.childRunId === childRunId) ?? null
    if (result === null) result = await ensureChildResult(deps, runId, child)
    if (!settled.has(callId)) {
      await deps.emitChildSettled(runId, childRunId, callId, {
        status: child.status,
        errorCode: child.errorCode
      })
    }
    notices.push(childNoticeOf(callId, child, result))
    acknowledgedCallIds.push(callId)
  }
  return { notices, acknowledgedCallIds }
}

/** 收尾屏障：无活跃子级立即返回；有则进入 waiting_child，调度并等待全部结算。 */
export function createChildBarrier(deps: ChildBarrierDeps): ChildBarrier {
  async function barrier(
    run: AgentRunRecord,
    signal: AbortSignal
  ): Promise<
    { status: 'ready'; notices: string[]; acknowledgedCallIds: string[] } | { status: 'cancelled' }
  > {
    const children = await deps.runStore.listChildRuns(run.id)
    const active = children.filter((child) => !isTerminalRunStatus(child.status))
    if (active.length === 0) {
      return { status: 'ready', ...(await collectChildNotices(deps, run.id)) }
    }
    const current = await deps.runStore.getRun(run.id)
    if (current?.status === 'running') {
      try {
        await deps.transition(run.id, 'waiting_child')
      } catch {
        // 并发收敛可能已改状态；继续等待仍以子 run 终态为准。
      }
    }
    for (const child of active) deps.scheduleLoop(child)
    // 崩溃重启时旧租约可能尚未过期：周期重试调度，等 TTL 释放后接手子 run。
    const retryScheduling = setInterval(() => {
      for (const child of active) deps.scheduleLoop(child)
    }, 1000)
    ;(retryScheduling as { unref?: () => void }).unref?.()
    try {
      await Promise.allSettled(active.map((child) => deps.awaitTerminal(child.id, signal)))
    } finally {
      clearInterval(retryScheduling)
    }
    if (signal.aborted) return { status: 'cancelled' }
    try {
      await deps.reconcileParentStatus(run.id)
    } catch {
      // 父级状态修复失败不阻断通知；终态收敛会由 settle/恢复扫描兜底。
    }
    return { status: 'ready', ...(await collectChildNotices(deps, run.id)) }
  }
  return { barrier }
}
