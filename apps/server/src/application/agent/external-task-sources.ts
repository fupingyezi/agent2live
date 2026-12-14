import type { NormalizedExternalTaskEvent } from '@agent2live/contracts'

export interface ExternalTaskSourceStatus {
  source: NormalizedExternalTaskEvent['source']
  available: boolean
  reasonCode: string | null
}

export interface ExternalTaskSourceAdapter {
  source: NormalizedExternalTaskEvent['source']
  status(): ExternalTaskSourceStatus
}

/**
 * 本机 Claude/Codex 没有开箱即用的稳定 eventId、活动描述与时长事件。
 * 在官方事件协议可用前，两个来源只登记不可用状态；不做 transcript 解析或进程名轮询。
 */
export function createExternalTaskSourceAdapters(): readonly ExternalTaskSourceAdapter[] {
  return [
    {
      source: 'claude',
      status: () => ({ source: 'claude', available: false, reasonCode: 'NO_STABLE_EVENT_SOURCE' })
    },
    {
      source: 'codex',
      status: () => ({ source: 'codex', available: false, reasonCode: 'NO_STABLE_EVENT_SOURCE' })
    }
  ]
}
