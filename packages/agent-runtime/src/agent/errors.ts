export class AgentRuntimeError extends Error {
  constructor(
    readonly code: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(code)
    this.name = 'AgentRuntimeError'
  }
}
