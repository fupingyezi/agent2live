import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getAgentRun,
  getAgentRunHistory,
  queryKeys,
  SSE_BACKOFF_MS,
  streamAgentRun,
  type AgentRunDto,
  type AgentRunStreamItem
} from '@studio/api'

export type AgentRunStreamStatus = 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'finished' | 'error'

export interface UseAgentRunResult {
  run: AgentRunDto | undefined
  events: AgentRunStreamItem[]
  status: AgentRunStreamStatus
  error: Error | null
}

const MAX_STREAM_ATTEMPTS = 6
const STATUS_EVENT_KINDS = new Set([
  'status',
  'tool.call.requested',
  'tool.call.decided',
  'tool.call.completed',
  'error'
])
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'unknown_outcome'])

export const ACTIVE_RUN_REFETCH_MS = 1000

export function agentRunRefetchInterval(status: string | undefined): number | false {
  if (!status || TERMINAL_STATUSES.has(status)) return false
  return ACTIVE_RUN_REFETCH_MS
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function streamDelay(attempt: number): number {
  return SSE_BACKOFF_MS[Math.min(attempt - 1, SSE_BACKOFF_MS.length - 1)] ?? 15_000
}

/** 运行状态以查询为准，SSE 只增量追加；同一帧内的 live 项一次提交。 */
export function useAgentRun(runId: string | null | undefined): UseAgentRunResult {
  const queryClient = useQueryClient()
  const [events, setEvents] = useState<AgentRunStreamItem[]>([])
  const [status, setStatus] = useState<AgentRunStreamStatus>('idle')
  const [error, setError] = useState<Error | null>(null)

  const query = useQuery({
    queryKey: queryKeys.agentRun(runId ?? ''),
    queryFn: ({ signal }) => {
      if (!runId) throw new Error('agent run id is missing')
      return getAgentRun(runId, signal)
    },
    enabled: Boolean(runId),
    refetchInterval: (current) => agentRunRefetchInterval(current.state.data?.status)
  })

  useEffect(() => {
    setEvents([])
    setError(null)
    if (!runId) {
      setStatus('idle')
      return
    }

    let lastSeq = 0
    let finished = false
    let frame: number | null = null
    let pending: AgentRunStreamItem[] = []
    const controller = new AbortController()
    setStatus('connecting')

    const flush = (): void => {
      frame = null
      if (pending.length === 0) return
      const batch = pending
      pending = []
      setEvents((current) => [...current, ...batch])
    }

    const queue = (item: AgentRunStreamItem): void => {
      pending.push(item)
      if (frame === null) frame = requestAnimationFrame(flush)
    }

    const handleItem = (item: AgentRunStreamItem): void => {
      if (item.kind === 'finished') {
        finished = true
        if (frame !== null) cancelAnimationFrame(frame)
        flush()
        setStatus('finished')
        void queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) })
        return
      }
      setStatus((current) => (current === 'finished' ? current : 'streaming'))
      queue(item)
      if (item.kind === 'durable') lastSeq = item.event.seq
      if (STATUS_EVENT_KINDS.has(item.event.kind)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) })
      }
    }

    const loadAndConsume = async (): Promise<void> => {
      try {
        const history = await getAgentRunHistory(runId, 0, controller.signal)
        if (controller.signal.aborted) return
        if (history.length > 0) {
          setEvents(history.map((event) => ({ kind: 'durable', event })))
          lastSeq = history.at(-1)?.seq ?? 0
        }
      } catch {
        // 历史快照失败时仍从 0 走 SSE 重放，不能因此丢失已有运行记录。
      }
      await consume()
    }

    const consume = async (): Promise<void> => {
      let attempt = 0
      let lastError: Error | null = null
      while (!controller.signal.aborted) {
        setStatus(attempt === 0 ? 'connecting' : 'reconnecting')
        try {
          await streamAgentRun(runId, lastSeq, handleItem, controller.signal)
          if (finished || controller.signal.aborted) return
          lastError = new Error('agent run stream ended before the terminal frame')
        } catch (reason) {
          if (controller.signal.aborted) return
          lastError = reason instanceof Error ? reason : new Error(String(reason))
        }
        attempt += 1
        if (attempt >= MAX_STREAM_ATTEMPTS) {
          setError(lastError)
          setStatus('error')
          return
        }
        await sleep(streamDelay(attempt), controller.signal)
      }
    }

    void loadAndConsume()
    return () => {
      controller.abort()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [queryClient, runId])

  return { run: query.data, events, status, error }
}
