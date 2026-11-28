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
  function buildProof(approval: PendingApproval): ApprovalProofRecord {
    const { stateHash, contentHash, toolCallId } = approval
    if (toolCallId.length === 0 || stateHash === null || contentHash === null) {
      throw new AgentRuntimeError('AGENT_APPROVAL_PROOF_INVALID', { approvalId: approval.id })
    }
    const now = input.clock.now()
    return {
      id: input.ids.next('agentApprovalProof'),
      approvalId: approval.id,
      toolCallId,
      stateHash,
      contentHash,
      status: 'minted',
      createdAt: now,
      expiresAt: now + proofTtlMs,
      consumedAt: null
    }
  }

  /**
   * 超时与中断都可能与 decide 竞争：条件更新未命中说明审批已由并发决定落定。
   * 此时按审批行与已铸 proof 对账，调用方结果不能与审计行相反。
   */
  async function settleFromStoredApproval(approvalId: string): Promise<ApprovalDecisionResult> {
    const approval = await input.store.getApproval(approvalId)
    if (approval?.status !== 'approved') return { decision: 'denied', proofId: null }
    const proof = approval.requiresProof ? await input.store.findApprovalProofByApproval(approvalId) : null
    return { decision: 'approved', proofId: proof?.id ?? null }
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
    if (requestInput.onPending) {
      try {
        await requestInput.onPending(approvalId)
      } catch (error) {
        // 宿主未能进入等待态时不能留下永久 pending 行；清理用条件更新，
        // 已由并发决定接收的行保持原结果，清理失败也不能掩盖原始错误。
        waiting.cancel()
        try {
          await input.store.resolveApprovalWithProof(approvalId, 'denied', null)
        } catch {
          // 行已被并发决定或存储不可用；原错误优先向上抛出。
        }
        throw error
      }
    }
    const outcome = await waiting.promise
    if (outcome.aborted) {
      // 中断只动 pending 行：并发决定已经落定时按落定结果对账，不能把取消当决定写回。
      const resolution = await input.store.resolveApprovalWithProof(approvalId, 'denied', null)
      if (resolution.kind === 'resolved') {
        throw new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: requestInput.runId })
      }
      return settleFromStoredApproval(approvalId)
    }
    if (outcome.timedOut) {
      await input.store.expireApproval(approvalId)
      return settleFromStoredApproval(approvalId)
    }
    return { decision: outcome.decision, proofId: outcome.proofId }
  }

  /** 非 pending 行不返回证明：过期映射为专用错误码，其余已决状态按不存在处理。 */
  function notPendingError(approvalId: string, status: PendingApproval['status'] | null): AgentRuntimeError {
    if (status === 'expired') return new AgentRuntimeError('AGENT_APPROVAL_EXPIRED', { approvalId })
    return new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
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
      if (!approval) throw new AgentRuntimeError('AGENT_APPROVAL_NOT_FOUND', { approvalId })
      if (approval.status !== 'pending') throw notPendingError(approvalId, approval.status)
      // proof 行在事务前构造：绑定缺失时抛错且审批保持 pending，事务内只做写入。
      const proof = decision === 'approved' && approval.requiresProof ? buildProof(approval) : null
      const resolution = await input.store.resolveApprovalWithProof(approvalId, decision, proof)
      if (resolution.kind === 'not_pending') throw notPendingError(approvalId, resolution.status)
      const proofId = proof?.id ?? null
      waiters.get(approvalId)?.({ decision, proofId, timedOut: false, aborted: false })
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
