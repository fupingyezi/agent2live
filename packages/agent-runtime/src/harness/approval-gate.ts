import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import { createApprovalService, type ApprovalService } from '../approvals/service'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentRunStore } from '../ports/store'
import { type Clock, type IdGenerator } from '../ports/runtime'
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
 * 恢复为 running。超时由服务层标记 expired；中断时把待决记录收敛为 denied。
 * 存储门只是服务与 run 状态机之间的适配层，审批决定全部委托给服务。
 */
export function createStoreApprovalGate(input: {
  previews?: Map<string, string> | undefined
  runStore: AgentRunStore
  ids: IdGenerator
  clock: Clock
  transition(runId: string, next: AgentRunStatus): Promise<void>
  resolveTimeoutMs?: (runId: string) => Promise<number>
}): StoreApprovalGate {
  const service: ApprovalService = createApprovalService({
    store: input.runStore,
    clock: input.clock,
    ids: input.ids
  })

  const liveReviews = new Set<string>()
  const gate: ApprovalGate = {
    async request(request) {
      // 终态 run 不再产生新审批：决定无处消费，pending 行只会成为悬空审计。
      const active = await input.runStore.getRun(request.runId)
      if (!active) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId: request.runId })
      if (isTerminalRunStatus(active.status)) {
        throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
          runId: active.id,
          status: active.status
        })
      }
      const timeoutMs = input.resolveTimeoutMs
        ? await input.resolveTimeoutMs(request.runId)
        : DEFAULT_APPROVAL_TIMEOUT_MS
      let pending: string | undefined
      const result = await service
        .request({
          ...request,
          timeoutMs,
          onPending: async (id) => {
            pending = id
            if (request.reviewKind && request.preview?.trim()) {
              liveReviews.add(id)
              input.previews?.set(id, request.preview)
            }
            const waiting = await input.runStore.getRun(request.runId)
            if (waiting && waiting.status === 'running') {
              await input.transition(request.runId, 'waiting_approval')
            }
          }
        })
        .finally(() => {
          if (pending) {
            liveReviews.delete(pending)
            input.previews?.delete(pending)
          }
        })
      const current = await input.runStore.getRun(request.runId)
      if (current && current.status === 'waiting_approval') {
        await input.transition(request.runId, 'running')
      }
      return result
    }
  }

  return {
    gate,
    async decide(approvalId, decision) {
      const approval = await input.runStore.getApproval(approvalId)
      if (
        decision === 'approved' &&
        approval?.status === 'pending' &&
        approval.reviewKind &&
        (!liveReviews.has(approvalId) ||
          (input.previews !== undefined && !input.previews.get(approvalId)?.trim()))
      ) {
        throw new AgentRuntimeError('AGENT_APPROVAL_EXPIRED', { approvalId })
      }
      return service.decide(approvalId, decision)
    }
  }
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
