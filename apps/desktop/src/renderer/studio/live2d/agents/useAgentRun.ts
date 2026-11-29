import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { SSE_BACKOFF_MS } from '@studio/api'
import { live2dKeys } from '../api/keys'
import { getAgentRun } from '../api/queries'
import type { AgentRunDto } from '../api/types'
import { streamAgentRun, type AgentRunStreamItem } from './agent-run-events'

export type AgentRunStreamStatus = 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'finished' | 'error'

export interface UseAgentRunResult {
  run: AgentRunDto | undefined
  events: AgentRunStreamItem[]
  status: AgentRunStreamStatus
  error: Error | null
}

const MAX_STREAM_ATTEMPTS = 6
const RUN_STATUS_KINDS = new Set([
  'status',
  'tool.call.requested',
  'tool.call.decided',
  'tool.call.completed',
  'error'
])

/** 非终态没有可靠终止事件时按固定间隔对账，等待态进入或离开都无需额外 durable 事件。 */
export const ACTIVE_RUN_REFETCH_MS = 1000

const TERMINAL_STATUS_KINDS = new Set(['completed', 'failed', 'cancelled', 'unknown_outcome'])

export function agentRunRefetchInterval(status: string | undefined): number | false {
  if (!status || TERMINAL_STATUS_KINDS.has(status)) return false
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

/**
 * 运行状态走查询，事件走 SSE：查询是事实来源，事件只负责增量展示和触发刷新。
 * 断线时用最后消费的 durable seq 续读，终止帧到达后不再重连。
 */
export function useAgentRun(runId: string | null | undefined): UseAgentRunResult {
  const queryClient = useQueryClient()
  const [events, setEvents] = useState<AgentRunStreamItem[]>([])
  const [status, setStatus] = useState<AgentRunStreamStatus>('idle')
  const [error, setError] = useState<Error | null>(null)
  const lastSeqRef = useRef(0)
  const finishedRef = useRef(false)

  const query = useQuery({
    queryKey: live2dKeys.agentRun(runId ?? ''),
    queryFn: ({ signal }) => {
      if (!runId) throw new Error('agent run id is missing')
      return getAgentRun(runId, signal)
    },
    enabled: Boolean(runId),
    refetchInterval: (current) => agentRunRefetchInterval(current.state.data?.status)
  })

  useEffect(() => {
    lastSeqRef.current = 0
    finishedRef.current = false
    setEvents([])
    setError(null)
    if (!runId) {
      setStatus('idle')
      return
    }

    const controller = new AbortController()
    setStatus('connecting')

    const handleItem = (item: AgentRunStreamItem): void => {
      if (item.kind === 'finished') {
        finishedRef.current = true
        setStatus('finished')
        void queryClient.invalidateQueries({ queryKey: live2dKeys.agentRun(runId) })
        return
      }
      setStatus((current) => (current === 'finished' ? current : 'streaming'))
      setEvents((current) => [...current, item])
      if (item.kind === 'durable') lastSeqRef.current = item.event.seq
      if (RUN_STATUS_KINDS.has(item.event.kind)) {
        void queryClient.invalidateQueries({ queryKey: live2dKeys.agentRun(runId) })
        void queryClient.invalidateQueries({ queryKey: live2dKeys.pendingApproval(runId) })
      }
    }

    const consume = async (): Promise<void> => {
      let attempt = 0
      let lastError: Error | null = null
      while (!controller.signal.aborted) {
        setStatus(attempt === 0 ? 'connecting' : 'reconnecting')
        try {
          await streamAgentRun(runId, lastSeqRef.current, handleItem, controller.signal)
          if (finishedRef.current || controller.signal.aborted) return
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

    void consume()
    return () => controller.abort()
  }, [runId, queryClient])

  return { run: query.data, events, status, error }
}
