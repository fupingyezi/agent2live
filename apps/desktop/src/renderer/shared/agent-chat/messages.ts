import {
  looksStructuredAgentText,
  petChatUserText,
  structuredAgentValueOf,
  type AgentSessionMessage
} from '@agent2live/contracts'
import { sanitizeAgentContent } from './content'
import { agentMessageText } from './message-contract'

/** 气泡作者名：用户消息不显示作者，助手用调用方名称，子任务结算固定显示为子任务。 */
export function agentMessageAuthorProps(
  role: AgentMessageDisplay['role'],
  assistantAuthor: string
): { author?: string } {
  if (role === 'assistant') return { author: assistantAuthor }
  if (role === 'system') return { author: '子任务' }
  return {}
}

export interface AgentMessageDisplay {
  id: string
  /** 同一轮的首条输入在本地提交和服务端消息之间保持 React 节点身份。 */
  renderKey?: string
  role: 'user' | 'assistant' | 'system'
  text: string
}

export interface AgentMessageDisplayOptions {
  intentKey: 'intent' | 'feedback'
  fallbackIntent?: string | null
}

export interface AgentMessageProjection {
  displays: AgentMessageDisplay[]
  /** 由运行面板承接的最终回答；对话流里不再重复出现。 */
  answer: string | null
}

/**
 * 引导只属于空对话。历史正在加载或运行已经开始时，不插入额外的助手气泡。
 */
export function showAgentGreeting(
  chat: { currentSessionId: string | null; currentSession: unknown },
  displays: readonly AgentMessageDisplay[],
  running: boolean
): boolean {
  return (
    displays.length === 0 && !running && (chat.currentSessionId === null || chat.currentSession !== undefined)
  )
}

interface AgentMessageEntry extends AgentMessageDisplay {
  runId: string | null
  sourceIndex: number
}

type MessageTextOf = (message: AgentSessionMessage) => string | null

const NOT_AVAILABLE = '(none)'
export const LOCAL_AGENT_INPUT_PREFIX = 'local-input:'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function isDisplayableUserMessage(message: Extract<AgentSessionMessage, { role: 'user' }>): boolean {
  return message.source === 'input' || message.source === 'steer'
}

/** 渲染上下文从任务段提取用户输入；投影后的消息直接就是用户输入正文。 */
function userIntentText(text: string, intentKey: 'intent' | 'feedback'): string | null {
  const inline = new RegExp(
    `(?:^|\\n)${intentKey}=([\\s\\S]*?)(?=\\n(?:documentId|task|label)=|\\n\\n## |$)`
  ).exec(text)?.[1]
  const section = new RegExp(`(?:^|\\n)## ${intentKey}\\n([\\s\\S]*?)(?=\\n## |\\n\\n## |$)`).exec(text)?.[1]
  const matched = inline ?? section
  if (matched !== undefined) {
    const value = matched.trim()
    return value.length > 0 && value !== NOT_AVAILABLE ? sanitizeAgentContent(value) : null
  }
  if (text.startsWith('## ') || text.includes('\n\n## ')) return null
  const value = sanitizeAgentContent(text)
  return value.length > 0 ? value : null
}

/** 结构结果先取 summary；没有时按结果形状给稳定文案，原始 JSON 永不进入气泡。 */
function assistantSummaryText(text: string): string | null {
  const parsed = structuredAgentValueOf(text)
  if (parsed === null) {
    if (looksStructuredAgentText(text)) return null
    const value = sanitizeAgentContent(text)
    return value.length === 0 ? null : value
  }
  if (Array.isArray(parsed)) return '已返回结果。'
  const evidence = parsed['evidence']
  const summary = stringOf(parsed['summary']) ?? (isRecord(evidence) ? stringOf(evidence['summary']) : null)
  if (summary !== null) return sanitizeAgentContent(summary)
  const prompt = stringOf(parsed['prompt'])
  if (prompt !== null) return `角色板提示词已生成（${String(prompt.length)} 字）。`
  if (Array.isArray(parsed['operations'])) {
    if (parsed['operations'].length === 0) return '没有可应用的改动。'
    const binderEvidence = isRecord(evidence) ? evidence['binderEvidence'] : undefined
    return isRecord(binderEvidence) ? '已生成绑定改动，请在下方审查。' : '已生成图层改动，请在下方审查。'
  }
  if (Array.isArray(parsed['findings'])) return '已完成分析。'
  if (Array.isArray(parsed['candidates'])) return '已生成候选，请在下方查看。'
  return '已返回结果。'
}

