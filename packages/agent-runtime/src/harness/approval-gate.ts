import type { AgentRunStatus } from '@agent2live/contracts'
import { AgentRuntimeError, type AgentRunStore, type Clock, type IdGenerator } from '../contracts'
import type { ApprovalGate } from '../interaction/approval'

/** 未声明时审批最长挂起时间：超时视为拒绝，避免 run 被无限期占用。 */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000

/** 存储型审批门及其决定入口；决定只由 decide 写入，门面据此响应 HTTP 决策。 */
export interface StoreApprovalGate {
  gate: ApprovalGate
  decide(approvalId: string, decision: 'approved' | 'denied'): Promise<void>
}

/**
 * 审批记录先落库再挂起运行，保证重启后仍能查到待决项；决定由 decide 写入并把运行状态
 * 恢复为 running。超时视为拒绝并标记 expired；中断时释放待决记录，避免审批被后续误消费。
 */
export function createStoreApprovalGate(input: {
  runStore: AgentRunStore
  ids: IdGenerator
  clock: Clock
  transition(runId: string, next: AgentRunStatus): Promise<void>
  resolveTimeoutMs?: (runId: string) => Promise<number>
}): StoreApprovalGate {
  const waiters = new Map<string, (decision: 'approved' | 'denied') => void>()

  async function decide(approvalId: string, decision: 'approved' | 'denied'): Promise<void> {
    const waiter = waiters.get(approvalId)
    if (!waiter) throw new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
    waiters.delete(approvalId)
    await input.runStore.resolveApproval(approvalId, decision)
    waiter(decision)
  }

  const gate: ApprovalGate = {
    async request(request) {
      const timeoutMs = input.resolveTimeoutMs
        ? await input.resolveTimeoutMs(request.runId)
        : DEFAULT_APPROVAL_TIMEOUT_MS
      const approvalId = input.ids.next('agentApproval')
      await input.runStore.createApproval({
        id: approvalId,
        runId: request.runId,
        toolCallRecordId: request.toolCallRecordId,
        toolId: request.toolId,
        status: 'pending',
        createdAt: input.clock.now(),
        resolvedAt: null
      })
      const waiting = await input.runStore.getRun(request.runId)
      if (waiting && waiting.status === 'running') {
        await input.transition(request.runId, 'waiting_approval')
      }
      let timedOut = false
      const decision = await new Promise<'approved' | 'denied'>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        function finish(value: 'approved' | 'denied'): void {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          request.signal.removeEventListener('abort', onAbort)
          resolve(value)
        }
        function onAbort(): void {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          waiters.delete(approvalId)
          reject(new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: request.runId }))
        }
        if (request.signal.aborted) {
          onAbort()
          return
        }
        request.signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          timedOut = true
          waiters.delete(approvalId)
          finish('denied')
        }, timeoutMs)
        waiters.set(approvalId, (value) => finish(value))
      }).catch(async (error: unknown) => {
        await input.runStore.resolveApproval(approvalId, 'denied')
        throw error
      })
      if (timedOut) await input.runStore.resolveApproval(approvalId, 'expired')
      const current = await input.runStore.getRun(request.runId)
      if (current && current.status === 'waiting_approval') {
        await input.transition(request.runId, 'running')
      }
      return decision
    }
  }

  return { gate, decide }
}

/** 外部 gate 只负责等待决定；挂起状态仍由 Harness 按 run 当前状态推进。 */
export function withApprovalLifecycle(
  gate: ApprovalGate,
  lifecycle: {
    enter(runId: string): Promise<void>
    leave(runId: string): Promise<void>
  }
): ApprovalGate {
  return {
    async request(request) {
      await lifecycle.enter(request.runId)
      try {
        return await gate.request(request)
      } finally {
        await lifecycle.leave(request.runId)
      }
    }
  }
}
