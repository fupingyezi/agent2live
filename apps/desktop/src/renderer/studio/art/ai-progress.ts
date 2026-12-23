import { normalizeRunEvents } from '@studio/agent-run'
import type { AgentRunStreamItem } from '@studio/api'

export type SuggestionStepState = 'done' | 'active' | 'waiting'

export type SuggestionStepStates = [SuggestionStepState, SuggestionStepState, SuggestionStepState]

/**
 * 改写步骤由共享运行事件推导：运行还没有事件时视为读取上下文，
 * 出现模型或工具事件后上下文步骤完成，提案事件到达后生成步骤完成。
 */
export function suggestionProgressSteps(
  events: readonly AgentRunStreamItem[],
  terminal: boolean
): SuggestionStepStates {
  if (terminal) return ['done', 'done', 'done']
  const normalized = normalizeRunEvents(events)
  const started = normalized.some(
    (event) =>
      event.type === 'assistant-start' ||
      event.type === 'assistant-delta' ||
      event.type === 'assistant-complete' ||
      event.type === 'assistant-rejected' ||
      event.type === 'tool-request' ||
      event.type === 'tool-result' ||
      event.type === 'proposal'
  )
  if (!started) return ['active', 'waiting', 'waiting']
  const proposed = normalized.some((event) => event.type === 'proposal')
  return ['done', 'done', proposed ? 'done' : 'active']
}