function settledText(message: Extract<AgentSessionMessage, { role: 'system' }>): string | null {
  if (message.kind !== 'subagent-settled') return null
  const value = sanitizeAgentContent(message.text)
  return value.length > 0 ? value : null
}

function taskTextOf(options: AgentMessageDisplayOptions): MessageTextOf {
  return (message) => {
    if (message.role === 'user') {
      if (!isDisplayableUserMessage(message)) return null
      return message.id.startsWith(LOCAL_AGENT_INPUT_PREFIX)
        ? stringOf(sanitizeAgentContent(message.text))
        : userIntentText(message.text, options.intentKey)
    }
    if (message.role === 'assistant') return assistantSummaryText(message.text)
    if (message.role === 'system') return settledText(message)
    return null
  }
}

/** 对话型消息直接取用户输入与助手正文；不做任务摘要，也不渲染结构化包装。 */
function dialogueTextOf(message: AgentSessionMessage): string | null {
  if (message.role === 'user') {
    if (!isDisplayableUserMessage(message)) return null
    const value = message.id.startsWith(LOCAL_AGENT_INPUT_PREFIX)
      ? message.text
      : petChatUserText(message.text)
    if (value === null) return null
    const sanitized = sanitizeAgentContent(value)
    return sanitized.length > 0 ? sanitized : null
  }
  if (message.role === 'assistant') return agentMessageText(message.text)
  if (message.role === 'system') return settledText(message)
  return null
}

function firstInputKey(message: AgentSessionMessage, seen: Set<string>): string | undefined {
  if (message.role !== 'user' || message.source !== 'input' || seen.has(message.runId)) return undefined
  seen.add(message.runId)
  return `input:${message.runId}`
}

function messageEntry(
  message: Extract<AgentSessionMessage, { role: AgentMessageDisplay['role'] }>,
  text: string,
  sourceIndex: number,
  seenInputRuns: Set<string>
): AgentMessageEntry {
  const renderKey = firstInputKey(message, seenInputRuns)
  return {
    id: message.id,
    role: message.role,
    text,
    runId: message.runId,
    sourceIndex,
    ...(renderKey === undefined ? {} : { renderKey })
  }
}

/** 会话消息投影自运行上下文；只保留可读意图或对话正文，原始内容留给运行记录。 */
function visibleEntries(
  messages: readonly AgentSessionMessage[],
  textOf: MessageTextOf,
  fallbackIntent?: string | null
): AgentMessageEntry[] {
  const entries: AgentMessageEntry[] = []
  const seenIds = new Set<string>()
  const seenInputRuns = new Set<string>()
  for (const [sourceIndex, message] of messages.entries()) {
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'system') continue
    const text = textOf(message)
    if (text === null) continue
    // 身份来自写入时固化的 messageId；不再按正文或位置推断，避免内容相同被误吞。
    if (seenIds.has(message.id)) continue
    seenIds.add(message.id)
    entries.push(messageEntry(message, text, sourceIndex, seenInputRuns))
  }
  const finalAssistantByRun = new Map<string, number>()
  for (const entry of entries) {
    if (entry.role === 'assistant') finalAssistantByRun.set(entry.runId ?? '', entry.sourceIndex)
  }
  const visible = entries.filter(
    (entry) => entry.role !== 'assistant' || finalAssistantByRun.get(entry.runId ?? '') === entry.sourceIndex
  )
  const fallback = fallbackIntent?.trim()
  if (fallback !== undefined && fallback.length > 0 && !visible.some((entry) => entry.role === 'user')) {
    return [{ id: 'fallback:user', role: 'user', text: fallback, runId: null, sourceIndex: -1 }, ...visible]
  }
  return visible
}

