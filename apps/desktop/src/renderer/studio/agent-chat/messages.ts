import type { AgentSessionMessage } from '@agent2live/contracts'
import { sanitizeAgentContent } from './content'

export interface AgentMessageDisplay {
  id: string
  role: 'user' | 'assistant'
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

interface AgentMessageEntry extends AgentMessageDisplay {
  runId: string | null
  sourceIndex: number
}

const SUMMARY_LIMIT = 400

const NOT_AVAILABLE = '(none)'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function bracketSlice(text: string, open: string, close: string): string | null {
  const first = text.indexOf(open)
  const last = text.lastIndexOf(close)
  return first >= 0 && last > first ? text.slice(first, last + 1) : null
}

/** 记录与数组都视为结构结果；原始值（数字、字符串等）按普通文本处理。 */
function structuredValueOf(text: string): Record<string, unknown> | unknown[] | null {
  const candidates = [text]
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1]
  if (fenced !== undefined) candidates.push(fenced.trim())
  const objectSlice = bracketSlice(text, '{', '}')
  if (objectSlice !== null) candidates.push(objectSlice)
  const arraySlice = bracketSlice(text, '[', ']')
  if (arraySlice !== null) candidates.push(arraySlice)
  for (const candidate of candidates) {
    const parsed = parseJsonText(candidate)
    if (isRecord(parsed) || Array.isArray(parsed)) return parsed
  }
  return null
}

function looksStructured(text: string): boolean {
  const trimmed = text.trim()
  return (
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    text.includes('```') ||
    /"\s*:/.test(trimmed) ||
    /[[{]\s*["\d[]/.test(trimmed)
  )
}

function summaryOf(value: string): string {
  return sanitizeAgentContent(value, SUMMARY_LIMIT)
}

function userIntentText(text: string, intentKey: 'intent' | 'feedback'): string | null {
  const inline = new RegExp(`^${intentKey}=(.+)$`, 'm').exec(text)?.[1]
  const section = new RegExp(`^## ${intentKey}\\n([\\s\\S]*?)(?:\\n## |\\n\\n|$)`, 'm').exec(text)?.[1]
  const value = (inline ?? section ?? '').trim()
  return value.length > 0 && value !== NOT_AVAILABLE ? summaryOf(value) : null
}

/** 结构结果先取 summary；没有时按结果形状给稳定文案，原始 JSON 永不进入气泡。 */
function assistantSummaryText(text: string): string | null {
  const parsed = structuredValueOf(text)
  if (parsed === null) {
    if (looksStructured(text)) return null
    const value = summaryOf(text)
    return value.length === 0 ? null : value
  }
  if (Array.isArray(parsed)) return '已返回结果。'
  const evidence = parsed['evidence']
  const summary = stringOf(parsed['summary']) ?? (isRecord(evidence) ? stringOf(evidence['summary']) : null)
  if (summary !== null) return summaryOf(summary)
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

/** 会话消息投影自运行上下文；对话卡片只展示可读意图与结果摘要，原始内容留给运行记录。 */
function visibleEntries(
  messages: readonly AgentSessionMessage[],
  options: AgentMessageDisplayOptions
): AgentMessageEntry[] {
  const entries: AgentMessageEntry[] = []
  const seenByRun = new Map<string, Map<'user' | 'assistant', string>>()
  for (const [sourceIndex, message] of messages.entries()) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const text =
      message.role === 'user'
        ? userIntentText(message.text, options.intentKey)
        : assistantSummaryText(message.text)
    if (text === null) continue
    // 多步运行会按步骤重复投影同一份上下文；同一运行内相同角色的相同原文只保留第一条，
    // 不同原文即使脱敏后显示文本相同也分别保留。
    const seen = seenByRun.get(message.runId) ?? new Map<'user' | 'assistant', string>()
    if (seen.get(message.role) === message.text) continue
    seen.set(message.role, message.text)
    seenByRun.set(message.runId, seen)
    entries.push({ id: message.id, role: message.role, text, runId: message.runId, sourceIndex })
  }
  const finalAssistantByRun = new Map<string, number>()
  for (const entry of entries) {
    if (entry.role === 'assistant') finalAssistantByRun.set(entry.runId ?? '', entry.sourceIndex)
  }
  const visible = entries.filter(
    (entry) => entry.role === 'user' || finalAssistantByRun.get(entry.runId ?? '') === entry.sourceIndex
  )
  const fallback = options.fallbackIntent?.trim()
  if (fallback !== undefined && fallback.length > 0 && !visible.some((entry) => entry.role === 'user')) {
    return [{ id: 'fallback:user', role: 'user', text: fallback, runId: null, sourceIndex: -1 }, ...visible]
  }
  return visible
}

function toDisplays(entries: readonly AgentMessageEntry[]): AgentMessageDisplay[] {
  return entries.map(({ id, role, text }): AgentMessageDisplay => ({ id, role, text }))
}

/** 对话流只保留用户意图与历史运行的回答；回答按运行归组，便于与运行面板对齐。 */
export function agentMessageDisplays(
  messages: readonly AgentSessionMessage[],
  options: AgentMessageDisplayOptions
): AgentMessageDisplay[] {
  return toDisplays(visibleEntries(messages, options))
}

/**
 * 当前运行的回答由运行面板接着流程渲染；
 * 这里把该运行的最终回答从对话流取出，历史运行的回答保持原位。
 */
export function projectAgentMessages(
  messages: readonly AgentSessionMessage[],
  options: AgentMessageDisplayOptions & { answerRunId?: string | null }
): AgentMessageProjection {
  const entries = visibleEntries(messages, options)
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
