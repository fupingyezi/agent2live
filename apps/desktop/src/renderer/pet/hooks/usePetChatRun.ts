import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { replyTextFromRunEvents, useAgentRun, type AgentRunStreamStatus } from '@renderer/shared'
import { startPetChatRun } from '../api'

export type PetChatRunStatus = 'idle' | 'sending' | 'thinking' | 'streaming' | 'done' | 'error'

export interface PetChatRunModel {
  connectionId: string
  modelId: string
}

export interface UsePetChatRunOptions {
  petId: string
  sessionId: string | null
  model: PetChatRunModel | null
  onStarted?(sessionId: string, input: { runId: string; text: string }): void
  onSettled?(): void | Promise<void>
}

export interface PetChatRunController {
  status: PetChatRunStatus
  text: string
  error: string | null
  /** 终态后的会话刷新已完成，展示交回持久化消息。 */
  settled: boolean
  send(message: string): Promise<void>
  retry(): Promise<void>
}

function statusOf(sending: boolean, runStatus: AgentRunStreamStatus): PetChatRunStatus {
  if (sending) return 'sending'
  if (runStatus === 'connecting') return 'thinking'
  if (runStatus === 'streaming' || runStatus === 'reconnecting') return 'streaming'
  if (runStatus === 'finished') return 'done'
  if (runStatus === 'error') return 'error'
  return 'idle'
}

/** 桌宠快捷聊天与完整面板共用的一轮对话；流式文本来自共享运行事件。 */
export function usePetChatRun(options: UsePetChatRunOptions): PetChatRunController {
  const [runId, setRunId] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [settledRunId, setSettledRunId] = useState<string | null>(null)
  const lastMessage = useRef('')
  const settled = useRef<string | null>(null)
  const onStarted = useRef(options.onStarted)
  const onSettled = useRef(options.onSettled)
  onStarted.current = options.onStarted
  onSettled.current = options.onSettled

  const run = useAgentRun(runId)
  const text = useMemo(() => replyTextFromRunEvents(run.events), [run.events])

  const send = useCallback(
    async (message: string): Promise<void> => {
      const submitted = message.trim()
      if (submitted.length === 0 || sending) return
      lastMessage.current = submitted
      setError(null)
      setSending(true)
      setSettledRunId(null)
      // 先清空上一轮 runId，避免新运行建立前继续展示上一轮回复事件。
      setRunId(null)
      try {
        const started = await startPetChatRun(options.petId, {
          message: submitted,
          ...(options.sessionId === null ? {} : { sessionId: options.sessionId }),
          ...(options.model === null ? {} : { provider: options.model }),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
        })
        onStarted.current?.(started.sessionId, { runId: started.runId, text: submitted })
        setRunId(started.runId)
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : '发送失败')
        setRunId(null)
      } finally {
        setSending(false)
      }
    },
    [options.model, options.petId, options.sessionId, sending]
  )

  const retry = useCallback(async (): Promise<void> => {
    if (lastMessage.current.length === 0) return
    await send(lastMessage.current)
  }, [send])

  useEffect(() => {
    if (runId === null) return
    if (run.status !== 'finished' && run.status !== 'error') return
    if (settled.current === runId) return
    settled.current = runId
    void Promise.resolve(onSettled.current?.()).finally(() => setSettledRunId(runId))
  }, [run.status, runId])

  return {
    status: statusOf(sending, run.status),
    text,
    error: error ?? run.error?.message ?? null,
    settled: runId !== null && settledRunId === runId,
    send,
    retry
  }
}
