import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { sanitizeAgentContent, useAgentRun, type AgentRunStreamItem } from '@renderer/shared'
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
  onStarted?(sessionId: string): void
  onSettled?(): void | Promise<void>
}

export interface PetChatRunController {
  status: PetChatRunStatus
  text: string
  error: string | null
  send(message: string): Promise<void>
  retry(): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function replyText(events: readonly AgentRunStreamItem[]): string {
  const deltas: string[] = []
  let settled: string | null = null
  for (const item of events) {
    if (item.kind === 'finished') continue
    const payload = item.event.payload
    if (!isRecord(payload) || typeof payload['text'] !== 'string') continue
    if (item.event.kind === 'assistant.message' || payload['kind'] === 'assistant.message') {
      settled = payload['text']
      continue
    }
    if (item.event.kind === 'message.delta') deltas.push(payload['text'])
  }
  return sanitizeAgentContent(settled ?? deltas.join(''))
}

/** 桌宠快捷聊天与完整面板共用的一轮对话；流式文本来自共享运行事件。 */
export function usePetChatRun(options: UsePetChatRunOptions): PetChatRunController {
  const [runId, setRunId] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lastMessage = useRef('')
  const settled = useRef<string | null>(null)
  const onStarted = useRef(options.onStarted)
  const onSettled = useRef(options.onSettled)
  onStarted.current = options.onStarted
  onSettled.current = options.onSettled

  const run = useAgentRun(runId)
  const text = useMemo(() => replyText(run.events), [run.events])

  const send = useCallback(
    async (message: string): Promise<void> => {
      const submitted = message.trim()
      if (submitted.length === 0 || sending) return
      lastMessage.current = submitted
      setError(null)
      setSending(true)
      try {
        const started = await startPetChatRun(options.petId, {
          message: submitted,
          ...(options.sessionId === null ? {} : { sessionId: options.sessionId }),
          ...(options.model === null ? {} : { provider: options.model }),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
        })
        onStarted.current?.(started.sessionId)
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
    void onSettled.current?.()
  }, [run.status, runId])

  const status: PetChatRunStatus = sending
    ? 'sending'
    : run.status === 'connecting'
      ? 'thinking'
      : run.status === 'streaming' || run.status === 'reconnecting'
        ? 'streaming'
        : run.status === 'finished'
          ? 'done'
          : run.status === 'error'
            ? 'error'
            : 'idle'

  return {
    status,
    text,
    error: error ?? run.error?.message ?? null,
    send,
    retry
  }
}
