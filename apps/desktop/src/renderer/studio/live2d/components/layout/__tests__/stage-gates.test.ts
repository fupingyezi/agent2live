import { describe, expect, it } from 'vitest'
import { STAGE_GATE_PRESENTATION, stageGatePresentation, type StageGateStatus } from '../stage-gates'

const CASES: Array<{
  status: StageGateStatus
  label: string
  accessibleLabel: string
  tone: string
}> = [
  { status: 'pass', label: '✓ 通过', accessibleLabel: '通过', tone: 'success' },
  { status: 'warning', label: '! 警告', accessibleLabel: '警告', tone: 'warning' },
  { status: 'blocked', label: '! 阻塞', accessibleLabel: '阻塞', tone: 'danger' },
  { status: 'pending', label: '· 待处理', accessibleLabel: '待处理', tone: 'neutral' }
]

describe('stage gate presentation', () => {
  it.each(CASES)(
    'keeps text alongside the symbol for $status',
    ({ status, label, accessibleLabel, tone }) => {
      const presentation = stageGatePresentation(status)

      expect(presentation.label).toBe(label)
      expect(presentation.label).toContain(accessibleLabel)
      expect(presentation.accessibleLabel).toBe(accessibleLabel)
      expect(presentation.tone).toBe(tone)
    }
  )

  it('maps every status to a distinct textual and accessible label', () => {
    const statuses = Object.keys(STAGE_GATE_PRESENTATION) as StageGateStatus[]

    expect(statuses).toHaveLength(4)
    expect(new Set(statuses.map((status) => STAGE_GATE_PRESENTATION[status].label)).size).toBe(4)
    expect(new Set(statuses.map((status) => STAGE_GATE_PRESENTATION[status].accessibleLabel)).size).toBe(4)
  })
})
