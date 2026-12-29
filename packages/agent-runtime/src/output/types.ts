export interface AgentOutputIssue {
  path: string
  code: string
  message: string
}

export interface AgentOutputGuardInput {
  snapshot: unknown
  value: unknown
}

export interface AgentOutputGuardResult {
  ok: boolean
  issues: AgentOutputIssue[]
}
