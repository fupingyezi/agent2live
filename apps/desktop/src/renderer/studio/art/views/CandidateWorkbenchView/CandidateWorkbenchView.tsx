import React, { useState } from 'react'
import type { ArtVersionDto, GenerationDto } from '@studio/api'
import { useAssetUrl } from '@studio/hooks'
import { formatDateTime } from '@studio/format'
import { Button, Card, ConfirmModal, EmptyState, Banner } from '@agent2live/ui-kit'
import { StudioLoading } from '@studio/components'
import { CandidateGrid, GenerationParamsBar } from '../../components/generation'
import { WorkbenchActionBar } from '../../components/WorkbenchActionBar'
import styles from './CandidateWorkbenchView.module.scss'

export interface CandidateWorkbenchViewProps {
  generation: GenerationDto | null
  loading: boolean
  promptVersionNumber: number | null
  baseVersionId: string | null
  baseVersion: ArtVersionDto | null
  providerLabel: string
  selectedCandidateId: string | null
  savingCandidateId: string | null
  discarding: boolean
  onSelectCandidate(candidateId: string | null): void
  onSaveCandidate(candidateId: string): void
  onViewArtVersion(versionId: string): void
  onSaveSelected(): void
  onDiscard(): void
  onRetry(): void
  onRetrySlot(): void
  onRegenerate(): void
  onBackToPrompt(): void
  error: string | null
}

export const CandidateWorkbenchView: React.FC<CandidateWorkbenchViewProps> = ({
  generation,
  loading,
  promptVersionNumber,
  baseVersionId,
  baseVersion,
  providerLabel,
  selectedCandidateId,
  savingCandidateId,
  discarding,
  onSelectCandidate,
  onSaveCandidate,
  onViewArtVersion,
  onSaveSelected,
  onDiscard,
  onRetry,
  onRetrySlot,
  onRegenerate,
  onBackToPrompt,
  error
}) => {
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const { url: baseUrl, isLoading: baseLoading } = useAssetUrl(baseVersion?.artworkAssetId ?? null)
  const hasBase = baseVersionId !== null

  if (loading) {
    return (
      <section className={styles['workbench-loading']!} data-testid="wb3-candidates-loading">
        <StudioLoading label="正在加载生成任务…" />
      </section>
    )
  }

  if (!generation) {
    return (
      <div className={styles['wb3-candidate-empty']!}>
        <EmptyState
          title="还没有生成任务"
          description="回到提示词工作台，选择提示词后生成图片。"
          action={
            <Button variant="primary" onClick={onBackToPrompt}>
              去提示词工作台
            </Button>
          }
        />
      </div>
    )
  }

  const failed = ['failed', 'cancelled', 'unknown_outcome'].includes(generation.status)
  const showable = generation.candidates.filter(
    (candidate) => candidate.status === 'ready' || candidate.status === 'accepted'
  )
  const selected =
    showable.find((candidate) => candidate.id === selectedCandidateId && candidate.status === 'ready') ?? null

  return (
    <div className={styles['wb3-candidates-view']!} data-testid="wb3-candidates-view">
      <GenerationParamsBar
        generation={generation}
        promptVersionNumber={promptVersionNumber}
        providerLabel={providerLabel}
        onBackToPrompt={onBackToPrompt}
      />
      <div className={styles['wb3-candidates-scroll']!}>
        {error ? (
          <div>
            <Banner tone="danger">{error}</Banner>
          </div>
        ) : null}
        {failed ? (
          <EmptyState
            title="生成失败"
            description={generation.errorMessage ?? generation.errorCode ?? '请调整模型或参数后重试。'}
            action={
              <Button variant="primary" onClick={onRetry}>
                重试
              </Button>
            }
          />
        ) : (
          <div className={styles['wb3-candidate-compare']!} data-has-baseline={hasBase ? 'true' : 'false'}>
            {hasBase ? (
              <Card
                className={styles['wb3-candidate-baseline']!}
                bodyClassName={styles['wb3-candidate-baseline-body']!}
                data-testid="wb3-candidate-baseline"
              >
                <header>
                  <strong>当前立绘</strong>
                </header>
                <div className={styles['wb3-candidate-baseline-image']!}>
                  {baseVersion === null ? (
                    <span>对比图暂不可用，当前立绘不受影响。</span>
                  ) : baseLoading ? (
                    <span>加载中…</span>
                  ) : baseUrl ? (
                    <img src={baseUrl} alt="当前立绘" />
                  ) : (
                    <span>无法加载当前立绘</span>
                  )}
                </div>
                <footer>
                  {baseVersion ? (
                    <>
                      <strong>第 {baseVersion.versionNumber} 版</strong>
                      <span>{formatDateTime(baseVersion.createdAt)}</span>
                    </>
                  ) : (
                    <span>正在读取对比图</span>
                  )}
                </footer>
              </Card>
            ) : null}
            <CandidateGrid
              candidates={showable}
              requestedCount={generation.count}
              selectedId={selectedCandidateId}
              savingId={savingCandidateId}
              layout="strip"
              onSelect={(candidateId) =>
                onSelectCandidate(candidateId === selectedCandidateId ? null : candidateId)
              }
              onSave={onSaveCandidate}
              onViewArtVersion={onViewArtVersion}
              onRetrySlot={onRetrySlot}
            />
          </div>
        )}
      </div>
      <WorkbenchActionBar
        status={
          failed ? '生成失败' : selected ? '已选 1 张 · 将替换当前立绘' : '选择一张图 · 选中后替换当前立绘'
        }
      >
        <Button variant="secondary" disabled={discarding} onClick={() => setConfirmDiscard(true)}>
          {discarding ? '丢弃中…' : '丢弃本批'}
        </Button>
        <Button variant="secondary" onClick={onRegenerate}>
          重新生成
        </Button>
        {failed ? (
          <Button variant="primary" onClick={onRetry}>
            重试
          </Button>
        ) : (
          <Button variant="primary" disabled={!selected} onClick={onSaveSelected}>
            存为立绘
          </Button>
        )}
      </WorkbenchActionBar>
      <ConfirmModal
        open={confirmDiscard}
        title="丢弃本批？"
        destructive
        confirmLabel="丢弃"
        busy={discarding}
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false)
          onDiscard()
        }}
      >
        <p>本批结果标记为已丢弃，当前立绘不受影响。</p>
      </ConfirmModal>
    </div>
  )
}
