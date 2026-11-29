import React from 'react'
import { Button, TextField, Thumbnail } from '@agent2live/design-system'
import { useAssetUrl } from '@studio/hooks'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import { layerRoleLabel } from '../../../views/LayerView/layer-view'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerTreeProps {
  state: Live2DLayerDocumentState
  activeLayerId: string | null
  busy: boolean
  onSelect(layerId: string): void
  onRename(layerId: string, name: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onOpacityChange(layerId: string, opacity: number): void
  onReorder(layerId: string, toIndex: number): void
  onRemove(layerId: string): void
  onAddLayer(): void
  onReplacePixels(layerId: string, file: File): void
}

interface LayerRowProps {
  item: Live2DLayerDocumentItem
  index: number
  layerCount: number
  active: boolean
  busy: boolean
  onSelect(layerId: string): void
  onRename(layerId: string, name: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onOpacityChange(layerId: string, opacity: number): void
  onReorder(layerId: string, toIndex: number): void
  onRemove(layerId: string): void
  onReplacePixels(layerId: string, file: File): void
}

const LayerRow: React.FC<LayerRowProps> = ({
  item,
  index,
  layerCount,
  active,
  busy,
  onSelect,
  onRename,
  onToggleVisibility,
  onToggleLock,
  onOpacityChange,
  onReorder,
  onRemove,
  onReplacePixels
}) => {
  const [name, setName] = React.useState(item.name)
  const { url } = useAssetUrl(item.previewAssetId)

  React.useEffect(() => {
    setName(item.name)
  }, [item.name])

  const commitName = (): void => {
    const next = name.trim()
    if (next.length === 0 || next === item.name) {
      setName(item.name)
      return
    }
    onRename(item.id, next)
  }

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

  const editsDisabled = busy || item.locked

  return (
    <li
      className={styles.layerRow}
      data-testid={`layer-row-${item.id}`}
      data-active={active ? 'true' : 'false'}
      data-locked={item.locked ? 'true' : 'false'}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.layerHeading}>
        <div className={styles.layerHeadingMain}>
          {url !== null ? (
            <Thumbnail className={styles.layerThumb} src={url} alt={`图层缩略图 ${item.name}`} />
          ) : (
            <span className={styles.layerThumb} aria-hidden="true" />
          )}
          <button
            type="button"
            className={styles.layerNameButton}
            aria-pressed={active}
            aria-label={`选择图层 ${item.name}`}
            onClick={() => onSelect(item.id)}
          >
            {item.name}
          </button>
          <span className={styles.layerRole}>{layerRoleLabel(item.role)}</span>
        </div>
        <div className={styles.layerHeadingMeta}>
          <span className={styles.layerRole}>{Math.round(item.opacity * 100)}%</span>
          <Button
            size="icon"
            variant="quiet"
            aria-label={`${item.visible ? '隐藏' : '显示'}图层 ${item.name}`}
            disabled={editsDisabled}
            onClick={() => onToggleVisibility(item.id, !item.visible)}
          >
            {item.visible ? '◉' : '○'}
          </Button>
        </div>
      </div>

      <div className={styles.layerControls}>
        <TextField
          className={styles.layerNameInput}
          aria-label={`重命名图层 ${item.name}`}
          value={name}
          disabled={editsDisabled}
          onChange={(event) => setName(event.target.value)}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitName()
            if (event.key === 'Escape') setName(item.name)
          }}
        />
        <input
          className={styles.opacityRange}
          type="range"
          min={0}
          max={100}
          step={1}
          value={Math.round(item.opacity * 100)}
          aria-label={`不透明度 ${item.name}`}
          disabled={editsDisabled}
          onChange={(event) => onOpacityChange(item.id, Number(event.target.value) / 100)}
        />
        <label className={styles.fileButton}>
          <span>替换像素</span>
          <input
            type="file"
            accept="image/png"
            aria-label={`替换像素 ${item.name}`}
            data-testid={`layer-pixels-${item.id}`}
            disabled={editsDisabled}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file !== undefined) onReplacePixels(item.id, file)
            }}
          />
        </label>
        <Button
          size="sm"
          variant="quiet"
          aria-label={`${item.locked ? '解锁' : '锁定'}图层 ${item.name}`}
          disabled={busy}
          onClick={() => onToggleLock(item.id, !item.locked)}
        >
          {item.locked ? '解锁' : '锁定'}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          aria-label={`上移图层 ${item.name}`}
          disabled={editsDisabled || index >= layerCount - 1}
          onClick={() => move(index + 1)}
        >
          上移
        </Button>
        <Button
          size="sm"
          variant="quiet"
          aria-label={`下移图层 ${item.name}`}
          disabled={editsDisabled || index <= 0}
          onClick={() => move(index - 1)}
        >
          下移
        </Button>
        <Button
          size="sm"
          variant="quiet"
          aria-label={`删除图层 ${item.name}`}
          disabled={editsDisabled || layerCount <= 1}
          onClick={() => onRemove(item.id)}
        >
          删除
        </Button>
      </div>
    </li>
  )
}

