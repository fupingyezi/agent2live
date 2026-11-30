import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getAgentRun,
  queryKeys,
  streamAgentRun,
  type AgentRunDto,
  type AgentRunStreamItem
} from '@studio/api'

export interface WorkbenchAgentRunState {
  run: AgentRunDto | null
  streamStatus: 'idle' | 'connecting' | 'streaming' | 'finished' | 'error'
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

/** 工作台只消费共享 AgentRun SSE；终态后查询 run 作为结果事实来源。 */
export function useWorkbenchAgentRun(runId: string | null | undefined): WorkbenchAgentRunState {
  const queryClient = useQueryClient()
  const [streamStatus, setStreamStatus] = useState<WorkbenchAgentRunState['streamStatus']>('idle')
  const [progress, setProgress] = useState<number | null>(null)
  const query = useQuery({
    queryKey: queryKeys.agentRun(runId ?? 'none'),
    queryFn: ({ signal }) => getAgentRun(runId!, signal),
    enabled: Boolean(runId),
    refetchInterval: (current) => {
      const status = current.state.data?.status
      return status && status !== 'queued' && status !== 'running' ? false : 1000
    }
  })

  useEffect(() => {
    if (!runId) {
      setStreamStatus('idle')
      setProgress(null)
      return
    }
    const controller = new AbortController()
    const events: AgentRunStreamItem[] = []
    setStreamStatus('connecting')
    setProgress(null)
    void streamAgentRun(
      runId,
      0,
      (item) => {
        if (item.kind === 'finished') {
          setStreamStatus('finished')
          void queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) })
          return
        }
        events.push(item)
        setProgress(phaseProgress(events))
        setStreamStatus('streaming')
      },
      controller.signal
    ).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setStreamStatus('error')
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) })
      if (error instanceof Error) setProgress(null)
    })
    return () => controller.abort()
  }, [queryClient, runId])

  return {
    run: query.data ?? null,
    streamStatus,
    progress
  }
}
