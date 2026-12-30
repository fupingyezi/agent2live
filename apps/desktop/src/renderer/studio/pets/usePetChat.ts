import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  PET_CHAT_SCOPE_KIND,
  PET_CHAT_ENTRYPOINT,
  type PetRuntimeDto,
  type StartPetChatInput
} from '@agent2live/contracts'
import { useAgentRun, useAgentSessions } from '@renderer/shared'
import { getPet, getPetRuntime, petKeys, startPetChatRun } from './api'

/** 桌宠聊天页的会话、发送与运行状态；会话范围与 Pet 内完整对话一致。 */
export function usePetChat(id: string) {
  const petQuery = useQuery({
    queryKey: petKeys.detail(id),
    queryFn: ({ signal }) => getPet(id, signal),
    enabled: id.length > 0
  })
  const runtimeQuery = useQuery<PetRuntimeDto>({
    queryKey: [...petKeys.detail(id), 'preview-runtime'],
    queryFn: ({ signal }) => getPetRuntime(id, signal),
    enabled: id.length > 0
  })
  const chat = useAgentSessions({
    entrypoint: PET_CHAT_ENTRYPOINT,
    scopeKind: PET_CHAT_SCOPE_KIND,
    scopeId: id,
    enabled: id.length > 0
  })
  const [runId, setRunId] = useState<string | null>(null)
  const [settledRunId, setSettledRunId] = useState<string | null>(null)
  const settledRef = useRef<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = useAgentRun(runId)
  const refresh = chat.refresh

  // 切换会话时中止旧 run 订阅：runId 与 sessionId 是两套状态，不清理会让旧 run 的流式回答落到新会话。
  const selectSession = useCallback(
    (sessionId: string) => {
      setRunId(null)
      setSettledRunId(null)
      chat.selectSession(sessionId)
    },
    [chat]
  )

  const send = useCallback(
    async (message: string): Promise<void> => {
      const text = message.trim()
      if (text.length === 0 || busy) return
      setBusy(true)
      setError(null)
      setRunId(null)
      setSettledRunId(null)
      try {
        const input: StartPetChatInput = {
          message: text,
          ...(chat.currentSessionId === null ? {} : { sessionId: chat.currentSessionId }),
          ...(chat.model === null ? {} : { provider: chat.model }),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
        }
        const started = await startPetChatRun(id, input)
        chat.commitSend(started.sessionId, { runId: started.runId, text })
        setRunId(started.runId)
        await chat.refresh()
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : '发送失败')
      } finally {
        setBusy(false)
      }
    },
    [busy, chat, id]
  )

  useEffect(() => {
    if (runId === null) return
    if (run.status !== 'finished' && run.status !== 'error') return
    if (settledRef.current === runId) return
    settledRef.current = runId
    // 终态后先完成持久化消息刷新，再把展示交回会话历史，避免流式回答与历史消息同时消失。
    void refresh().finally(() => setSettledRunId(runId))
  }, [refresh, run.status, runId])

  return {
    petQuery,
    pet: petQuery.data,
    personaName: runtimeQuery.data?.personaName ?? null,
    chat: { ...chat, selectSession },
    send,
    busy,
    error,
    run,
    settled: runId !== null && settledRunId === runId
  }
}
