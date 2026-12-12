import React from 'react'
import { Button, Icon, Thumbnail, Toggle } from '@agent2live/ui-kit'
import { useAssetUrl } from '@studio/hooks'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerTreeProps {
  state: Live2DLayerDocumentState
  selectedLayerIds: readonly string[]
  activeLayerId: string | null
  busy: boolean
  onToggleSelect(layerId: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
  onImportLayer(file: File): void
  onReplacePixels(layerId: string, file: File): void
}

interface LayerRowProps {
  item: Live2DLayerDocumentItem
  index: number
  layerCount: number
  active: boolean
  busy: boolean
  onSelect(layerId: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
}

const LayerRow: React.FC<LayerRowProps> = ({
  item,
  index,
  layerCount,
  active,
  busy,
  onSelect,
  onToggleVisibility,
  onToggleLock,
  onReorder
}) => {
  const { url } = useAssetUrl(item.previewAssetId)
  const editsDisabled = busy || item.locked

  const move = (toIndex: number): void => {
    if (item.locked || busy || toIndex < 0 || toIndex >= layerCount || toIndex === index) return
    onReorder(item.id, toIndex)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLLIElement>): void => {
    if (!event.altKey || event.target instanceof HTMLInputElement) return
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(index + 1)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(index - 1)
    }
  }

  return (
    <li
      className={styles.layerRow}
      data-testid={`layer-row-${item.id}`}
      data-active={active ? 'true' : 'false'}
      data-locked={item.locked ? 'true' : 'false'}
      onKeyDown={handleKeyDown}
    >
      <Toggle
        pressed={active}
        aria-label={`选择图层 ${item.name}`}
        className={styles.layerSelect}
        onPressedChange={() => onSelect(item.id)}
      >
        <span className={styles.layerThumb}>
          {url !== null ? (
            <Thumbnail className={styles.layerThumbImage} src={url} alt={`图层缩略图 ${item.name}`} />
          ) : null}
        </span>
        <span className={styles.layerName}>{item.name}</span>
      </Toggle>
      <Icon
        interactive
        size={16}
        label={`${item.visible ? '隐藏' : '显示'}图层 ${item.name}`}
        disabled={editsDisabled}
        className={styles.layerGlyph!}
        onClick={() => onToggleVisibility(item.id, !item.visible)}
      >
        <span
          className={styles.layerVisibilityDot}
          data-visible={item.visible ? 'true' : 'false'}
          aria-hidden="true"
        />
      </Icon>
      <Icon
        interactive
        size={16}
        label={`${item.locked ? '解锁' : '锁定'}图层 ${item.name}`}
        disabled={busy}
        className={styles.layerGlyph!}
        onClick={() => onToggleLock(item.id, !item.locked)}
      >
        <svg
          className={styles.layerLockIcon}
          data-locked={item.locked ? 'true' : 'false'}
          viewBox="0 0 16 16"
          aria-hidden="true"
          focusable="false"
        >
          <rect
            x="3"
            y="7"
            width="10"
            height="7"
            rx="1.5"
            fill={item.locked ? 'currentColor' : 'none'}
            stroke="currentColor"
            strokeWidth="1.2"
          />
          <path
            d="M5 7V5a3 3 0 0 1 6 0v2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>
      </Icon>
    </li>
  )
}

/**
 * 列表按画面叠放顺序自上而下展示，索引仍指向文档中自下而上的原始位置：
 * 行内只保留缩略图、名称与可见/锁定开关。
 */
export const LayerTree: React.FC<LayerTreeProps> = ({
  state,
  selectedLayerIds,
  activeLayerId,
  busy,
  onToggleSelect,
  onToggleVisibility,
  onToggleLock,
  onReorder,
  onImportLayer,
  onReplacePixels
}) => {
  const importInputRef = React.useRef<HTMLInputElement | null>(null)
  const replaceInputRef = React.useRef<HTMLInputElement | null>(null)
  const activeLayer = state.items.find((item) => item.id === activeLayerId) ?? null
  const ordered = state.items.map((item, index) => ({ item, index })).reverse()
  const replaceDisabled = busy || activeLayer === null || activeLayer.locked

  const pickReplacement = (file: File | undefined): void => {
    if (file === undefined || activeLayer === null) return
    onReplacePixels(activeLayer.id, file)
  }

  return (
    <section className={`${styles.card} ${styles.layerPanel}`} aria-label="图层">
      <header className={styles.layerHeader}>
        <h2 className={styles.layerTitle}>图层</h2>
        <span className={styles.layerCountLabel}>{state.items.length} 层</span>
        <span className={styles.layerHeaderSpacer} aria-hidden="true" />
      </header>
      {ordered.length === 0 ? (
        <p className={styles.muted}>没有匹配的图层。</p>
      ) : (
        <ul className={styles.layerList} aria-label="图层列表">
          {ordered.map(({ item, index }) => (
            <LayerRow
              key={item.id}
              item={item}
              index={index}
              layerCount={state.items.length}
              active={selectedLayerIds.includes(item.id)}
              busy={busy}
              onSelect={onToggleSelect}
              onToggleVisibility={onToggleVisibility}
              onToggleLock={onToggleLock}
              onReorder={onReorder}
            />
          ))}
        </ul>
      )}
      <div className={styles.layerFooter}>
        <Button
          variant="secondary"
          className={styles.layerFooterButton!}
          disabled={busy}
          onClick={() => importInputRef.current?.click()}
        >
          导入
        </Button>
        <Button
          variant="secondary"
          className={styles.layerFooterButton!}
          disabled={replaceDisabled}
          onClick={() => replaceInputRef.current?.click()}
        >
          替换
        </Button>
        <input
          ref={importInputRef}
          className={styles.visuallyHidden}
          type="file"
          accept="image/png"
          aria-label="导入图层图片"
          disabled={busy}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file !== undefined) onImportLayer(file)
          }}
        />
        <input
          ref={replaceInputRef}
          className={styles.visuallyHidden}
          type="file"
          accept="image/png"
          aria-label="替换当前图层像素"
          disabled={replaceDisabled}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            pickReplacement(file)
          }}
        />
      </div>
    </section>
  )
}
