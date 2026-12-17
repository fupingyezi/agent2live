import { hashCanonical } from '@agent2live/contracts'
import { redactSecrets } from '@agent2live/logging'

const MAX_STRING_LENGTH = 300
const MAX_ARRAY_ITEMS = 20
const MAX_DEPTH = 5
const MAX_SERIALIZED_LENGTH = 4_096
const PREVIEW_LENGTH = 512

/** 超过上限的字符串保留前缀并附原始长度，读取方能够识别这是截断后的内容。 */
export function truncateText(value: string, limit = MAX_STRING_LENGTH): string {
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…[truncated, ${value.length} chars]`
}

function sanitizeArray(value: readonly unknown[], depth: number): unknown[] {
  const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeNode(item, depth + 1))
  if (value.length > MAX_ARRAY_ITEMS) {
    items.push(`…[${value.length - MAX_ARRAY_ITEMS} more items]`)
  }
  return items
}

function sanitizeObject(value: Record<string, unknown>, depth: number): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    result[truncateText(key, 100)] = sanitizeNode(child, depth + 1)
  }
  return result
}

function sanitizeNode(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return truncateText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return String(value)
  if (depth >= MAX_DEPTH) return '[max depth]'
  if (Array.isArray(value)) return sanitizeArray(value, depth)
  return sanitizeObject(value as Record<string, unknown>, depth)
}

/**
 * 递归脱敏并限制体积：敏感键替换为占位符、超长字符串截断、嵌套过深标记，
 * 序列化结果超过上限时退化为带字节数的预览文本，保证审计载荷有界。
 */
export function sanitizeAuditValue(value: unknown): unknown {
  const sanitized = sanitizeNode(redactSecrets(value), 0)
  let serialized: string
  try {
    const json = JSON.stringify(sanitized)
    serialized = typeof json === 'string' ? json : 'null'
  } catch {
    return '[unserializable]'
  }
  if (serialized.length <= MAX_SERIALIZED_LENGTH) return sanitized
  return {
    truncated: true,
    bytes: serialized.length,
    preview: `${serialized.slice(0, PREVIEW_LENGTH)}…`
  }
}

/** 模型参数以 JSON 文本落库；解析失败只返回固定占位，不尝试猜测原文。 */
export function sanitizeToolArguments(argumentsJson: string): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsJson)
  } catch {
    return '[unparseable arguments]'
  }
  return sanitizeAuditValue(parsed)
}

/** 工具结果摘要：保留成败、错误码、脱敏预览与内容 hash，完整结果只在原事件里。 */
export interface ToolResultDigest {
  ok: boolean
  errorCode: string | null
  summary: string
  resultHash: string | null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function previewOf(value: unknown): string {
  const sanitized = sanitizeAuditValue(value)
  const text = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized)
  return truncateText(text ?? '', 240)
}

function failureText(record: Record<string, unknown> | null, errorCode: string): string {
  const detail = record?.detail
  return typeof detail === 'string' && detail.length > 0
    ? truncateText(`${errorCode}: ${detail}`, 240)
    : errorCode
}

function hashOf(value: unknown): string | null {
  try {
    return hashCanonical(value)
  } catch {
    return null
  }
}

export function digestToolResult(result: unknown): ToolResultDigest {
  const record = recordOf(result)
  const ok = record?.ok !== false
  const errorCode = ok
    ? null
    : typeof record?.code === 'string' && record.code.length > 0
      ? record.code
      : 'TOOL_FAILED'
  return {
    ok,
    errorCode,
    summary: ok ? previewOf(result) : failureText(record, errorCode ?? 'TOOL_FAILED'),
    resultHash: hashOf(result)
  }
}
