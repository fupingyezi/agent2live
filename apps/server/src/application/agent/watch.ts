import { isTerminalRunStatus } from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'

type AgentRunReader = (runId: string) => Promise<AgentRunRecord | null>

export type AgentRunWaitResult =
  | { kind: 'terminal'; run: AgentRunRecord }
  | { kind: 'missing' }
  | { kind: 'deadline' }

export interface WatchAgentRunUntilTerminalInput {
  runId: string
  maxWallTimeMs: number
  getRun: AgentRunReader
  graceMs?: number
  pollIntervalMs?: number
  now?(): number
  delay?(ms: number): Promise<void>
  onPending?(run: AgentRunRecord): void | Promise<void>
}

const DEFAULT_GRACE_MS = 30_000

const DEFAULT_POLL_INTERVAL_MS = 100

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 终态等待以 contracts 状态集合为唯一依据，超时只返回结果，不改写运行状态。 */
export async function watchAgentRunUntilTerminal(
  input: WatchAgentRunUntilTerminalInput
): Promise<AgentRunWaitResult> {
  const now = input.now ?? Date.now
  const delay = input.delay ?? defaultDelay
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const deadline = now() + input.maxWallTimeMs + (input.graceMs ?? DEFAULT_GRACE_MS)
  let run = await input.getRun(input.runId)
  if (run === null) return { kind: 'missing' }

  while (!isTerminalRunStatus(run.status)) {
    await input.onPending?.(run)
    if (now() >= deadline) return { kind: 'deadline' }
    await delay(pollIntervalMs)
    const next = await input.getRun(input.runId)
    if (next === null) return { kind: 'missing' }
    run = next
  }
  return { kind: 'terminal', run }
}
