import type { StatusTone } from '@agent2live/design-system'

export type StageGateStatus = 'pass' | 'warning' | 'blocked' | 'pending'

export interface StageGateItem {
  id: string
  label: string
  status: StageGateStatus
  detail?: string
}

export interface StageGatePresentation {
  /** 带状态符号的紧凑标签；符号保证不依赖颜色也能区分状态。 */
  label: string
  /** 屏幕阅读器读取的纯文字状态，避免读出符号名称。 */
  accessibleLabel: string
  tone: StatusTone
}

export const STAGE_GATE_PRESENTATION: Record<StageGateStatus, StageGatePresentation> = {
  pass: { label: '✓ 通过', accessibleLabel: '通过', tone: 'success' },
  warning: { label: '! 警告', accessibleLabel: '警告', tone: 'warning' },
  blocked: { label: '! 阻塞', accessibleLabel: '阻塞', tone: 'danger' },
  pending: { label: '· 待处理', accessibleLabel: '待处理', tone: 'neutral' }
}

export function stageGatePresentation(status: StageGateStatus): StageGatePresentation {
  return STAGE_GATE_PRESENTATION[status]
}
