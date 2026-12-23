import { useAgentRun, type AgentRunStreamStatus } from '@renderer/shared'
import { runProgressOf } from '@studio/agent-run'
import type { AgentRunDto, AgentRunStreamItem } from '@studio/api'

export interface WorkbenchAgentRunState {
  run: AgentRunDto | null
  events: AgentRunStreamItem[]
  streamStatus: AgentRunStreamStatus
  progress: number | null
}

/** 工作台回放与重连复用共享运行 hook；进度只读共享运行事件里显式给出的数值。 */
export function useWorkbenchAgentRun(runId: string | null | undefined): WorkbenchAgentRunState {
  const { run, events, status } = useAgentRun(runId)

  return {
    run: run ?? null,
    events,
    streamStatus: status,
    progress: runProgressOf(events)
  }
}
