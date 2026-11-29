import React from 'react'
import { Button, InlineNotice, StatusPill, TextField, type StatusTone } from '@agent2live/design-system'
import type {
  DecisionLive2DAuditInput,
  SuitabilityCheck,
  SuitabilityCheckStatus
} from '@agent2live/contracts'
import type { Live2DAuditDto } from '../../../api/types'
import {
  auditChecks,
  decisionsForCheck,
  pendingCheckIds
} from '../../../views/PreparationView/preparation-view'
import styles from '../preparation-components.module.scss'

export interface SuitabilityReportProps {
  audit: Live2DAuditDto | null
  busy?: boolean
  error?: string | null
  onDecide: (input: DecisionLive2DAuditInput) => void
}

const STATUS_LABELS: Record<SuitabilityCheckStatus, string> = {
  pass: '通过',
  warning: '警告',
  blocker: '阻塞',
  needs_user: '需补充信息',
  not_applicable: '不适用'
}

const STATUS_TONES: Record<SuitabilityCheckStatus, StatusTone> = {
  pass: 'success',
  warning: 'warning',
  blocker: 'danger',
  needs_user: 'warning',
  not_applicable: 'neutral'
}

const OVERALL_LABELS: Record<Live2DAuditDto['overall'], string> = {
  pass: '通过',
  warning: '有警告',
  blocker: '存在阻塞',
  incomplete: '待补充信息'
}

const AUDIT_STATUS_LABELS: Record<Live2DAuditDto['status'], string> = {
  queued: '审计排队中',
  running: '审计运行中',
  preview_ready: '审计报告就绪',
  failed: '审计失败',
  stale: '审计已过期'
}

function decisionFor(check: SuitabilityCheck): {
  decision: DecisionLive2DAuditInput['decision']
  label: string
} | null {
  if (check.status === 'warning') return { decision: 'acknowledge_warnings', label: '确认警告' }
  if (check.status === 'blocker' || check.status === 'needs_user') {
    return { decision: 'accept_risk', label: '接受风险' }
  }
  return null
}

function decidedLabel(check: SuitabilityCheck): string | null {
  if (check.status === 'warning') return '已确认警告'
  if (check.status === 'blocker' || check.status === 'needs_user') return '已接受风险'
  return null
}

export const SuitabilityReport: React.FC<SuitabilityReportProps> = ({
  audit,
  busy = false,
  error = null,
  onDecide
}) => {
  const [reasons, setReasons] = React.useState<Record<string, string>>({})
  const checks = auditChecks(audit?.report ?? null)
  const pending = new Set(pendingCheckIds(audit))
  const decidable = audit?.status === 'preview_ready'

  const decide = (check: SuitabilityCheck): void => {
    const action = decisionFor(check)
    if (!action) return
    const reason = (reasons[check.id] ?? '').trim()
    if (reason.length === 0) return
    onDecide({ decision: action.decision, checkIds: [check.id], reason })
  }

  return (
    <section className={styles.card} aria-label="适用性检查" data-testid="suitability-report">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>适用性检查</h2>
        {audit?.report ? (
          <StatusPill
            label={OVERALL_LABELS[audit.overall]}
            tone={audit.overall === 'pass' ? 'success' : audit.overall === 'warning' ? 'warning' : 'danger'}
          />
        ) : null}
      </header>

      {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
      {!audit ? <p className={styles.muted}>还没有审计报告。</p> : null}
      {audit && !audit.report ? (
        <InlineNotice tone={audit.status === 'failed' || audit.status === 'stale' ? 'danger' : 'info'}>
          {AUDIT_STATUS_LABELS[audit.status]}
        </InlineNotice>
      ) : null}

      {audit?.report ? (
        <>
          <p className={styles.muted}>
            {AUDIT_STATUS_LABELS[audit.status]} · 待决策 {pending.size} 项
          </p>
          {!decidable && pending.size > 0 ? (
            <InlineNotice tone="warning">这份审计已不可决策，请重新运行审计后再确认检查项。</InlineNotice>
          ) : null}
          <ul className={styles.checkList}>
            {checks.map((check) => {
              const decisions = decisionsForCheck(audit, check.id)
              const action = decisionFor(check)
              const isPending = pending.has(check.id)
              return (
                <li key={check.id} className={styles.checkRow} data-status={check.status}>
                  <div className={styles.checkHeader}>
                    <span className={styles.checkId}>{check.id}</span>
                    <StatusPill label={STATUS_LABELS[check.status]} tone={STATUS_TONES[check.status]} />
                  </div>
                  <p className={styles.checkMessage}>{check.message}</p>
                  {decisions.length > 0 ? (
                    <p className={styles.decided}>
                      {decidedLabel(check)}：{decisions.map((decision) => decision.reason).join('；')}
                    </p>
                  ) : null}
                  {isPending && action && decidable ? (
                    <div className={styles.decisionRow}>
                      <TextField
                        aria-label={`${check.id} 决策原因`}
                        placeholder="说明接受或确认的原因"
                        value={reasons[check.id] ?? ''}
                        onValueChange={(value) =>
                          setReasons((current) => ({ ...current, [check.id]: value }))
                        }
                      />
                      <Button
                        size="sm"
                        variant={check.status === 'warning' ? 'secondary' : 'danger'}
                        disabled={busy || (reasons[check.id] ?? '').trim().length === 0}
                        onClick={() => decide(check)}
                      >
                        {action.label}
                      </Button>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </>
      ) : null}
    </section>
  )
}
