import type { AgentRunStreamStatus } from '@renderer/shared'
import type { AgentRunStreamItem } from '@studio/api'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 运行事件没有统一的百分比字段；只有载荷显式给出数值时才返回确定进度，否则返回 null。 */
export function runProgressOf(events: readonly AgentRunStreamItem[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const item = events[index]
    if (item === undefined || item.kind === 'finished') continue
    const payload = item.event.payload
    if (!isRecord(payload)) continue
    const value = payload['progress']
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.min(100, Math.max(0, value))
    }
  }
  return null
}

/** 流连接中断时提示重连状态；其他状态不补充文案。 */
export function runStreamHint(status: AgentRunStreamStatus): string | null {
  if (status === 'reconnecting') return '连接中断，正在重连'
  if (status === 'error') return '连接中断，正在重新获取状态'
  return null
}
