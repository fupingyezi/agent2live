import {
  AGENT_SESSION_LIMITS,
  type AgentSessionMessage,
  type AgentSessionMessageToolCall
} from '@agent2live/contracts'
import type { AgentDefinition, AgentRunRecord, PersistedAgentEvent } from '../contracts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function toolCallsOf(value: unknown): AgentSessionMessageToolCall[] | undefined {
  if (!Array.isArray(value)) return undefined
  const calls = value.flatMap((item): AgentSessionMessageToolCall[] => {
    if (!isRecord(item)) return []
    const id = textOf(item.id)
    const name = textOf(item.name)
    const argumentsJson = textOf(item.argumentsJson)
    return id === null || name === null || argumentsJson === null
      ? []
      : [{ id, name, argumentsJson: argumentsJson.slice(0, AGENT_SESSION_LIMITS.messageText) }]
  })
  return calls.length > 0 ? calls : undefined
}

function eventMessage(run: AgentRunRecord, event: PersistedAgentEvent): AgentSessionMessage | null {
  if (!isRecord(event.payload)) return null
  const at = event.emittedAt
  const runId = run.id
  if (event.kind === 'user.message') {
    const message = event.payload.message
    const text = isRecord(message) ? textOf(message.text) : null
    const source = event.payload.source
    return text === null
      ? null
      : {
          id: event.eventId,
          role: 'user',
          source:
            source === 'steer' || source === 'inject' || source === 'repair' || source === 'tool'
              ? source
              : 'input',
          text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
          at,
          runId
        }
  }
  if (event.kind === 'assistant.message') {
    const text = textOf(event.payload.text)
    if (text === null) return null
    const toolCalls = toolCallsOf(event.payload.toolCalls)
    return {
      id: event.eventId,
      role: 'assistant',
      text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
      at,
      runId,
      ...(toolCalls === undefined ? {} : { toolCalls })
    }
  }
  if (event.kind === 'tool.result') {
    const toolCallId = textOf(event.payload.callId)
    if (toolCallId === null) return null
    const text = JSON.stringify(event.payload.result ?? null)
    return {
      id: event.eventId,
      role: 'tool',
      text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
      at,
      runId,
      toolCallId
    }
  }
  return null
}

/** 按根 Run 顺序投影模型消息；system 来自固定定义版本，其余来自 durable 事件。 */
export function projectSessionMessages(input: {
  runs: AgentRunRecord[]
  events: PersistedAgentEvent[]
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
}): AgentSessionMessage[] {
  const byRun = new Map<string, PersistedAgentEvent[]>()
  for (const event of input.events) {
    const list = byRun.get(event.runId)
    if (list) list.push(event)
    else byRun.set(event.runId, [event])
  }
  const messages: AgentSessionMessage[] = []
  for (const run of input.runs.filter((candidate) => candidate.depth === 0)) {
    const definition = input.definitionOf(run.definitionId, run.definitionVersion)
    if (definition !== null && definition.kind !== 'pipeline' && definition.systemPolicy.length > 0) {
      messages.push({
        id: `sys:${run.id}`,
        role: 'system',
        text: definition.systemPolicy.slice(0, AGENT_SESSION_LIMITS.messageText),
        at: run.createdAt,
        runId: run.id
      })
    }
    const events = [...(byRun.get(run.id) ?? [])].sort((left, right) => left.seq - right.seq)
    for (const event of events) {
      const message = eventMessage(run, event)
      if (message !== null) messages.push(message)
    }
  }
  return messages.slice(-AGENT_SESSION_LIMITS.messages)
}