/**
 * 列表按画面叠放顺序自上而下展示，索引仍指向文档中自下而上的原始位置：
 * “上移”把条目移向数组末尾（更靠上），键盘方向与按钮文案保持一致。
 */
export const LayerTree: React.FC<LayerTreeProps> = ({
  state,
  activeLayerId,
  busy,
  onSelect,
  onRename,
  onToggleVisibility,
  onToggleLock,
  onOpacityChange,
  onReorder,
  onRemove,
  onAddLayer,
  onReplacePixels
}) => {
  const [filterOpen, setFilterOpen] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  const replaceInputRef = React.useRef<HTMLInputElement | null>(null)
  const activeLayer = state.items.find((item) => item.id === activeLayerId) ?? null
  const query = filter.trim().toLowerCase()
  const ordered = state.items
    .map((item, index) => ({ item, index }))
    .reverse()
    .filter(({ item }) => !filterOpen || query.length === 0 || item.name.toLowerCase().includes(query))
  const replaceDisabled = busy || activeLayer === null || activeLayer.locked

  const pickReplacement = (file: File | undefined): void => {
    if (file === undefined || activeLayer === null) return
    onReplacePixels(activeLayer.id, file)
  }

  return (
    <section className={styles.card} aria-label="图层">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>图层</h2>
        <span className={styles.muted}>{state.items.length} 层</span>
        <div className={styles.layerHeaderActions}>
          <Button size="icon" variant="quiet" aria-label="新增图层" disabled={busy} onClick={onAddLayer}>
            +
          </Button>
          <Button
            size="sm"
            variant={filterOpen ? 'secondary' : 'quiet'}
            aria-pressed={filterOpen}
            onClick={() => setFilterOpen((current) => !current)}
          >
            筛选
          </Button>
        </div>
      </header>
      {filterOpen ? (
        <TextField
          className={styles.layerFilter}
          aria-label="筛选图层"
          placeholder="搜索图层名称"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      ) : null}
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
              active={item.id === activeLayerId}
              busy={busy}
              onSelect={onSelect}
              onRename={onRename}
              onToggleVisibility={onToggleVisibility}
              onToggleLock={onToggleLock}
              onOpacityChange={onOpacityChange}
              onReorder={onReorder}
              onRemove={onRemove}
              onReplacePixels={onReplacePixels}
            />
          ))}
        </ul>
      )}
      <div className={styles.layerFooter}>
        <Button size="sm" variant="secondary" disabled={busy} onClick={onAddLayer}>
          新建
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={replaceDisabled}
          onClick={() => replaceInputRef.current?.click()}
        >
          导入
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={replaceDisabled}
          onClick={() => replaceInputRef.current?.click()}
        >
          替换
        </Button>
        <input
          ref={replaceInputRef}
          className={styles.visuallyHidden}
          type="file"
          accept="image/png"
          aria-label="导入或替换当前图层像素"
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
