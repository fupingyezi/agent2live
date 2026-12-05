import type { AgentSessionMessage } from '@agent2live/contracts'

export interface AgentMessageDisplay {
  id: string
  role: 'user' | 'assistant'
  text: string
}

const FALLBACK_TEXT_LIMIT = 400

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

function userIntentText(text: string, intentKey: 'intent' | 'feedback'): string | null {
  const inline = new RegExp(`^${intentKey}=(.+)$`, 'm').exec(text)?.[1]
  if (inline !== undefined) {
    const value = inline.trim()
    return value.length > 0 && value !== NOT_AVAILABLE ? value : null
  }
  const section = new RegExp(`^## ${intentKey}\\n([\\s\\S]*?)(?:\\n## |\\n\\n|$)`, 'm').exec(text)?.[1]
  const value = section?.trim() ?? ''
  return value.length > 0 && value !== NOT_AVAILABLE ? value : null
}

function assistantSummaryText(text: string): string | null {
  const parsed = parsedObject(text)
  if (parsed === null) {
    const value = text.trim()
    return value.length === 0 ? null : value.slice(0, FALLBACK_TEXT_LIMIT)
  }
  const evidence = parsed['evidence']
  const summary = stringOf(parsed['summary']) ?? (isRecord(evidence) ? stringOf(evidence['summary']) : null)
  if (summary !== null) return summary
  const prompt = stringOf(parsed['prompt'])
  if (prompt !== null) return `角色板提示词已生成（${String(prompt.length)} 字）。`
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
