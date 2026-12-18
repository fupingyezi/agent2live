import { isTerminalRunStatus } from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'

type AgentRunReader = (runId: string) => Promise<AgentRunRecord | null>

export type AgentRunWaitResult = { kind: 'terminal'; run: AgentRunRecord } | { kind: 'missing' }

export interface WatchAgentRunUntilTerminalInput {
  runId: string
  getRun: AgentRunReader
  pollIntervalMs?: number
  delay?(ms: number): Promise<void>
  onPending?(run: AgentRunRecord): void | Promise<void>
}

const DEFAULT_POLL_INTERVAL_MS = 100

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 终态等待以 contracts 状态集合为唯一依据；run 自身没有墙钟上限，watcher 只等终态。 */
export async function watchAgentRunUntilTerminal(
  input: WatchAgentRunUntilTerminalInput
): Promise<AgentRunWaitResult> {
  const delay = input.delay ?? defaultDelay
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  let run = await input.getRun(input.runId)
  if (run === null) return { kind: 'missing' }
  while (!isTerminalRunStatus(run.status)) {
    await input.onPending?.(run)
    await delay(pollIntervalMs)
    const next = await input.getRun(input.runId)
    if (next === null) return { kind: 'missing' }
    run = next
  }
  return { kind: 'terminal', run }
}
