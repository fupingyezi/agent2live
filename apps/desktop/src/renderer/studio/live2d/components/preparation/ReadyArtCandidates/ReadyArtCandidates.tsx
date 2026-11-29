import React from 'react'
import { Button, ImageFrame, InlineNotice, StatusPill, Thumbnail } from '@agent2live/design-system'
import { useAssetUrl } from '@studio/hooks'
import type { Live2DEditRunDto } from '../../../api/types'
import { planRefinementCandidates, readyArtCandidates } from '../../../views/PreparationView/preparation-view'
import styles from '../preparation-components.module.scss'

export interface ReadyArtCandidatesProps {
  editRuns: Live2DEditRunDto[]
  busy?: boolean
  error?: string | null
  onAccept: (editRunId: string) => void
  onReject: (editRunId: string) => void
}

interface CandidateAssetProps {
  assetId: string | null
  label: string
}

const CandidateAsset: React.FC<CandidateAssetProps> = ({ assetId, label }) => {
  const { url, isLoading } = useAssetUrl(assetId)
  return (
    <figure className={styles.candidateAsset}>
      <ImageFrame className={styles.thumbnailFrame}>
        {isLoading ? (
          <span className={styles.muted}>加载中…</span>
        ) : url ? (
          <Thumbnail src={url} alt={label} />
        ) : (
          <span className={styles.muted}>无预览</span>
        )}
      </ImageFrame>
      <figcaption className={styles.muted}>{label}</figcaption>
    </figure>
  )
}

function planSummary(run: Live2DEditRunDto): string | null {
  const state = run.candidateState
  if (!state || typeof state !== 'object') return null
  const plan = (state as Record<string, unknown>).plan
  if (!plan || typeof plan !== 'object') return null
  const summary = (plan as Record<string, unknown>).summary
  return typeof summary === 'string' && summary.length > 0 ? summary : null
}

function candidateIndex(run: Live2DEditRunDto): number | null {
  const value = run.context.candidateIndex
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

export const ReadyArtCandidates: React.FC<ReadyArtCandidatesProps> = ({
  editRuns,
  busy = false,
  error = null,
  onAccept,
  onReject
}) => {
  const readyArt = readyArtCandidates(editRuns)
  const planChanges = planRefinementCandidates(editRuns)
  const total = readyArt.length + planChanges.length

  return (
    <section className={styles.card} aria-label="待审查候选" data-testid="ready-art-candidates">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>待审查候选</h2>
        <span className={styles.meta}>{total} 项</span>
      </header>

      {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
      {total === 0 ? <p className={styles.muted}>还没有待审查的候选。</p> : null}

      <div className={styles.candidates}>
        {readyArt.map((run) => {
          const index = candidateIndex(run)
          const before = run.beforeAssetIds[0] ?? null
          const after = run.afterAssetIds[0] ?? null
          return (
            <article
              key={run.id}
              className={styles.candidateCard}
              data-kind="ready-art"
              data-testid="edit-run-card"
            >
              <header className={styles.checkHeader}>
                <h3 className={styles.subTitle}>分层用立绘候选{index === null ? '' : ` ${index + 1}`}</h3>
                <StatusPill label="待接受" tone="accent" />
              </header>
              <div className={styles.previews}>
                <CandidateAsset assetId={before} label="当前分层用立绘" />
                <span className={styles.arrow} aria-hidden="true">
                  →
                </span>
                <CandidateAsset assetId={after} label="新候选" />
              </div>
              <p className={styles.muted}>{run.intent}</p>
              <div className={styles.row}>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => onAccept(run.id)}>
                  接受候选
                </Button>
                <Button size="sm" variant="quiet" disabled={busy} onClick={() => onReject(run.id)}>
                  拒绝候选
                </Button>
              </div>
            </article>
          )
        })}

        {planChanges.map((run) => (
          <article
            key={run.id}
            className={styles.candidateCard}
            data-kind="plan-change"
            data-testid="edit-run-card"
          >
            <header className={styles.checkHeader}>
              <h3 className={styles.subTitle}>计划变更</h3>
              <StatusPill label="模型细化" tone="warning" />
            </header>
            <p className={styles.muted}>{run.intent}</p>
            {planSummary(run) ? <p className={styles.blockText}>{planSummary(run)}</p> : null}
            <p className={styles.muted}>
              接受后会用细化计划替换当前确定性规格；锁定块与负向规则必须保持一致。
            </p>
            <div className={styles.row}>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => onAccept(run.id)}>
                接受计划变更
              </Button>
              <Button size="sm" variant="quiet" disabled={busy} onClick={() => onReject(run.id)}>
                放弃计划变更
              </Button>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}
