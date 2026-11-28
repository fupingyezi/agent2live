import {
  AgentRuntimeError,
  type AgentRunStore,
  type ApprovalProofBindings,
  type ApprovalProofRecord,
  type Clock,
  type IdGenerator,
  type PendingApproval
} from '../contracts'

/** proof 从铸造起的有效期；与默认审批超时一致，避免证明比审批本身活得更久。 */
export const DEFAULT_APPROVAL_PROOF_TTL_MS = 600_000

/** 超时轮询间隔；注入时钟与真实时间任一到达截止都会触发。 */
const TIMEOUT_POLL_MS = 10

/** 请求时由服务端计算的绑定值；客户端只提交决定，不参与这些字段。 */
export interface ApprovalRequestInput {
  runId: string
  /** 已落库的调用记录 id；审批行必须引用它才能与执行审计对账。 */
  toolCallRecordId: string
  toolId: string
  /** provider 调用 id，proof 绑定它并在消费时逐字比对。 */
  toolCallId: string
  inputHash: string
  stateHash: string
  contentHash: string
  requiresProof: boolean
  timeoutMs: number
  signal: AbortSignal
  /** 审批行落库后、开始等待前的回调；宿主用来把 run 推进到等待态。 */
  onPending?: (approvalId: string) => Promise<void>
}

export interface ApprovalDecisionResult {
  decision: 'approved' | 'denied'
  proofId: string | null
}

export interface ApprovalService {
  request(input: ApprovalRequestInput): Promise<ApprovalDecisionResult>
  decide(approvalId: string, decision: 'approved' | 'denied'): Promise<{ proofId: string | null }>
  consumeProof(proofId: string, bindings: ApprovalProofBindings): Promise<void>
  getApproval(approvalId: string): Promise<PendingApproval | null>
}

/** 等待结果是内部信号：超时与中断要分别收敛审批行，成功决定直接携带 proof。 */
interface WaitOutcome {
  decision: 'approved' | 'denied'
  proofId: string | null
  timedOut: boolean
  aborted: boolean
}

/**
 * 审批服务：请求落库后挂起等待，决定只写库存值，超时与中断各自收敛。
 * proof 只能由 decide 依据审批行已存的绑定铸造，模型与客户端没有铸造入口。
 */
export function createApprovalService(input: {
  store: AgentRunStore
  clock: Clock
  ids: IdGenerator
  proofTtlMs?: number
}): ApprovalService {
  const waiters = new Map<string, (outcome: WaitOutcome) => void>()
  const deciding = new Set<string>()
  const proofTtlMs = input.proofTtlMs ?? DEFAULT_APPROVAL_PROOF_TTL_MS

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
        settle({ decision: 'denied', proofId: null, timedOut: false, aborted: true })
      }
      waiters.set(approvalId, settle)
      cancel = () => {
        settle({ decision: 'denied', proofId: null, timedOut: false, aborted: false })
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setInterval(() => {
        if (input.clock.now() >= deadline || Date.now() >= wallDeadline) {
          settle({ decision: 'denied', proofId: null, timedOut: true, aborted: false })
        }
      }, TIMEOUT_POLL_MS)
    })
    return { promise, cancel }
  }

  /** proof 绑定审批行落库的 hash；缺任何一项都说明审批没有可验证的绑定。 */
  async function mintProof(approval: PendingApproval): Promise<string> {
    const { stateHash, contentHash, toolCallId } = approval
    if (toolCallId.length === 0 || stateHash === null || contentHash === null) {
      throw new AgentRuntimeError('AGENT_APPROVAL_PROOF_INVALID', { approvalId: approval.id })
    }
    const proofId = input.ids.next('agentApprovalProof')
    const now = input.clock.now()
    const proof: ApprovalProofRecord = {
      id: proofId,
      approvalId: approval.id,
      toolCallId,
      stateHash,
      contentHash,
      status: 'minted',
      createdAt: now,
      expiresAt: now + proofTtlMs,
      consumedAt: null
    }
    await input.store.createApprovalProof(proof)
    return proofId
  }

  async function request(requestInput: ApprovalRequestInput): Promise<ApprovalDecisionResult> {
    // 截止时间必须在任何 await 之前计算：调用方可能在请求落库期间推进时钟。
    const deadline = input.clock.now() + requestInput.timeoutMs
    const wallDeadline = Date.now() + requestInput.timeoutMs
    const approvalId = input.ids.next('agentApproval')
    const waiting = waitForDecision(approvalId, deadline, wallDeadline, requestInput.signal)
    try {
      await input.store.createApproval({
        id: approvalId,
        runId: requestInput.runId,
        toolCallRecordId: requestInput.toolCallRecordId,
        toolId: requestInput.toolId,
        toolCallId: requestInput.toolCallId,
        status: 'pending',
        requiresProof: requestInput.requiresProof,
        inputHash: requestInput.inputHash,
        stateHash: requestInput.stateHash,
        contentHash: requestInput.contentHash,
        createdAt: input.clock.now(),
        resolvedAt: null
      })
    } catch (error) {
      waiting.cancel()
      throw error
    }
    if (requestInput.onPending) await requestInput.onPending(approvalId)
    const outcome = await waiting.promise
    if (outcome.aborted) {
      // 中断按拒绝收敛，避免重启后残留可被再次决策的 pending 行。
      await input.store.resolveApproval(approvalId, 'denied')
      throw new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: requestInput.runId })
    }
    if (outcome.timedOut) await input.store.expireApproval(approvalId)
    return { decision: outcome.decision, proofId: outcome.proofId }
  }

  async function decide(
    approvalId: string,
    decision: 'approved' | 'denied'
  ): Promise<{ proofId: string | null }> {
    if (deciding.has(approvalId)) {
      throw new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
    }
    deciding.add(approvalId)
    try {
      const approval = await input.store.getApproval(approvalId)
      if (!approval || approval.status !== 'pending') {
        throw new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
      }
      if (decision === 'denied') {
        await input.store.resolveApproval(approvalId, 'denied')
        waiters.get(approvalId)?.({ decision: 'denied', proofId: null, timedOut: false, aborted: false })
        return { proofId: null }
      }
      // 先铸 proof 再落审批结果：铸造失败时审批保持 pending，调用方收到明确错误。
      const proofId = approval.requiresProof ? await mintProof(approval) : null
      await input.store.resolveApproval(approvalId, 'approved')
      waiters.get(approvalId)?.({ decision: 'approved', proofId, timedOut: false, aborted: false })
      return { proofId }
    } finally {
      deciding.delete(approvalId)
    }
  }

  return {
    request,
    decide,
    async consumeProof(proofId, bindings) {
      await input.store.consumeApprovalProof(proofId, bindings)
    },
    getApproval: (approvalId) => input.store.getApproval(approvalId)
  }
}
