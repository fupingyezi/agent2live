import React from 'react'
import { ImageFrame, Thumbnail } from '@agent2live/design-system'
import type { Live2DLayerDocumentItem } from '@agent2live/contracts'
import { useAssetUrl } from '@studio/hooks'
import { layerRoleLabel } from '../../../views/LayerView/layer-view'
import styles from './LayerThumbnailStrip.module.scss'

export interface LayerThumbnailStripProps {
  items: readonly Live2DLayerDocumentItem[]
}

interface LayerThumbnailProps {
  item: Live2DLayerDocumentItem
}

const MAX_VISIBLE_THUMBNAILS = 8

const LayerThumbnail: React.FC<LayerThumbnailProps> = ({ item }) => {
  const { url, isLoading } = useAssetUrl(item.previewAssetId)
  return (
    <figure className={styles.thumbnail} data-testid="layer-thumbnail">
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
export const LayerThumbnailStrip: React.FC<LayerThumbnailStripProps> = ({ items }) => {
  const visible = items.slice(0, MAX_VISIBLE_THUMBNAILS)
  const remaining = items.length - visible.length
  return (
    <section className={styles.strip} aria-label="图层缩略图" data-testid="layer-thumbnail-strip">
      <header className={styles.header}>
        <h3 className={styles.title}>图层预览</h3>
        <p className={styles.count} data-testid="layer-thumbnail-count">
          共 {items.length} 层
        </p>
      </header>
      {visible.length === 0 ? (
        <p className={styles.placeholder}>没有可展示的图层预览。</p>
      ) : (
        <div className={styles.items}>
          {visible.map((item) => (
            <LayerThumbnail key={item.id} item={item} />
          ))}
        </div>
      )}
      {remaining > 0 ? (
        <p className={styles.remaining} data-testid="layer-thumbnail-more">
          还有 {remaining} 层
        </p>
      ) : null}
    </section>
  )
}
