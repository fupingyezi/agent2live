import { agentMessageOutputSchema } from './agent'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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

/** 解析模型文本里的结构化结果；对象与数组都算结构结果，原始值与非法 JSON 返回 null。 */
export function structuredAgentValueOf(text: string): Record<string, unknown> | unknown[] | null {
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

/** 文本是否看起来想表达结构化 JSON；用于避免把半截 JSON 当普通文本显示。 */
export function looksStructuredAgentText(text: string): boolean {
  const trimmed = text.trim()
  return (
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    text.includes('```') ||
    /"\s*:/.test(trimmed) ||
    /[[{]\s*["\d[]/.test(trimmed)
  )
}

/** 消息载荷只有 { kind: 'message', text } 一种合法结构。 */
function readMessagePayload(payload: unknown): string | null {
  const validated = agentMessageOutputSchema.safeParse(payload)
  return validated.success ? validated.data.text : null
}

/** 从模型原始文本中读取消息契约正文；只有 { kind: 'message', text } 才算合法消息。 */
export function readAgentMessageText(text: string): string | null {
  const parsed = structuredAgentValueOf(text)
  return parsed === null ? null : readMessagePayload(parsed)
}

/** 运行输出在边界解包一次 proposal 信封，正文只从 payload 的消息载荷读取。 */
export function readAgentMessageOutput(value: unknown): string | null {
  if (!isRecord(value) || value['kind'] !== 'proposal') return null
  return readMessagePayload(value['payload'])
}
