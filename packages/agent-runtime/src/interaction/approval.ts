import type { ApprovalProofBindings } from '../contracts'

/** 审批请求的权威绑定：hash 由循环在请求时计算，客户端只回传决定本身。 */
export interface ApprovalRequest {
  runId: string
  toolCallRecordId: string
  toolId: string
  /** provider 生成的调用 id；proof 绑定它，跨重启仍可校验。 */
  toolCallId: string
  inputHash: string
  stateHash: string
  contentHash: string
  requiresProof: boolean
  signal: AbortSignal
}

/** 决定与证明一体返回：proof 只在 approved 且审批要求时存在。 */
export interface ApprovalResult {
  decision: 'approved' | 'denied'
  proofId: string | null
}

export interface ApprovalGate {
  request(input: ApprovalRequest): Promise<ApprovalResult>
  /** 单次消费 proof；未实现的门视为无法提供证明，需要 proof 的调用会被拒绝。 */
  consumeProof?(proofId: string, bindings: ApprovalProofBindings): Promise<void>
}
