import {
  AGENT_SESSION_LIMITS,
  type AgentSessionMessage,
  type AgentSessionMessageToolCall
} from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentDefinition } from '../agent/definitions'
import { type AgentRunRecord } from '../ports/store'
import { type AgentSurfaceOp, type PersistedAgentEvent } from '../events/types'

/**
 * 唯一的会话消息投影层：把不可变事件链折叠成 surface 节点，再投影成 AgentSessionMessage。
 * 所有读取方（前端 history、模型历史）必须复用这里的 fold，禁止各自按位置或邻近关系推断。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

function toolCallsOf(value: unknown): AgentSessionMessageToolCall[] | undefined {
  if (!Array.isArray(value)) return undefined
  const calls = value.flatMap((item) => {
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

/** 折叠后的 surface 节点：身份来自写入时的 messageId，seq 仅用于 replace 定位。 */
export interface SurfaceNode {
  messageId: string
  seq: number
  runId: string
  emittedAt: number
  event: PersistedAgentEvent
}

function surfaceInvalid(event: PersistedAgentEvent, reason: string): never {
  throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
    reason: `SURFACE_${reason}`,
    seq: event.seq
  })
}

/** v2 事件必须携带合法 surfaceOp；产生消息的事件必须携带写入时生成的 messageId。 */
function validateSurfaceEvent(event: PersistedAgentEvent): AgentSurfaceOp {
  if (event.schemaVersion !== 'agent-chunk/2') surfaceInvalid(event, 'SCHEMA_UNSUPPORTED')
  const op = event.surfaceOp
  if (op !== 'append' && op !== 'replace' && op !== 'none') surfaceInvalid(event, 'OP_INVALID')
  if (op !== 'none' && (typeof event.messageId !== 'string' || event.messageId.length === 0)) {
    surfaceInvalid(event, 'MESSAGE_ID_MISSING')
  }
  return op
}

function nodeOf(event: PersistedAgentEvent, messageId: string): SurfaceNode {
  return {
    messageId,
    seq: event.seq,
    runId: event.runId,
    emittedAt: event.emittedAt,
    event
  }
}

/** replace 的 sourceEventSeqs 必须非空、无重复、指向更早事件，并覆盖被遮蔽的连续区间。 */
function replaceRange(
  event: PersistedAgentEvent,
  nodes: readonly SurfaceNode[]
): {
  start: number
  end: number
  shadowed: readonly SurfaceNode[]
} {
  const targets = event.sourceEventSeqs
  if (!Array.isArray(targets) || targets.length === 0) surfaceInvalid(event, 'SOURCES_MISSING')
  const unique = new Set(targets)
  if (unique.size !== targets.length) surfaceInvalid(event, 'SOURCES_DUPLICATED')
  for (const seq of targets) {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq >= event.seq) {
      surfaceInvalid(event, 'SOURCES_INVALID')
    }
  }
  const indexes = targets.map((seq) => nodes.findIndex((node) => node.seq === seq))
  if (indexes.some((index) => index === -1)) surfaceInvalid(event, 'SOURCES_NOT_FOUND')
  const start = Math.min(...indexes)
  const end = Math.max(...indexes)
  const shadowed = nodes.slice(start, end + 1)
  if (shadowed.some((node) => !unique.has(node.seq))) surfaceInvalid(event, 'SOURCES_PARTIAL_RANGE')
  return { start, end, shadowed }
}

/**
 * 把事件按 run 折叠成 surface 节点序列。
 * - append：push 到尾部；
 * - replace：遮蔽 sourceEventSeqs 指向的连续节点后把新节点追加到尾部；
 * - none：不进 surface。
 * seq 只在单个 run 内递增，跨 run 会重复，所以按 run 分组折叠，replace 只作用于同 run 节点。
 */
export function foldSurface(events: readonly PersistedAgentEvent[]): SurfaceNode[] {
  const byRun = new Map<string, PersistedAgentEvent[]>()
  for (const event of events) {
    const list = byRun.get(event.runId)
    if (list) list.push(event)
    else byRun.set(event.runId, [event])
  }
  const nodes: SurfaceNode[] = []
  for (const runEvents of byRun.values()) nodes.push(...foldRunSurface(runEvents))
  return nodes
}

