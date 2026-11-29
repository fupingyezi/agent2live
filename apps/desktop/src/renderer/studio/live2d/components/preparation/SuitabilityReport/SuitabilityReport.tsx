import React from 'react'
import { Button, InlineNotice, StatusPill, TextField, type StatusTone } from '@agent2live/design-system'
import {
  SUITABILITY_CHECK_IDS,
  type DecisionLive2DAuditInput,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus
} from '@agent2live/contracts'
import type { Live2DAuditDto } from '../../../api/types'
import {
  auditChecks,
  decisionsForCheck,
  pendingCheckIds,
  preparationCheckLabel,
  preparationSuggestions
} from '../../../views/PreparationView/preparation-view'
import styles from '../preparation-components.module.scss'

export interface SuitabilityReportProps {
  audit: Live2DAuditDto | null
  busy?: boolean
  error?: string | null
  onDecide: (input: DecisionLive2DAuditInput) => void
}

interface DecisionControlsProps {
  check: SuitabilityCheck
  label: string
  pending: boolean
  decidable: boolean
  busy: boolean
  reason: string
  onReasonChange(value: string): void
  onDecide(check: SuitabilityCheck): void
}

interface CheckRowProps {
  audit: Live2DAuditDto
  check: SuitabilityCheck
  pending: boolean
  decidable: boolean
  busy: boolean
  reason: string
  onReasonChange(value: string): void
  onDecide(check: SuitabilityCheck): void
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

/** 建议卡用制作动作描述状态；阻塞保持最高严重度，警告归入规格提醒。 */
const SUGGESTION_STATUS_LABELS: Record<'blocker' | 'warning' | 'needs_user', string> = {
  blocker: '阻塞',
  warning: '规格提醒',
  needs_user: '需处理'
}

const SUGGESTION_STATUS_TONES: Record<'blocker' | 'warning' | 'needs_user', StatusTone> = {
  blocker: 'danger',
  warning: 'warning',
  needs_user: 'warning'
}

const PREPARATION_GUIDANCE: Record<SuitabilityCheckId, string> = {
  'canvas.bounds': '保留主体与画布边缘的留白，避免裁切。',
  'resolution.min': '导出长边至少 1024 像素的原图。',
  'background.separability': '换成纯色背景重新出图。',
  'color.separation': '在相近色之间补一圈描边再分层。',
  'subject.count': '只保留单个主体，避免拼版。',
  'layout.montage': '拆掉拼版，按单张立绘重新出图。',
  'pose.occlusion': '调整姿势，避免肢体互相遮挡。',
  'body.range': '补全头顶到脚底的完整身体。',
  'expression.info': '补充闭眼、张嘴等表情参考。',
  'text.presence': '去掉画面内的文字与水印。',
  'props.risk': '拆分或移除会挡住身体的复杂道具。',
  'identity.anchors': '露出双手与发饰等身份特征。'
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

const SUGGESTION_LIMIT = 3

/** 识别清单用画面类别组织；原始检查 id 只保留在标题提示和完整报告里。 */
const RECOGNITION_CATEGORIES: Array<{ label: string; checkId: SuitabilityCheckId }> = [
  { label: '主体', checkId: 'subject.count' },
  { label: '头发', checkId: 'identity.anchors' },
  { label: '双手', checkId: 'pose.occlusion' },
  { label: '背景', checkId: 'background.separability' },
  { label: '文字', checkId: 'text.presence' }
]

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

/** 审计消息可能包含稳定检查 id；默认投影换成人类标签，原始 id 只留在完整报告里。 */
function displayMessage(check: SuitabilityCheck): string {
  return SUITABILITY_CHECK_IDS.reduce(
    (text, id) => text.replaceAll(id, preparationCheckLabel(id)),
    check.message
  )
}

function durationLabel(audit: Live2DAuditDto): string {
  const started = Date.parse(audit.createdAt)
  const finished = audit.finishedAt === null ? Number.NaN : Date.parse(audit.finishedAt)
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) {
    return AUDIT_STATUS_LABELS[audit.status]
  }
  return `检测用时 ${Math.max(1, Math.round((finished - started) / 1000))} 秒`
}

const DecisionControls: React.FC<DecisionControlsProps> = ({
  check,
  label,
  pending,
  decidable,
  busy,
  reason,
  onReasonChange,
  onDecide
}) => {
  const action = decisionFor(check)
  if (!pending || !action || !decidable) return null
  return (
    <div className={styles.decisionRow}>
      <TextField
        aria-label={`${label} 决策原因`}
        placeholder="说明接受或确认的原因"
        value={reason}
        onValueChange={onReasonChange}
      />
      <Button
        size="sm"
        variant={check.status === 'warning' ? 'secondary' : 'danger'}
        disabled={busy || reason.trim().length === 0}
        onClick={() => onDecide(check)}
      >
        {action.label}
      </Button>
    </div>
  )
}

const CheckRow: React.FC<CheckRowProps> = ({
  audit,
  check,
  pending,
  decidable,
  busy,
  reason,
  onReasonChange,
  onDecide
}) => {
  const label = preparationCheckLabel(check.id)
  const decisions = decisionsForCheck(audit, check.id)
  return (
    <li className={styles.checkRow} data-status={check.status} data-testid="check-row">
      <div className={styles.suggestionHeader}>
        <span className={styles.suggestionTitle} data-testid="check-title" title={check.id}>
          {label}
          <span className={styles.checkId}>{check.id}</span>
        </span>
        <span className={styles.suggestionStatus} data-testid="check-status">
          <StatusPill label={STATUS_LABELS[check.status]} tone={STATUS_TONES[check.status]} />
        </span>
      </div>
      <p className={styles.checkMessage} data-testid="check-message">
        {check.message}
      </p>
      {decisions.length > 0 ? (
        <p className={styles.decided}>
          {decidedLabel(check)}：{decisions.map((decision) => decision.reason).join('；')}
        </p>
      ) : null}
      <DecisionControls
        check={check}
        label={label}
        pending={pending}
        decidable={decidable}
        busy={busy}
        reason={reason}
        onReasonChange={onReasonChange}
        onDecide={onDecide}
      />
    </li>
  )
}

export const SuitabilityReport: React.FC<SuitabilityReportProps> = ({
  audit,
  busy = false,
  error = null,
  onDecide
}) => {
  const [reasons, setReasons] = React.useState<Record<string, string>>({})
  const [showAll, setShowAll] = React.useState(false)
  const checks = auditChecks(audit?.report ?? null)
  const suggestions = preparationSuggestions(audit).slice(0, SUGGESTION_LIMIT)
  const pending = new Set(pendingCheckIds(audit))
  const decidable = audit?.status === 'preview_ready'
  const blockerCount = suggestions.filter((check) => check.status === 'blocker').length
  const badgeLabel = blockerCount > 0 ? `${blockerCount} 项阻塞` : `${suggestions.length} 条建议`

  const decide = (check: SuitabilityCheck): void => {
    const action = decisionFor(check)
    if (!action) return
    const reason = (reasons[check.id] ?? '').trim()
    if (reason.length === 0) return
    onDecide({ decision: action.decision, checkIds: [check.id], reason })
  }

  const reasonFor = (check: SuitabilityCheck): string => reasons[check.id] ?? ''

  const changeReason = (check: SuitabilityCheck, value: string): void => {
    setReasons((current) => ({ ...current, [check.id]: value }))
  }

  return (
    <section className={styles.card} aria-label="识别与建议" data-testid="suitability-report">
      <header className={styles.inspectorHeader}>
        <div className={styles.inspectorHeading}>
          <h2 className={styles.cardTitle}>识别与建议</h2>
          <span className={styles.modelBadge}>本机检测</span>
        </div>
        {audit?.report ? (
          <StatusPill label={badgeLabel} tone={blockerCount > 0 ? 'danger' : 'warning'} />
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

          <div className={styles.reportSection}>
            <header className={styles.reportSectionHeader}>
              <h3 className={styles.subTitle}>检出画面元素</h3>
              <span className={styles.meta}>{RECOGNITION_CATEGORIES.length} 项</span>
            </header>
            <ul className={styles.recognitionList}>
              {RECOGNITION_CATEGORIES.map(({ label, checkId }) => {
                const check = checks.find((candidate) => candidate.id === checkId)
                if (!check) return null
                return (
                  <li
                    key={check.id}
                    className={styles.recognitionRow}
                    data-status={check.status}
                    data-testid="recognition-row"
                    title={check.id}
                    aria-label={`${label}：${STATUS_LABELS[check.status]}，${displayMessage(check)}`}
                  >
                    <span className={styles.recognitionLabel}>{label}</span>
                    <span className={styles.recognitionValue}>{displayMessage(check)}</span>
                    <span className={styles.recognitionDot} data-status={check.status} aria-hidden="true" />
                  </li>
                )
              })}
            </ul>
          </div>

          <div className={styles.reportSection}>
            <header className={styles.reportSectionHeader}>
              <h3 className={styles.subTitle}>所需立绘的建议</h3>
              <span className={styles.meta}>{suggestions.length} 条</span>
            </header>
            {suggestions.length === 0 ? (
              <p className={styles.muted}>没有需要处理的阻塞或警告。</p>
            ) : (
              <ol className={styles.suggestionList}>
                {suggestions.map((check, index) => {
                  const label = preparationCheckLabel(check.id)
                  const decisions = decisionsForCheck(audit, check.id)
                  return (
                    <li
                      key={check.id}
                      className={styles.suggestionCard}
                      data-status={check.status}
                      data-testid="suggestion-row"
                    >
                      <div className={styles.suggestionHeader}>
                        <span className={styles.suggestionIndex} aria-hidden="true">
                          {index + 1}
                        </span>
                        <span
                          className={styles.suggestionTitle}
                          data-testid="suggestion-title"
                          title={check.id}
                        >
                          {label}
                        </span>
                        <span className={styles.suggestionStatus} data-testid="suggestion-status">
                          <StatusPill
                            label={
                              SUGGESTION_STATUS_LABELS[check.status as 'blocker' | 'warning' | 'needs_user']
                            }
                            tone={
                              SUGGESTION_STATUS_TONES[check.status as 'blocker' | 'warning' | 'needs_user']
                            }
                          />
                        </span>
                      </div>
                      <p className={styles.checkMessage} data-testid="suggestion-message">
                        {displayMessage(check)}
                      </p>
                      <p className={styles.guidance}>
                        <span className={styles.guidanceKey}>做法</span>
                        {PREPARATION_GUIDANCE[check.id]}
                      </p>
                      {decisions.length > 0 ? (
                        <p className={styles.decided}>
                          {decidedLabel(check)}：{decisions.map((decision) => decision.reason).join('；')}
                        </p>
                      ) : null}
                      <DecisionControls
                        check={check}
                        label={label}
                        pending={pending.has(check.id)}
                        decidable={decidable}
                        busy={busy}
                        reason={reasonFor(check)}
                        onReasonChange={(value) => changeReason(check, value)}
                        onDecide={decide}
                      />
                    </li>
                  )
                })}
              </ol>
            )}
            <p className={styles.reportNote}>建议只影响分层与绑定，不改动来源立绘。</p>
          </div>

          <footer className={styles.reportFooter}>
            <span className={styles.muted}>{durationLabel(audit)}</span>
            <Button
              size="sm"
              variant="quiet"
              aria-expanded={showAll}
              onClick={() => setShowAll((current) => !current)}
            >
              {showAll ? '收起完整报告' : '查看完整报告'}
            </Button>
          </footer>

          {showAll ? (
            <ul className={styles.checkList}>
              {checks.map((check) => (
                <CheckRow
                  key={check.id}
                  audit={audit}
                  check={check}
                  pending={pending.has(check.id)}
                  decidable={decidable}
                  busy={busy}
                  reason={reasonFor(check)}
                  onReasonChange={(value) => changeReason(check, value)}
                  onDecide={decide}
                />
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </section>
  )
}
