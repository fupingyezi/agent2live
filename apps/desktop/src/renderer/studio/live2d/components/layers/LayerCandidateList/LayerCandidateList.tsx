import React from 'react'
import { Button, InlineNotice, StatusPill, type StatusTone } from '@agent2live/design-system'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import {
  candidateAcceptBlockReason,
  candidateSource,
  candidateSourceLabel,
  LAYER_CANDIDATE_STATUS_LABELS,
  layerRoleLabel,
  layerSummary
} from '../../../views/LayerView/layer-view'
import styles from '../layer-components.module.scss'

export interface LayerCandidateListProps {
  candidates: Live2DEditRunDto[]
  currentLayerDocument: Live2DDocumentDto | null
  busy?: boolean
  error?: string | null
  selectedRunId?: string | null
  onSelect?: (runId: string) => void
  onAccept: (runId: string) => void
  onReject: (runId: string) => void
}

const STATUS_TONES: Record<Live2DEditRunDto['status'], StatusTone> = {
  preview_ready: 'accent',
  accepted: 'success',
  rejected: 'neutral',
  stale: 'warning',
  failed: 'danger'
}

export const LayerCandidateList: React.FC<LayerCandidateListProps> = ({
  candidates,
  currentLayerDocument,
  busy = false,
  error = null,
  selectedRunId = null,
  onSelect,
  onAccept,
  onReject
}) => {
  return (
    <section className={styles.card} aria-label="图层候选" data-testid="layer-candidate-list">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>图层候选</h2>
        <span className={styles.meta}>{candidates.length} 项</span>
      </header>

      {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
      {candidates.length === 0 ? (
        <p className={styles.muted}>还没有图层候选。导入 PSD 或运行 See-through 后在这里审查。</p>
      ) : null}

      <div className={styles.candidates}>
        {candidates.map((candidate) => {
          const summary = layerSummary(candidate.candidateState)
          const blockReason = candidateAcceptBlockReason(candidate, currentLayerDocument)
          const source = candidateSource(candidate)
          return (
            <article
              key={candidate.id}
              className={styles.candidateCard}
              data-testid={`layer-candidate-${candidate.id}`}
              data-status={candidate.status}
              data-selected={selectedRunId === candidate.id ? 'true' : 'false'}
            >
              <header className={styles.checkHeader}>
                <div className={styles.candidateHeading}>
                  <h3 className={styles.candidateTitle}>{candidate.intent}</h3>
                  <p className={styles.candidateMeta}>
                    <span>{candidateSourceLabel(source)}</span>
                    <span>{summary === null ? '内容无法读取' : `${summary.layerCount} 层`}</span>
                  </p>
                </div>
                <StatusPill
                  label={LAYER_CANDIDATE_STATUS_LABELS[candidate.status]}
                  tone={STATUS_TONES[candidate.status]}
                />
              </header>

              <p
                className={blockReason === null ? styles.resultPass : styles.resultBlocked}
                data-testid={`layer-candidate-result-${candidate.id}`}
              >
                {blockReason === null ? '验证通过' : '验证阻塞'}
              </p>

              {summary === null ? <p className={styles.validation}>候选内容无法读取。</p> : null}

              {summary && summary.rolesMissing.length > 0 ? (
                <p className={styles.validation}>
                  缺少必需角色：{summary.rolesMissing.map((role) => layerRoleLabel(role)).join('、')}
                </p>
              ) : null}

              {summary && summary.blockers.length > 0 ? (
                <ul className={styles.checkList} aria-label="验证阻塞">
                  {summary.blockers.map((blocker) => (
                    <li key={blocker} className={styles.checkMessage}>
                      {blocker}
                    </li>
                  ))}
                </ul>
              ) : null}

              {summary && summary.warnings.length > 0 ? (
                <details className={styles.warningDetails}>
                  <summary className={styles.warningSummary}>查看 {summary.warnings.length} 条警告</summary>
                  <ul className={styles.checkList} aria-label="验证警告">
                    {summary.warnings.map((warning) => (
                      <li key={warning} className={styles.muted}>
                        {warning}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}

              {blockReason && candidate.status === 'preview_ready' ? (
                <InlineNotice tone="warning">{blockReason}</InlineNotice>
              ) : null}

              <div className={styles.row}>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || blockReason !== null}
                  onClick={() => onAccept(candidate.id)}
                >
                  采用这套图层
                </Button>
                <Button size="sm" variant="quiet" disabled={busy} onClick={() => onReject(candidate.id)}>
                  拒绝候选
                </Button>
                {onSelect ? (
                  <Button
                    size="sm"
                    variant="quiet"
                    aria-pressed={selectedRunId === candidate.id}
                    onClick={() => onSelect(candidate.id)}
                  >
                    查看对比
                  </Button>
                ) : null}
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
