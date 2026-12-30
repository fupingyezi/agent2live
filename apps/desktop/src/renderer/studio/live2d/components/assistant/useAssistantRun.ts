import React from 'react'
import type { AgentRunStatus } from '@agent2live/contracts'
import type { AgentSessionsController } from '@renderer/shared'

/** 工作台助手只跟踪所选会话的运行，归档当前会话时一并清空。 */
export function useAssistantRun(chat: AgentSessionsController, onNew?: () => void) {
  const [submittedIntent, setSubmittedIntent] = React.useState<string | null>(null)
  const [runId, setRunId] = React.useState<string | null>(null)
  const [runStatus, setRunStatus] = React.useState<AgentRunStatus | null>(null)

  const reset = React.useCallback((id: string | null) => {
    setRunId(id)
    setRunStatus(null)
    setSubmittedIntent(null)
  }, [])

  const startNewSession = (): void => {
    chat.startNewSession()
    reset(null)
    onNew?.()
  }

  const selectSession = (id: string): void => {
    chat.selectSession(id)
    reset(chat.sessions.find((session) => session.id === id)?.activeRunId ?? null)
  }

  const commitRun = (started: { sessionId: string; agentRunId: string }, intent: string): void => {
    chat.commitSend(started.sessionId, { runId: started.agentRunId, text: intent })
    setRunId(started.agentRunId)
    setRunStatus('queued')
    setSubmittedIntent(intent)
  }

  React.useEffect(() => {
    if (chat.currentSessionId === null) reset(null)
    else if (runId === null && chat.latestRunId !== null) setRunId(chat.latestRunId)
  }, [chat.currentSessionId, chat.latestRunId, runId, reset])

  return { submittedIntent, runId, runStatus, setRunStatus, startNewSession, selectSession, commitRun }
}
