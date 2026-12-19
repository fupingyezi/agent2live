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

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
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

function userSource(value: unknown): 'input' | 'steer' | 'inject' | 'repair' | 'tool' {
  return value === 'steer' || value === 'inject' || value === 'repair' || value === 'tool' ? value : 'input'
}

/** 输入正文优先取宿主按冻结上下文解析的用户文本；缺省回落到首个输入事件的上下文原文。 */
function findInputEvent(events: readonly PersistedAgentEvent[]): PersistedAgentEvent | null {
  return (
    events.find((event) => {
      if (event.kind !== 'user.message' || !isRecord(event.payload)) return false
      if (userSource(event.payload.source) !== 'input') return false
      const message = event.payload.message
      return isRecord(message) && textOf(message.text) !== null
    }) ?? null
  )
}

function buildInputMessage(
  run: AgentRunRecord,
  events: readonly PersistedAgentEvent[],
  sessionUserMessageResolver: ((run: AgentRunRecord) => string | null) | undefined
): AgentSessionMessage | null {
  const inputEvent = findInputEvent(events)
  const resolved = sessionUserMessageResolver?.(run) ?? null
  const eventText =
    inputEvent === null
      ? null
      : isRecord(inputEvent.payload) && isRecord(inputEvent.payload.message)
        ? textOf(inputEvent.payload.message.text)
        : null
  const text = resolved !== null && resolved.trim().length > 0 ? resolved : eventText
  if (text === null || text.trim().length === 0) return null
  return {
    id: inputEvent?.eventId ?? `usr:${run.id}`,
    role: 'user',
    source: 'input',
    text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
    at: inputEvent?.emittedAt ?? run.createdAt,
    runId: run.id
  }
}

/** 运行中消费的转向与补充上下文在事件上保留原文；装配上下文本身不再重复成用户消息。 */
function stepInputMessages(
  run: AgentRunRecord,
  events: readonly PersistedAgentEvent[]
): AgentSessionMessage[] {
  const messages: AgentSessionMessage[] = []
  for (const event of events) {
    if (event.kind !== 'user.message' || !isRecord(event.payload)) continue
    const groups: Array<{ source: 'steer' | 'inject'; texts: string[] }> = [
      { source: 'steer', texts: stringList(event.payload.steers) },
      { source: 'inject', texts: stringList(event.payload.injected) }
    ]
    for (const group of groups) {
      for (const [index, text] of group.texts.entries()) {
        messages.push({
          id: `${run.id}:${group.source}:${String(event.seq)}:${String(index)}`,
          role: 'user',
          source: group.source,
          text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
          at: event.emittedAt,
          runId: run.id
        })
      }
    }
  }
  return messages
}

function proposalTextValue(run: AgentRunRecord): string | null {
  if (run.output?.kind !== 'proposal') return null
  try {
    const serialized = JSON.stringify(run.output.payload)
    return typeof serialized === 'string' && serialized.length > 0 ? serialized : null
  } catch {
    return null
  }
}

/** 每个根 run 只投影最终助手回复：取最后一条非空 assistant.message，pipeline 取最终 proposal。 */
function finalAssistantMessage(
  run: AgentRunRecord,
  events: readonly PersistedAgentEvent[]
): AgentSessionMessage | null {
  let chosen: { text: string; event: PersistedAgentEvent; toolCalls?: unknown } | null = null
  for (const event of events) {
    if (event.kind !== 'assistant.message' || !isRecord(event.payload)) continue
    const text = textOf(event.payload.text)
    if (text === null || text.trim().length === 0) continue
    chosen = { text, event, toolCalls: event.payload.toolCalls }
  }
  if (chosen !== null) {
    const toolCalls = toolCallsOf(chosen.toolCalls)
    return {
      id: chosen.event.eventId,
      role: 'assistant',
      text: chosen.text.slice(0, AGENT_SESSION_LIMITS.messageText),
      at: chosen.event.emittedAt,
      runId: run.id,
      ...(toolCalls === undefined ? {} : { toolCalls })
    }
  }
  const proposalText = proposalTextValue(run)
  if (proposalText === null) return null
  return {
    id: `ast:${run.id}`,
    role: 'assistant',
    text: proposalText.slice(0, AGENT_SESSION_LIMITS.messageText),
    at: run.finishedAt ?? run.createdAt,
    runId: run.id
  }
}

function systemMessage(run: AgentRunRecord, definition: AgentDefinition | null): AgentSessionMessage | null {
  if (definition === null || definition.kind === 'pipeline' || definition.systemPrompt.length === 0) {
    return null
  }
  return {
    id: `sys:${run.id}`,
    role: 'system',
    text: definition.systemPrompt.slice(0, AGENT_SESSION_LIMITS.messageText),
    at: run.createdAt,
    runId: run.id
  }
}

/** 按根 Run 顺序投影会话对话回合；每步装配上下文与工具结果不进入会话消息。 */
export function projectSessionMessages(input: {
  runs: AgentRunRecord[]
  events: PersistedAgentEvent[]
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
  sessionUserMessageResolver?: ((run: AgentRunRecord) => string | null) | undefined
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
    const system = systemMessage(run, definition)
    if (system !== null) messages.push(system)
    const events = [...(byRun.get(run.id) ?? [])].sort((left, right) => left.seq - right.seq)
    const inputMessage = buildInputMessage(run, events, input.sessionUserMessageResolver)
    if (inputMessage !== null) messages.push(inputMessage)
    messages.push(...stepInputMessages(run, events))
    const assistant = finalAssistantMessage(run, events)
    if (assistant !== null) messages.push(assistant)
  }
  return messages.slice(-AGENT_SESSION_LIMITS.messages)
}
