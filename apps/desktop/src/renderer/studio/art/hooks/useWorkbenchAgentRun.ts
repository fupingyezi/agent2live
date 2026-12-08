import { useAgentRun, type AgentRunStreamStatus } from '@studio/agent-run'
import type { AgentRunDto, AgentRunStreamItem } from '@studio/api'

export interface WorkbenchAgentRunState {
  run: AgentRunDto | null
  streamStatus: AgentRunStreamStatus
  progress: number | null
}

function phaseProgress(events: AgentRunStreamItem[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.kind !== 'live' || event.event.kind !== 'status') continue
    const payload = event.event.payload
    if (!payload || typeof payload !== 'object' || !('phase' in payload)) continue
    switch (payload.phase) {
      case 'thinking':
        return 50
      default:
        return 20
    }
  }
  return null
}

/** 工作台回放与重连完全复用共享运行 hook；这里只补充兼容旧 UI 的阶段进度。 */
export function useWorkbenchAgentRun(runId: string | null | undefined): WorkbenchAgentRunState {
  const { run, events, status } = useAgentRun(runId)

  return {
    run: run ?? null,
    streamStatus: status,
    progress: phaseProgress(events)
  }
}
