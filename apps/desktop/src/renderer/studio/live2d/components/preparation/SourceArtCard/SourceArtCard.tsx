import React from 'react'
import { Button, ImageFrame, InlineNotice, Thumbnail } from '@agent2live/design-system'
import { useAssetUrl } from '@studio/hooks'
import { formatDateTime } from '@studio/format'
import type { ArtVersionDto } from '@studio/api'
import styles from '../preparation-components.module.scss'

export interface SourceArtCardProps {
  artVersion: ArtVersionDto | null
  promptVersionNumber: number | null
  loading?: boolean
  error?: string | null
  onViewOriginal?: () => void
  trailing?: React.ReactNode
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function canvasSizeOf(artVersion: ArtVersionDto): string | null {
  const width = positiveNumber(artVersion.validation.width)
  const height = positiveNumber(artVersion.validation.height)
  return width !== null && height !== null ? `${width} × ${height}` : null
}

/** 来源条是横向身份行：缩略图、版本、确认时间、提示词与画布信息保持在一行内可换行。 */
export const SourceArtCard: React.FC<SourceArtCardProps> = ({
  artVersion,
  promptVersionNumber,
  loading = false,
  error = null,
  onViewOriginal,
  trailing
}) => {
  const { url, isLoading } = useAssetUrl(artVersion?.artworkAssetId ?? null)
  const canvasSize = artVersion ? canvasSizeOf(artVersion) : null
  const promptLabel = promptVersionNumber !== null ? `第 ${promptVersionNumber} 版` : '不可用'

  return (
    <section className={styles.identityRow} aria-label="来源立绘" data-testid="source-art-card">
      <ImageFrame className={styles.identityThumb}>
        {isLoading ? (
          <span className={styles.muted}>…</span>
        ) : url ? (
          <Thumbnail src={url} alt={`来源立绘第 ${artVersion?.versionNumber ?? '—'} 版`} />
        ) : (
          <span className={styles.muted}>—</span>
        )}
      </ImageFrame>
      <div className={styles.identityBody}>
        <h2 className={styles.identityTitle}>
          <span>来源立绘</span>
          {artVersion ? <span className={styles.meta}>第 {artVersion.versionNumber} 版</span> : null}
        </h2>
        {artVersion ? (
          <p className={styles.identityMeta}>
            <span className={styles.identityTime}>确认 {formatDateTime(artVersion.createdAt)} · </span>
            <span>依据提示词 {promptLabel}</span>
            <span aria-hidden="true"> · </span>
            <span>{canvasSize ?? '尺寸未知'}</span>
          </p>
        ) : (
          <p className={styles.identityMeta}>还没有可用于检测的来源立绘。</p>
        )}
      </div>
      <p className={styles.identityHint}>检测只读原图，不改变来源立绘</p>
      {(onViewOriginal && artVersion) || trailing ? (
        <div className={styles.identityActions}>
          {onViewOriginal && artVersion ? (
            <Button variant="quiet" size="sm" onClick={onViewOriginal}>
              查看原图
            </Button>
          ) : null}
          {trailing}
        </div>
      ) : null}
      {loading ? (
        <div className={styles.identityNotice}>
          <p className={styles.muted}>正在读取来源立绘…</p>
        </div>
      ) : null}
      {error ? (
        <div className={styles.identityNotice}>
          <InlineNotice tone="danger">{error}</InlineNotice>
        </div>
      ) : null}
      {!loading && !error && !artVersion ? (
        <div className={styles.identityNotice}>
          <InlineNotice tone="warning">还没有确认的来源立绘，请先回立绘工作台确认立绘。</InlineNotice>
        </div>
      ) : null}
    </section>
  )
}
