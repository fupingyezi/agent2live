import React from 'react'
import type { AgentSessionMessage } from '@agent2live/contracts'
import { LOCAL_AGENT_INPUT_PREFIX } from '../messages'

export interface SubmittedAgentInput {
  runId: string
  text: string
}

type InputMessage = Extract<AgentSessionMessage, { role: 'user' }>

function hasPersistedInput(messages: readonly AgentSessionMessage[], runId: string): boolean {
  return messages.some(
    (message) => message.role === 'user' && message.source === 'input' && message.runId === runId
  )
}

function mergeInputs(
  persisted: readonly AgentSessionMessage[],
  pending: readonly InputMessage[]
): AgentSessionMessage[] {
  const messages = [...persisted]
  for (const input of pending) {
    if (hasPersistedInput(persisted, input.runId)) continue
    const index = messages.findIndex((message) => message.runId === input.runId)
    if (index < 0) messages.push(input)
    else messages.splice(index, 0, input)
  }
  return messages
}

/** 本地确认的输入先于运行面板展示，服务端输入到达后按运行 ID 交接。 */
export function useSubmittedMessages(sessionId: string | null, persisted: readonly AgentSessionMessage[]) {
  const [pending, setPending] = React.useState<{ sessionId: string; messages: InputMessage[] } | null>(null)
  const submit = React.useCallback((id: string, input?: SubmittedAgentInput): void => {
    if (!input?.text.trim()) return
    const message: InputMessage = {
      id: `${LOCAL_AGENT_INPUT_PREFIX}${input.runId}`,
      runId: input.runId,
      role: 'user',
      source: 'input',
      text: input.text,
      at: Date.now()
    }
    setPending((current) => ({
      sessionId: id,
      messages: [...(current?.sessionId === id ? current.messages : []), message]
    }))
  }, [])

  const messages = mergeInputs(persisted, pending?.sessionId === sessionId ? (pending?.messages ?? []) : [])

  React.useEffect(() => {
    if (pending === null) return
    if (pending.sessionId !== sessionId) {
      setPending(null)
      return
    }
    const remaining = pending.messages.filter((input) => !hasPersistedInput(persisted, input.runId))
    if (remaining.length !== pending.messages.length) {
      setPending(remaining.length ? { sessionId, messages: remaining } : null)
    }
  }, [pending, persisted, sessionId])

  return { messages, submit }
}
