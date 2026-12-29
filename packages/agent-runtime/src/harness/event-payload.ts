import type { PersistedAgentEvent } from '../events/types'

/** 事件负载只接受对象形态；恢复与审计解析对损坏负载保持 fail closed。 */
export function eventRecord(event: PersistedAgentEvent): Record<string, unknown> | null {
  const payload = event.payload
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  return payload as Record<string, unknown>
}

/** 只取字符串字段：缺失或其它类型一律视为不可用，调用方按缺失处理。 */
export function stringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' ? value : null
}
