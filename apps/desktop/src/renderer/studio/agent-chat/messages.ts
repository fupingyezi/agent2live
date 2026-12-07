import type { AgentSessionMessage } from '@agent2live/contracts'
import { sanitizeAgentContent } from './content'

export interface AgentMessageDisplay {
  id: string
  role: 'user' | 'assistant'
  text: string
}

const SUMMARY_LIMIT = 400

const NOT_AVAILABLE = '(none)'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function parsedObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function structuredObject(text: string): Record<string, unknown> | null {
  const direct = parsedObject(text)
  if (direct !== null) return direct
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1]
  if (fenced !== undefined) {
    const parsed = parsedObject(fenced.trim())
    if (parsed !== null) return parsed
  }
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  return first >= 0 && last > first ? parsedObject(text.slice(first, last + 1)) : null
}

function looksStructured(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('{') || trimmed.startsWith('[') || /"\s*:/.test(trimmed)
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
  const parsed = structuredObject(text)
  if (parsed === null) {
    if (looksStructured(text)) return null
    const value = summaryOf(text)
    return value.length === 0 ? null : value
  }
  const evidence = parsed['evidence']
  const summary = stringOf(parsed['summary']) ?? (isRecord(evidence) ? stringOf(evidence['summary']) : null)
  if (summary !== null) return summaryOf(summary)
  const prompt = stringOf(parsed['prompt'])
  if (prompt !== null) return `角色板提示词已生成（${String(prompt.length)} 字）。`
  if (Array.isArray(parsed['operations'])) {
    const binderEvidence = isRecord(evidence) ? evidence['binderEvidence'] : undefined
    return binderEvidence === undefined ? '已生成图层改动，请在下方审查。' : '已生成绑定改动，请在下方审查。'
  }
  if (Array.isArray(parsed['findings'])) return '已完成分析。'
  if (Array.isArray(parsed['candidates'])) return '已生成候选，请在下方查看。'
  return '已返回结果。'
}

/** 会话消息投影自运行上下文；对话卡片只展示可读意图与结果摘要，原始内容留给运行记录。 */
export function agentMessageDisplays(
  messages: readonly AgentSessionMessage[],
  options: { intentKey: 'intent' | 'feedback' }
): AgentMessageDisplay[] {
  const displays: AgentMessageDisplay[] = []
  const seenByRun = new Map<string, Map<'user' | 'assistant', string>>()
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const text =
      message.role === 'user'
        ? userIntentText(message.text, options.intentKey)
        : assistantSummaryText(message.text)
    if (text === null) continue
    // 多步运行会按步骤重复投影同一份上下文；同一运行内相同角色的相同文本只保留第一条。
    const seen = seenByRun.get(message.runId) ?? new Map<'user' | 'assistant', string>()
    if (seen.get(message.role) === text) continue
    seen.set(message.role, text)
    seenByRun.set(message.runId, seen)
    displays.push({ id: message.id, role: message.role, text })
  }
  return displays
}
