import React from 'react'
import type { GenerationCandidateDto } from '@studio/api'
import { useAssetUrl } from '@studio/hooks'
import { Button, Card, StatusPill } from '@agent2live/ui-kit'
import styles from './CandidateGrid.module.scss'

export interface CandidateGridProps {
  candidates: GenerationCandidateDto[]
  requestedCount: number
  selectedId: string | null
  savingId: string | null
  layout?: 'card' | 'strip'
  onSelect(candidateId: string): void
  onSave(candidateId: string): void
  onViewArtVersion(versionId: string): void
  onRetrySlot(): void
}

interface CandidateSlotProps {
  candidate: GenerationCandidateDto | null
  index: number
  selected: boolean
  saving: boolean
  onSelect(): void
  onSave(): void
  onView(): void
  onRetrySlot(): void
}

const stopPropagation = (event: React.SyntheticEvent): void => event.stopPropagation()

const CandidateHeader: React.FC<{ index: number }> = ({ index }) => {
  return (
    <header className={styles['wb3-candidate-head']!}>
      <strong>图 {index + 1}</strong>
    </header>
  )
}

const CandidateMedia: React.FC<Pick<CandidateSlotProps, 'candidate' | 'index'>> = ({ candidate, index }) => {
  const { url, isLoading, error } = useAssetUrl(candidate?.assetId ?? null)

  return (
    <div className={styles['wb3-candidate-image']!}>
      {candidate === null ? (
        <span className={styles['wb3-candidate-fail']!}>
          <strong>未生成</strong>
          <span>内容审核未通过或未返回</span>
        </span>
      ) : isLoading ? (
        <span>加载中…</span>
      ) : error || !url ? (
        <span>无法加载</span>
      ) : (
        <img src={url} alt={`图 ${index + 1}`} />
      )}
    </div>
  )
}

const CandidateFooter: React.FC<Pick<CandidateSlotProps, 'candidate' | 'onRetrySlot'>> = ({
  candidate,
  onRetrySlot
}) => (
  <footer className={styles['wb3-candidate-footer']!}>
    {candidate ? (
      <span>
        {candidate.asset ? `${candidate.asset.width ?? '—'} × ${candidate.asset.height ?? '—'}` : '尺寸未知'}
      </span>
    ) : (
      <>
        <span>失败</span>
        <Button
          variant="quiet"
          size="sm"
          onKeyDown={stopPropagation}
          onClick={(event) => {
            event.stopPropagation()
            onRetrySlot()
          }}
        >
          重试
        </Button>
      </>
    )}
  </footer>
)

const CandidateSlot: React.FC<CandidateSlotProps> = ({
  candidate,
  index,
  selected,
  saving,
  onSelect,
  onSave,
  onView,
  onRetrySlot
}) => (
  <Card
    className={styles['wb3-candidate-card']!}
    bodyClassName={styles['wb3-candidate-body']!}
    selected={selected}
    clickable={candidate !== null}
    onClick={candidate ? onSelect : undefined}
    data-testid="wb3-candidate-card"
    aria-label={`图 ${index + 1}`}
  >
    <CandidateHeader index={index} />
    <CandidateMedia candidate={candidate} index={index} />
    <CandidateFooter candidate={candidate} onRetrySlot={onRetrySlot} />
  </Card>
)

export const CandidateGrid: React.FC<CandidateGridProps> = ({
  candidates,
  requestedCount,
  selectedId,
  savingId,
  layout = 'card',
  onSelect,
  onSave,
  onViewArtVersion,
  onRetrySlot
}) => {
  const slots = Array.from({ length: Math.max(requestedCount, candidates.length) }, (_, index) => {
    return candidates[index] ?? null
  })
  return (
    <div className={styles['wb3-candidate-grid']!} data-layout={layout}>
      {slots.map((candidate, index) => (
        <CandidateSlot
          key={candidate?.id ?? `failed-${index}`}
          candidate={candidate}
          index={index}
          selected={candidate !== null && candidate.id === selectedId}
          saving={candidate !== null && savingId === candidate.id}
          onSelect={() => {
            if (candidate) onSelect(candidate.id)
          }}
          onSave={() => {
            if (candidate) onSave(candidate.id)
          }}
          onView={() => {
            if (candidate?.acceptedArtVersionId) onViewArtVersion(candidate.acceptedArtVersionId)
          }}
          onRetrySlot={onRetrySlot}
        />
      ))}
    </div>
  )
}
