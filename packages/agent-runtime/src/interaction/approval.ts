import type { ApprovalReviewKind } from '@agent2live/contracts'

/** 审批请求的权威绑定：hash 由循环在请求时计算，客户端只回传决定本身。 */
export interface ApprovalRequest {
  preview?: string
  reviewKind?: ApprovalReviewKind
  runId: string
  toolCallRecordId: string
  toolId: string
  /** provider 生成的调用 id，绑定到审批行与调用审计。 */
  toolCallId: string
  inputHash: string
  signal: AbortSignal
}

/** 审批只返回用户的决定；执行前重验由循环按当前状态完成。 */
export interface ApprovalResult {
  decision: 'approved' | 'denied'
}

export interface ApprovalGate {
  request(input: ApprovalRequest): Promise<ApprovalResult>
}