function foldRunSurface(events: readonly PersistedAgentEvent[]): SurfaceNode[] {
  const ordered = [...events].sort((left, right) => left.seq - right.seq)
  const nodes: SurfaceNode[] = []
  for (const event of ordered) {
    const op = validateSurfaceEvent(event)
    if (op === 'none') continue
    const node = nodeOf(event, event.messageId ?? event.eventId)
    if (op === 'append') {
      nodes.push(node)
      continue
    }
    const range = replaceRange(event, nodes)
    nodes.splice(range.start, range.end - range.start + 1)
    nodes.push(node)
  }
  return nodes
}

/** 模型历史事件视图：复用 fold 排除子任务结算消息，其余事件保持原始流供重放校验。 */
export function modelHistoryEvents(events: readonly PersistedAgentEvent[]): PersistedAgentEvent[] {
  const settled = new Set<string>()
  for (const node of foldSurface(events)) {
    if (isSubagentSettled(node)) settled.add(`${node.runId}:${String(node.seq)}`)
  }
  return events.filter((event) => !settled.has(`${event.runId}:${String(event.seq)}`))
}

function userSource(value: unknown): 'input' | 'steer' | 'inject' | 'repair' | 'tool' {
  return value === 'steer' || value === 'inject' || value === 'repair' || value === 'tool' ? value : 'input'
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

function proposalTextValue(run: AgentRunRecord): string | null {
  if (run.output?.kind !== 'proposal') return null
  try {
    const serialized = JSON.stringify(run.output.payload)
    return typeof serialized === 'string' && serialized.length > 0 ? serialized : null
  } catch {
    return null
  }
}

function isSubagentSettled(node: SurfaceNode): boolean {
  return node.event.source?.kind === 'subagent-settled'
}

/** 用户输入正文只读取写入时固化的 userText，缺失时回落到事件里的用户消息原文。 */
function inputMessageOf(node: SurfaceNode, run: AgentRunRecord): AgentSessionMessage | null {
  const payload = isRecord(node.event.payload) ? node.event.payload : null
  const frozen = payload === null ? null : textOf(payload.userText)
  const message = payload !== null && isRecord(payload.message) ? payload.message : null
  const eventText = message === null ? null : textOf(message.text)
  const text = frozen !== null && frozen.trim().length > 0 ? frozen : eventText
  if (text === null || text.trim().length === 0) return null
  return {
    id: node.messageId,
    role: 'user',
    source: 'input',
    text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
    at: node.emittedAt,
    runId: run.id
  }
}

/** 运行中的 steer/inject 原文按事件逐条投影。 */
function stepInputMessagesOf(node: SurfaceNode, run: AgentRunRecord): AgentSessionMessage[] {
  const payload = isRecord(node.event.payload) ? node.event.payload : null
  if (payload === null) return []
  const messages: AgentSessionMessage[] = []
  const groups: Array<{ source: 'steer' | 'inject'; texts: string[] }> = [
    { source: 'steer', texts: stringList(payload.steers) },
    { source: 'inject', texts: stringList(payload.injected) }
  ]
  for (const group of groups) {
    for (const [index, text] of group.texts.entries()) {
      messages.push({
        id: `${node.messageId}:${group.source}:${String(index)}`,
        role: 'user',
        source: group.source,
        text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
        at: node.emittedAt,
        runId: run.id
      })
    }
  }
  return messages
}

function assistantMessageOf(node: SurfaceNode, run: AgentRunRecord): AgentSessionMessage | null {
  const payload = isRecord(node.event.payload) ? node.event.payload : null
  const text = payload === null ? null : textOf(payload.text)
  if (text === null || text.trim().length === 0) return null
  const toolCalls = payload === null ? undefined : toolCallsOf(payload.toolCalls)
  const source = node.event.source
  const senderSessionId = source?.kind === 'agent-message' ? source.senderSessionId : undefined
  return {
    id: node.messageId,
    role: 'assistant',
    text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
    at: node.emittedAt,
    runId: run.id,
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(senderSessionId === undefined ? {} : { senderSessionId })
  }
}

function settledMessageOf(node: SurfaceNode, run: AgentRunRecord): AgentSessionMessage | null {
  const payload = isRecord(node.event.payload) ? node.event.payload : null
  const text = payload === null ? null : textOf(payload.text)
  if (text === null || text.trim().length === 0) return null
  return {
    id: node.messageId,
    role: 'system',
    kind: 'subagent-settled',
    text: text.slice(0, AGENT_SESSION_LIMITS.messageText),
    at: node.emittedAt,
    runId: run.id
  }
}

function proposalMessageOf(run: AgentRunRecord): AgentSessionMessage | null {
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

function isInputNode(node: SurfaceNode): boolean {
  return (
    node.event.kind === 'user.message' &&
    (isRecord(node.event.payload) ? userSource(node.event.payload.source) : 'input') === 'input'
  )
}

/** 投影单个 surface 节点：user 回合、step 上下文、子任务结算各按其归属处理。 */
function projectNodeMessages(
  node: SurfaceNode,
  run: AgentRunRecord,
  isPrimaryInput: boolean
): AgentSessionMessage[] {
  const out: AgentSessionMessage[] = []
  if (node.event.kind === 'user.message') {
    const source = isRecord(node.event.payload) ? userSource(node.event.payload.source) : 'input'
    if (source === 'input') {
      const message = isPrimaryInput ? inputMessageOf(node, run) : null
      if (message !== null) out.push(message)
      out.push(...stepInputMessagesOf(node, run))
    } else if (source === 'steer' || source === 'inject') {
      out.push(...stepInputMessagesOf(node, run))
    }
    return out
  }
  if (isSubagentSettled(node)) {
    const message = settledMessageOf(node, run)
    if (message !== null) out.push(message)
  }
  return out
}

/** 投影单个 run 的 surface 节点；assistant 只保留最后一条，与 emitter 的 replace 链一致。 */
function projectRunMessages(
  run: AgentRunRecord,
  definition: AgentDefinition | null,
  nodes: readonly SurfaceNode[]
): AgentSessionMessage[] {
  const messages: AgentSessionMessage[] = []
  const system = systemMessage(run, definition)
  if (system !== null) messages.push(system)

  const inputNode = nodes.find(isInputNode)
  const lastAssistant = nodes.filter((node) => node.event.kind === 'assistant.message').at(-1)
  for (const node of nodes) {
    if (node === lastAssistant) {
      const message = assistantMessageOf(node, run)
      if (message !== null) messages.push(message)
      continue
    }
    messages.push(...projectNodeMessages(node, run, node === inputNode))
  }
  if (lastAssistant === undefined && definition?.kind === 'pipeline') {
    const proposal = proposalMessageOf(run)
    if (proposal !== null) messages.push(proposal)
  }
  return messages
}

/**
 * 把 fold 后的节点投影成会话消息。
 * - system：来自 definition.systemPrompt，每个根 run 一条；
 * - 每个 surface 节点按 kind 投影：user/assistant 正常参与对话，subagent-settled 只读展示；
 * - pipeline 无 assistant 节点时用 proposal 兜底；
 * - 尾部按会话消息上限截断。
 */
export function deriveSessionMessages(input: {
  runs: AgentRunRecord[]
  nodes: readonly SurfaceNode[]
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
}): AgentSessionMessage[] {
  const nodesByRun = new Map<string, SurfaceNode[]>()
  for (const node of input.nodes) {
    const list = nodesByRun.get(node.runId)
    if (list) list.push(node)
    else nodesByRun.set(node.runId, [node])
  }
  const messages: AgentSessionMessage[] = []
  for (const run of input.runs.filter((candidate) => candidate.depth === 0)) {
    const definition = input.definitionOf(run.definitionId, run.definitionVersion)
    messages.push(...projectRunMessages(run, definition, nodesByRun.get(run.id) ?? []))
  }
  return messages.slice(-AGENT_SESSION_LIMITS.messages)
}
