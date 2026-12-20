import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import {
  getAgentRun,
  getAgentRunHistory,
  queryKeys,
  SSE_BACKOFF_MS,
  streamAgentRun,
  type AgentRunDto,
  type AgentRunEventCursor,
  type AgentRunStreamItem
} from '../api'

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
export const ACTIVE_RUN_REFETCH_MS = 1000

export function agentRunRefetchInterval(status: AgentRunStatus | undefined): number | false {
  if (!status || isTerminalRunStatus(status)) return false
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

    // 游标水位：lastSeq = N 表示 seq <= N 的事件已可靠进入 events 状态，
    // lastHash 对应链上最后一条已提交事件；从 query cache 恢复，重挂载不回到 0。
    const cursorKey = queryKeys.agentRunCursor(runId)
    const storedCursor = queryClient.getQueryData<AgentRunEventCursor>(cursorKey)
    let cursor: AgentRunEventCursor =
      storedCursor !== undefined && storedCursor.runId === runId
        ? storedCursor
        : { runId, lastSeq: 0, lastHash: null }
    let queuedCursor: AgentRunEventCursor | null = null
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
      const nextCursor = queuedCursor
      queuedCursor = null
      // 数据提交与水位推进同批次：先写 events，再推进并持久化游标。
      setEvents((current) => [...current, ...batch])
      if (nextCursor !== null) {
        cursor = nextCursor
        queryClient.setQueryData(cursorKey, cursor)
      }
    }

    const queue = (item: AgentRunStreamItem): void => {
      // 已确认入水位的帧直接丢弃，避免重连/历史回放导致重复渲染。
      if (item.kind === 'durable' && item.event.seq <= cursor.lastSeq) return
      if (item.kind === 'durable') {
        queuedCursor = { runId, lastSeq: item.event.seq, lastHash: item.event.eventHash }
      }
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
      if (STATUS_EVENT_KINDS.has(item.event.kind)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.agentRun(runId) })
      }
    }

    const loadAndConsume = async (): Promise<void> => {
      try {
        const history = await getAgentRunHistory(runId, 0, controller.signal)
        if (controller.signal.aborted) return
        // history 是完整快照：以快照尾重建水位，避免信任过期游标；数据与水位同批次写入。
        const last = history.at(-1)
        const base: AgentRunEventCursor = {
          runId,
          lastSeq: last?.seq ?? 0,
          lastHash: last?.eventHash ?? null
        }
        setEvents(history.map((event) => ({ kind: 'durable', event })))
        cursor = base
        queuedCursor = null
        queryClient.setQueryData(cursorKey, base)
      } catch {
        // 历史快照失败时从已恢复的游标续，而不是归零重放。
      }
      await consume()
    }

    const consume = async (): Promise<void> => {
      let attempt = 0
      let lastError: Error | null = null
      while (!controller.signal.aborted) {
        setStatus(attempt === 0 ? 'connecting' : 'reconnecting')
        try {
          await streamAgentRun(runId, cursor.lastSeq, handleItem, controller.signal)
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
