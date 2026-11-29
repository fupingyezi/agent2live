import React from 'react'
import { ImageFrame, Thumbnail } from '@agent2live/design-system'
import type { Live2DLayerDocumentItem, Live2DLayerRole } from '@agent2live/contracts'
import { useAssetUrl } from '@studio/hooks'
import { layerRoleLabel } from '../../../views/LayerView/layer-view'
import styles from './LayerThumbnailStrip.module.scss'

export interface LayerThumbnailStripProps {
  items: readonly Live2DLayerDocumentItem[]
  loading?: boolean
  failed?: boolean
  flaggedRoles?: readonly Live2DLayerRole[]
}

interface LayerThumbnailProps {
  item: Live2DLayerDocumentItem
  flagged: boolean
}

const MAX_VISIBLE_THUMBNAILS = 8

const LayerThumbnail: React.FC<LayerThumbnailProps> = ({ item, flagged }) => {
  const { url, isLoading } = useAssetUrl(item.previewAssetId)
  return (
    <figure
      className={flagged ? `${styles.thumbnail} ${styles.thumbnailFlagged}` : styles.thumbnail}
      data-testid="layer-thumbnail"
      data-flagged={flagged ? 'true' : 'false'}
    >
      <ImageFrame className={styles.frame}>
        {isLoading ? (
          <span className={styles.placeholder}>加载中…</span>
        ) : url !== null ? (
          <Thumbnail className={styles.image} src={url} alt={`${layerRoleLabel(item.role)} · ${item.name}`} />
        ) : (
          <span className={styles.placeholder}>预览不可用</span>
        )}
      </ImageFrame>
      <figcaption className={styles.caption} title={`${layerRoleLabel(item.role)} · ${item.name}`}>
        {layerRoleLabel(item.role)} · {item.name}
      </figcaption>
    </figure>
  )
}

/** 缩略图条只展开前八层，剩余数量用稳定文本说明；总数始终来自完整图层列表。 */
export const LayerThumbnailStrip: React.FC<LayerThumbnailStripProps> = ({
  items,
  loading = false,
  failed = false,
  flaggedRoles = []
}) => {
  const visible = items.slice(0, MAX_VISIBLE_THUMBNAILS)
  const remaining = items.length - visible.length
  const flagged = new Set(flaggedRoles)
  return (
    <section className={styles.strip} aria-label="图层缩略图" data-testid="layer-thumbnail-strip">
      <header className={styles.header}>
        <div className={styles.heading}>
          <h3 className={styles.title}>图层缩略</h3>
          <p className={styles.count} data-testid="layer-thumbnail-count">
            {loading ? '计算中' : `共 ${String(items.length)} 层`}
          </p>
        </div>
        <p className={styles.subtitle}>{failed ? '分解失败，没有缩略' : '按图层顺序排列'}</p>
      </header>
      {loading ? (
        <div className={styles.items} aria-hidden="true">
          {Array.from({ length: MAX_VISIBLE_THUMBNAILS }, (_, index) => (
            <span key={index} className={styles.skeleton} data-testid="layer-thumbnail-skeleton" />
          ))}
        </div>
      ) : failed ? (
        <p className={styles.placeholder}>没有图层缩略可以对照 先重新分层，或导入自己的 PSD。</p>
      ) : visible.length === 0 ? (
        <p className={styles.placeholder}>没有可展示的图层预览。</p>
      ) : (
        <div className={styles.items}>
          {visible.map((item) => (
            <LayerThumbnail key={item.id} item={item} flagged={flagged.has(item.role)} />
          ))}
        </div>
      )}
      {loading ? (
        <p className={styles.remaining}>分解完成后生成</p>
      ) : !failed && remaining > 0 ? (
        <p className={styles.remaining} data-testid="layer-thumbnail-more">
          还有 {remaining} 层
        </p>
      ) : null}
    </section>
  )
}
