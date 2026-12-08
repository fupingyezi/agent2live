import type { Live2DEditRunDto } from './api/types'

export type EditRunStatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export const EDIT_RUN_STATUS_LABELS: Record<Live2DEditRunDto['status'], string> = {
  preview_ready: '待审查',
  accepted: '已采用',
  rejected: '已拒绝',
  stale: '基准已变化',
  failed: '失败'
}

export const EDIT_RUN_STATUS_TONES: Record<Live2DEditRunDto['status'], EditRunStatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}
