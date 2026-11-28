import { AgentRuntimeError } from '../contracts'

export interface StepInputs {
  steers: string[]
  injected: string[]
}

export interface RunInbox {
  pushSteer(text: string): void
  pushInject(text: string): void
  claim(): StepInputs
  size(): number
}

export function createRunInbox(capacity = 16): RunInbox {
  const steers: string[] = []
  const injected: string[] = []
  const size = (): number => steers.length + injected.length
  const guard = (): void => {
    if (size() >= capacity) throw new AgentRuntimeError('AGENT_INBOX_FULL', { capacity })
  }
  return {
    pushSteer(text) {
      guard()
      steers.push(text)
    },
    pushInject(text) {
      guard()
      injected.push(text)
    },
    claim() {
      return { steers: steers.splice(0), injected: injected.splice(0) }
    },
    size
  }
}
