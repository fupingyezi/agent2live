export interface ApprovalRequest {
  runId: string
  toolCallRecordId: string
  toolId: string
  inputHash: string
  signal: AbortSignal
}

export interface ApprovalGate {
  request(input: ApprovalRequest): Promise<'approved' | 'denied'>
}
