import type { AgentMessage } from '../loop/messages'

/**
 * 装配结果按 system、当前用户消息、既有历史的顺序返回；Provider 请求改按时间顺序排列，
 * 当前用户消息移到历史之后，使同一份顺序也能从持久消息事件逐条重建。
 */
export function chronologicalMessages(messages: AgentMessage[]): {
  system: AgentMessage[]
  conversation: AgentMessage[]
  user: AgentMessage | null
} {
  const system: AgentMessage[] = []
  const rest: AgentMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') system.push(message)
    else if (!message.contextOnly) rest.push(message)
  }
  const user = rest[0]
  if (!user || user.role !== 'user') return { system, conversation: rest, user: null }
  return { system, conversation: [...rest.slice(1), user], user }
}

/** 旧装配消息只保留用户转向和补充事实；投影、媒体与输出契约由下一步重新装配。 */
export function historyForNextStep(history: readonly AgentMessage[]): AgentMessage[] {
  const next: AgentMessage[] = []
  for (const message of history) {
    if (!message.contextOnly) {
      next.push(message)
      continue
    }
    const retainedText = message.retainedText?.trim() ?? ''
    if (retainedText.length > 0) {
      next.push({ role: 'user', text: retainedText })
    }
  }
  return next
}

export function retainedUserText(input: {
  steers: readonly string[]
  injected: readonly string[]
}): string | undefined {
  const parts = [
    ...(input.injected.length > 0
      ? [`## 用户补充上下文\n${input.injected.map((text) => `- ${text}`).join('\n')}`]
      : []),
    ...(input.steers.length > 0
      ? [`## 用户转向指示\n${input.steers.map((text) => `- ${text}`).join('\n')}`]
      : [])
  ]
  return parts.length > 0 ? parts.join('\n\n') : undefined
}
