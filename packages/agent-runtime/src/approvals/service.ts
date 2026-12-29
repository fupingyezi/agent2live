import type { ApprovalReviewKind } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentRunStore, type PendingApproval } from '../ports/store'
import { type Clock, type IdGenerator } from '../ports/runtime'

/** 超时轮询间隔；注入时钟与真实时间任一到达截止都会触发。 */
const TIMEOUT_POLL_MS = 10

/** 请求时由服务端计算的绑定值；客户端只提交决定，不参与这些字段。 */
export interface ApprovalRequestInput {
  runId: string
  /** 已落库的调用记录 id；审批行必须引用它才能与执行审计对账。 */
  toolCallRecordId: string
  toolId: string
  /** provider 调用 id，绑定到审批行与调用审计。 */
  toolCallId: string
  inputHash: string
  reviewKind?: ApprovalReviewKind
  timeoutMs: number
  signal: AbortSignal
  /** 审批行落库后、开始等待前的回调；宿主用来把 run 推进到等待态。 */
  onPending?: (approvalId: string) => Promise<void>
}

export interface ApprovalDecisionResult {
  decision: 'approved' | 'denied'
}

export interface ApprovalService {
  request(input: ApprovalRequestInput): Promise<ApprovalDecisionResult>
  decide(approvalId: string, decision: 'approved' | 'denied'): Promise<void>
  getApproval(approvalId: string): Promise<PendingApproval | null>
}

/** 等待结果是内部信号：超时与中断要分别收敛审批行。 */
interface WaitOutcome {
  decision: 'approved' | 'denied'
  timedOut: boolean
  aborted: boolean
}

function approvalRecord(
  approvalId: string,
  requestInput: ApprovalRequestInput,
  now: number
): PendingApproval {
  return {
    id: approvalId,
    runId: requestInput.runId,
    toolCallRecordId: requestInput.toolCallRecordId,
    toolId: requestInput.toolId,
    toolCallId: requestInput.toolCallId,
    status: 'pending',
    ...(requestInput.reviewKind ? { reviewKind: requestInput.reviewKind } : {}),
    inputHash: requestInput.inputHash,
    createdAt: now,
    resolvedAt: null
  }
}

/**
 * 审批服务：请求落库后挂起等待，决定只写库存值，超时与中断各自收敛。
 * 模型与客户端只能提交决定，不能修改审批绑定。
 */
export function createApprovalService(input: {
  store: AgentRunStore
  clock: Clock
  ids: IdGenerator
}): ApprovalService {
  const waiters = new Map<string, (outcome: WaitOutcome) => void>()
  const deciding = new Set<string>()

  /**
   * 等待的注册与清理都走同一张表；取消只用于请求未能落库时摘除等待者。
   * 截止时间同时用注入时钟与真实时间度量：时钟推进触发超时，时钟静止时也不会永久挂起。
   */
  function waitForDecision(
    approvalId: string,
    deadline: number,
    wallDeadline: number,
    signal: AbortSignal
  ): { promise: Promise<WaitOutcome>; cancel(): void } {
    let cancel = (): void => undefined
    const promise = new Promise<WaitOutcome>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setInterval> | undefined
      function cleanup(): void {
        if (timer !== undefined) clearInterval(timer)
        signal.removeEventListener('abort', onAbort)
        if (waiters.get(approvalId) === settle) waiters.delete(approvalId)
      }
      function settle(outcome: WaitOutcome): void {
        if (settled) return
        settled = true
        cleanup()
        resolve(outcome)
      }
      function onAbort(): void {
        settle({ decision: 'denied', timedOut: false, aborted: true })
      }
      waiters.set(approvalId, settle)
      cancel = () => {
        settle({ decision: 'denied', timedOut: false, aborted: false })
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setInterval(() => {
        if (input.clock.now() >= deadline || Date.now() >= wallDeadline) {
          settle({ decision: 'denied', timedOut: true, aborted: false })
        }
      }, TIMEOUT_POLL_MS)
    })
    return { promise, cancel }
  }

  /**
   * 超时与中断都可能与 decide 竞争：条件更新未命中说明审批已由并发决定落定。
   * 此时按审批行对账，调用方结果不能与审计行相反。
   */
  async function settleFromStoredApproval(approvalId: string): Promise<ApprovalDecisionResult> {
    const approval = await input.store.getApproval(approvalId)
    return { decision: approval?.status === 'approved' ? 'approved' : 'denied' }
  }

  async function request(requestInput: ApprovalRequestInput): Promise<ApprovalDecisionResult> {
    // 截止时间必须在任何 await 之前计算：调用方可能在请求落库期间推进时钟。
    const deadline = input.clock.now() + requestInput.timeoutMs
    const wallDeadline = Date.now() + requestInput.timeoutMs
    const approvalId = input.ids.next('agentApproval')
    const waiting = waitForDecision(approvalId, deadline, wallDeadline, requestInput.signal)
    try {
      await input.store.createApproval(approvalRecord(approvalId, requestInput, input.clock.now()))
    } catch (error) {
      waiting.cancel()
      throw error
    }
    if (requestInput.onPending) {
      try {
        await requestInput.onPending(approvalId)
      } catch (error) {
        // 宿主未能进入等待态时不能留下永久 pending 行；清理用条件更新，
        // 已由并发决定接收的行保持原结果，清理失败也不能掩盖原始错误。
        waiting.cancel()
        try {
          await input.store.resolveApproval(approvalId, 'denied')
        } catch {
          // 行已被并发决定或存储不可用；原错误优先向上抛出。
        }
        throw error
      }
    }
    const outcome = await waiting.promise
    if (outcome.aborted) {
      // 中断只动 pending 行：并发决定已经落定时按落定结果对账，不能把取消当决定写回。
      const resolution = await input.store.resolveApproval(approvalId, 'denied')
      if (resolution.kind === 'resolved') {
        throw new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: requestInput.runId })
      }
      return settleFromStoredApproval(approvalId)
    }
    if (outcome.timedOut) {
      await input.store.expireApproval(approvalId)
      return settleFromStoredApproval(approvalId)
    }
    return { decision: outcome.decision }
  }

  /** 过期映射为专用错误码，其余非 pending 状态按不存在处理。 */
  function notPendingError(approvalId: string, status: PendingApproval['status'] | null): AgentRuntimeError {
    if (status === 'expired') return new AgentRuntimeError('AGENT_APPROVAL_EXPIRED', { approvalId })
    return new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
  }

  async function decide(approvalId: string, decision: 'approved' | 'denied'): Promise<void> {
    if (deciding.has(approvalId)) {
      throw new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
    }
    deciding.add(approvalId)
    try {
      const approval = await input.store.getApproval(approvalId)
      if (!approval) throw new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
      if (approval.status !== 'pending') throw notPendingError(approvalId, approval.status)
      const resolution = await input.store.resolveApproval(approvalId, decision)
      if (resolution.kind === 'not_pending') throw notPendingError(approvalId, resolution.status)
      waiters.get(approvalId)?.({ decision, timedOut: false, aborted: false })
    } finally {
      deciding.delete(approvalId)
    }
  }

  return {
    request,
    decide,
    getApproval: (approvalId) => input.store.getApproval(approvalId)
  }
}
