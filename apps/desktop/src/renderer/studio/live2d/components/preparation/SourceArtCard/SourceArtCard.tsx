import React from 'react'
import { ImageFrame, InlineNotice, Thumbnail } from '@agent2live/design-system'
import { useAssetUrl } from '@studio/hooks'
import { formatDateTime } from '@studio/format'
import type { ArtVersionDto } from '@studio/api'
import styles from '../preparation-components.module.scss'

export interface SourceArtCardProps {
  artVersion: ArtVersionDto | null
  promptVersionNumber: number | null
  loading?: boolean
  error?: string | null
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function canvasSizeOf(artVersion: ArtVersionDto): string | null {
  const width = positiveNumber(artVersion.validation.width)
  const height = positiveNumber(artVersion.validation.height)
  return width !== null && height !== null ? `${width} × ${height}` : null
}

export const SourceArtCard: React.FC<SourceArtCardProps> = ({
  artVersion,
  promptVersionNumber,
  loading = false,
  error = null
}) => {
  const { url, isLoading } = useAssetUrl(artVersion?.artworkAssetId ?? null)
  const canvasSize = artVersion ? canvasSizeOf(artVersion) : null

  return (
    <section className={styles.card} aria-label="来源立绘" data-testid="source-art-card">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>来源立绘</h2>
        {artVersion ? <span className={styles.meta}>第 {artVersion.versionNumber} 版</span> : null}
      </header>

      {loading ? <p className={styles.muted}>正在读取来源立绘…</p> : null}
      {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
      {!loading && !error && !artVersion ? (
        <InlineNotice tone="warning">还没有确认的来源立绘，请先回立绘工作台确认立绘。</InlineNotice>
      ) : null}

      {artVersion ? (
        <>
          <ImageFrame className={styles.thumbnailFrame}>
            {isLoading ? (
              <span className={styles.muted}>正在加载缩略图…</span>
            ) : url ? (
              <Thumbnail src={url} alt={`来源立绘第 ${artVersion.versionNumber} 版`} />
            ) : (
              <span className={styles.muted}>缩略图不可用</span>
            )}
          </ImageFrame>
          <dl className={styles.metaList}>
            <div>
              <dt>确认时间</dt>
              <dd>{formatDateTime(artVersion.createdAt)}</dd>
            </div>
            <div>
              <dt>来源提示词版本</dt>
              <dd>{promptVersionNumber !== null ? `第 ${promptVersionNumber} 版` : '不可用'}</dd>
            </div>
            <div>
              <dt>画布尺寸</dt>
              <dd>{canvasSize ?? '未知'}</dd>
            </div>
          </dl>
        </>
      ) : null}
    </section>
  )
}