function toDisplays(entries: readonly AgentMessageEntry[]): AgentMessageDisplay[] {
  return entries.map(
    ({ id, role, text, renderKey }): AgentMessageDisplay => ({
      id,
      role,
      text,
      ...(renderKey === undefined ? {} : { renderKey })
    })
  )
}

/** 对话流只保留用户意图与历史运行的回答；回答按运行归组，便于与运行面板对齐。 */
export function agentMessageDisplays(
  messages: readonly AgentSessionMessage[],
  options: AgentMessageDisplayOptions
): AgentMessageDisplay[] {
  return toDisplays(visibleEntries(messages, taskTextOf(options), options.fallbackIntent))
}

/** 对话型 Agent 的消息流：只展示用户输入与助手正文，不生成任务摘要。 */
export function dialogueMessageDisplays(messages: readonly AgentSessionMessage[]): AgentMessageDisplay[] {
  return toDisplays(visibleEntries(messages, dialogueTextOf))
}

/**
 * 当前运行的回答由运行面板接着流程渲染；
 * 这里把该运行的最终回答从对话流取出，历史运行的回答保持原位。
 */
export function projectAgentMessages(
  messages: readonly AgentSessionMessage[],
  options: AgentMessageDisplayOptions & { answerRunId?: string | null }
): AgentMessageProjection {
  const entries = visibleEntries(messages, taskTextOf(options), options.fallbackIntent)
  const answerRunId = options.answerRunId ?? null
  const answerEntry =
    answerRunId === null
      ? undefined
      : [...entries].reverse().find((entry) => entry.role === 'assistant' && entry.runId === answerRunId)
  return {
    displays: toDisplays(entries.filter((entry) => entry !== answerEntry)),
    answer: answerEntry?.text ?? null
  }
}

export interface RunCandidatePlacement<TCandidate> {
  /** 按助手消息 id 归组的候选，供消息内渲染。 */
  byMessageId: Map<string, TCandidate[]>
  /** 当前运行面板承接的候选。 */
  currentRun: TCandidate[]
  /** 找不到归属消息或运行面板的兜底候选。 */
  unplaced: TCandidate[]
}

/**
 * 将当前会话的候选按所属运行的助手消息分组：历史运行归对应消息，
 * 当前运行交给运行面板，无法归属的候选保留为兜底，避免卡片与消息分离。
 */
export function placeRunCandidates<TCandidate>(
  messages: readonly AgentSessionMessage[],
  displays: readonly AgentMessageDisplay[],
  candidates: readonly TCandidate[],
  runId: string | null,
  runIdOf: (candidate: TCandidate) => string
): RunCandidatePlacement<TCandidate> {
  const runIdByMessageId = new Map(messages.map((message) => [message.id, message.runId]))
  const grouped = new Map<string, TCandidate[]>()
  for (const candidate of candidates) {
    const candidateRunId = runIdOf(candidate)
    const current = grouped.get(candidateRunId)
    if (current === undefined) grouped.set(candidateRunId, [candidate])
    else current.push(candidate)
  }
  const byMessageId = new Map<string, TCandidate[]>()
  const attached = new Set<string>()
  for (const display of displays) {
    if (display.role !== 'assistant') continue
    const messageRunId = runIdByMessageId.get(display.id)
    if (messageRunId === undefined) continue
    const items = grouped.get(messageRunId)
    if (items !== undefined && items.length > 0) byMessageId.set(display.id, items)
    attached.add(messageRunId)
  }
  if (runId !== null) attached.add(runId)
  return {
    byMessageId,
    currentRun: runId === null ? [] : (grouped.get(runId) ?? []),
    unplaced: candidates.filter((candidate) => !attached.has(runIdOf(candidate)))
  }
}
