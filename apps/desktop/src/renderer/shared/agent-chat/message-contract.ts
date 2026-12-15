import { looksStructuredAgentText, readAgentMessageText, structuredAgentValueOf } from '@agent2live/contracts'
import type { AgentRunStreamItem } from './api'
import { sanitizeAgentContent } from './content'

const ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 完整消息正文：只读 { kind: 'message', text } 的 text；普通文本脱敏后保留，其余结构结果丢弃。 */
export function agentMessageText(text: string): string | null {
  const reply = readAgentMessageText(text)
  if (reply !== null) {
    const sanitized = sanitizeAgentContent(reply)
    return sanitized.length > 0 ? sanitized : null
  }
  if (structuredAgentValueOf(text) !== null) return null
  if (looksStructuredAgentText(text)) return null
  const sanitized = sanitizeAgentContent(text)
  return sanitized.length > 0 ? sanitized : null
}

function decodeEscape(raw: string, index: number): { char: string; next: number } | null {
  const escape = raw[index + 1]
  if (escape === undefined) return null
  if (escape === 'u') {
    if (index + 6 > raw.length) return null
    const hex = raw.slice(index + 2, index + 6)
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null
    return { char: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 6 }
  }
  const mapped = ESCAPES[escape]
  return mapped === undefined ? null : { char: mapped, next: index + 2 }
}

/** 解码半截 JSON 字符串值；未闭合的转义序列直接停止，不把残留的反斜杠显示出来。 */
function decodePartialString(raw: string, quoteIndex: number): string {
  let value = ''
  let index = quoteIndex + 1
  while (index < raw.length) {
    const char = raw[index] ?? ''
    if (char === '"') return value
    if (char !== '\\') {
      value += char
      index += 1
      continue
    }
    const decoded = decodeEscape(raw, index)
    if (decoded === null) return value
    value += decoded.char
    index = decoded.next
  }
  return value
}

/** 流式阶段的正文：从半截 JSON 里提取并解码 text 字段，尚未出现时返回空串。 */
export function streamingAgentMessageText(raw: string): string {
  if (raw.length === 0) return ''
  const complete = agentMessageText(raw)
  if (complete !== null) return complete
  if (structuredAgentValueOf(raw) !== null) return ''
  const match = /"text"\s*:\s*"/.exec(raw)
  if (match === null) return ''
  const decoded = decodePartialString(raw, match.index + match[0].length - 1)
  return sanitizeAgentContent(decoded)
}

interface StepStreamState {
  settled: string | null
  deltas: string[]
}

interface ReplyChunk {
  key: string
  settled: boolean
  text: string
}

function replyChunkOf(item: AgentRunStreamItem): ReplyChunk | null {
  if (item.kind === 'finished') return null
  const payload = item.event.payload
  if (!isRecord(payload)) return null
  const settled = item.event.kind === 'assistant.message' || payload['kind'] === 'assistant.message'
  if (!settled && item.event.kind !== 'message.delta') return null
  const text = payload['text']
  if (typeof text !== 'string') return null
  const step = payload['stepIndex']
  return { key: typeof step === 'number' ? String(step) : '', settled, text }
}

/**
 * 从运行事件里取当前回复正文：以最新一步为准，
 * 该步已有 settled assistant.message 时以它为准，否则拼接该步增量后按流式解析。
 */
export function replyTextFromRunEvents(events: readonly AgentRunStreamItem[]): string {
  const states = new Map<string, StepStreamState>()
  let latestKey: string | null = null
  for (const item of events) {
    const chunk = replyChunkOf(item)
    if (chunk === null) continue
    const state = states.get(chunk.key) ?? { settled: null, deltas: [] }
    states.set(chunk.key, state)
    if (chunk.settled) state.settled = chunk.text
    else state.deltas.push(chunk.text)
    latestKey = chunk.key
  }
  if (latestKey === null) return ''
  const latest = states.get(latestKey)
  if (latest === undefined) return ''
  if (latest.settled !== null) return agentMessageText(latest.settled) ?? ''
  return streamingAgentMessageText(latest.deltas.join(''))
}
