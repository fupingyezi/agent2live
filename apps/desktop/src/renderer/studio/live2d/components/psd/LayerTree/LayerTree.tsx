import React from 'react'
import { Button, Disclosure, Icon, Thumbnail, Toggle } from '@agent2live/ui-kit'
import { useAssetUrl } from '@studio/hooks'
import {
  resolveLayerVisibility,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerStateDefinition
} from '@agent2live/contracts'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerTreeProps {
  state: Live2DLayerDocumentState
  selectedLayerIds: readonly string[]
  activeLayerId: string | null
  /** 当前预览状态；仅用于分组展开、弱化被隐藏的基础层，不修改文档显隐。 */
  activeLayerStateId?: string | null
  busy: boolean
  onToggleSelect(layerId: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
  onImportLayer(file: File): void
  onReplacePixels(layerId: string, file: File): void
}

type DropPosition = 'before' | 'after'

interface OrderedLayer {
  item: Live2DLayerDocumentItem
  index: number
}

interface LayerDropTarget {
  layerId: string
  position: DropPosition
}

interface LayerRowDragProps {
  dragging: boolean
  dropPosition: DropPosition | null
  onDragStart(event: React.DragEvent<HTMLLIElement>): void
  onDragOver(event: React.DragEvent<HTMLLIElement>): void
  onDrop(event: React.DragEvent<HTMLLIElement>): void
  onDragEnd(): void
}

interface LayerRowProps {
  item: Live2DLayerDocumentItem
  index: number
  layerCount: number
  active: boolean
  busy: boolean
  stateHidden?: boolean
  showVisibilityToggle?: boolean
  drag: LayerRowDragProps
  onSelect(layerId: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
}

interface LayerVisibilityToggleProps {
  item: Live2DLayerDocumentItem
  disabled: boolean
  onToggle(layerId: string, visible: boolean): void
}

interface LayerLockToggleProps {
  item: Live2DLayerDocumentItem
  disabled: boolean
  onToggle(layerId: string, locked: boolean): void
}

interface LayerTreeFooterProps {
  busy: boolean
  activeLayer: Live2DLayerDocumentItem | null
  onImportLayer(file: File): void
  onReplacePixels(layerId: string, file: File): void
}

/**
 * 列表按画面叠放顺序自上而下展示，拖拽落点按目标行中线分为上方或下方，
 * 再换算成提交给 reorder_layer 的最终文档索引。
 */
function reorderToIndex(
  ordered: readonly OrderedLayer[],
  sourceId: string,
  targetId: string,
  position: DropPosition
): number | null {
  const sourcePos = ordered.findIndex((entry) => entry.item.id === sourceId)
  const targetPos = ordered.findIndex((entry) => entry.item.id === targetId)
  if (sourcePos < 0 || targetPos < 0 || sourcePos === targetPos) return null
  let slot = targetPos + (position === 'after' ? 1 : 0)
  if (sourcePos < slot) slot -= 1
  if (slot === sourcePos) return null
  return ordered.length - 1 - slot
}

function dropPositionAt(element: Element, clientY: number): DropPosition {
  const rect = element.getBoundingClientRect()
  return clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

function useLayerDrag(
  ordered: readonly OrderedLayer[],
  onReorder: (layerId: string, toIndex: number) => void
): { dragPropsOf(layerId: string): LayerRowDragProps; clearDrop(): void } {
  const [draggedId, setDraggedId] = React.useState<string | null>(null)
  const draggedRef = React.useRef<string | null>(null)
  const [drop, setDrop] = React.useState<LayerDropTarget | null>(null)

  const reset = (): void => {
    draggedRef.current = null
    setDraggedId(null)
    setDrop(null)
  }

  const start = (layerId: string, event: React.DragEvent<HTMLLIElement>): void => {
    const entry = ordered.find((candidate) => candidate.item.id === layerId)
    if (entry === undefined || entry.item.locked) {
      event.preventDefault()
      return
    }
    draggedRef.current = layerId
    setDraggedId(layerId)
    if (event.dataTransfer != null) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', layerId)
    }
  }

  const over = (targetId: string, event: React.DragEvent<HTMLLIElement>): void => {
    if (draggedRef.current === null || draggedRef.current === targetId) return
    event.preventDefault()
    if (event.dataTransfer != null) event.dataTransfer.dropEffect = 'move'
    const position = dropPositionAt(event.currentTarget, event.clientY)
    setDrop((current) =>
      current !== null && current.layerId === targetId && current.position === position
        ? current
        : { layerId: targetId, position }
    )
  }

  const dropOn = (targetId: string, event: React.DragEvent<HTMLLIElement>): void => {
    const sourceId = draggedRef.current
    if (sourceId === null) return
    event.preventDefault()
    const position = dropPositionAt(event.currentTarget, event.clientY)
    const toIndex = reorderToIndex(ordered, sourceId, targetId, position)
    reset()
    if (toIndex !== null) onReorder(sourceId, toIndex)
  }

  const clearDrop = (): void => {
    setDrop(null)
  }

  const dragPropsOf = (layerId: string): LayerRowDragProps => ({
    dragging: draggedId === layerId,
    dropPosition: drop?.layerId === layerId ? drop.position : null,
    onDragStart: (event) => start(layerId, event),
    onDragOver: (event) => over(layerId, event),
    onDrop: (event) => dropOn(layerId, event),
    onDragEnd: reset
  })

  return { dragPropsOf, clearDrop }
}

const LayerVisibilityToggle: React.FC<LayerVisibilityToggleProps> = ({ item, disabled, onToggle }) => (
  <Icon
    interactive
    size={16}
    label={`${item.visible ? '隐藏' : '显示'}图层 ${item.name}`}
    disabled={disabled}
    className={styles.layerGlyph!}
    onClick={() => onToggle(item.id, !item.visible)}
  >
    <span
      className={styles.layerVisibilityDot}
      data-visible={item.visible ? 'true' : 'false'}
      aria-hidden="true"
    />
  </Icon>
)

const LayerLockToggle: React.FC<LayerLockToggleProps> = ({ item, disabled, onToggle }) => (
  <Icon
    interactive
    size={16}
    label={`${item.locked ? '解锁' : '锁定'}图层 ${item.name}`}
    disabled={disabled}
    className={styles.layerGlyph!}
    onClick={() => onToggle(item.id, !item.locked)}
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
)

const LayerRow: React.FC<LayerRowProps> = ({
  item,
  index,
  layerCount,
  active,
  busy,
  stateHidden = false,
  showVisibilityToggle = true,
  drag,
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
      data-state-hidden={stateHidden ? 'true' : 'false'}
      data-source-kind={item.source?.kind ?? 'base'}
      data-dragging={drag.dragging ? 'true' : 'false'}
      data-drop={drag.dropPosition ?? undefined}
      draggable={!editsDisabled}
      onDragStart={drag.onDragStart}
      onDragOver={drag.onDragOver}
      onDrop={drag.onDrop}
      onDragEnd={drag.onDragEnd}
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
        {item.source?.kind === 'missing_layer' ? <span className={styles.layerBadge}>补层</span> : null}
      </Toggle>
      {showVisibilityToggle ? (
        <LayerVisibilityToggle item={item} disabled={editsDisabled} onToggle={onToggleVisibility} />
      ) : null}
      <LayerLockToggle item={item} disabled={busy} onToggle={onToggleLock} />
    </li>
  )
}

const LayerTreeFooter: React.FC<LayerTreeFooterProps> = ({
  busy,
  activeLayer,
  onImportLayer,
  onReplacePixels
}) => {
  const importInputRef = React.useRef<HTMLInputElement | null>(null)
  const replaceInputRef = React.useRef<HTMLInputElement | null>(null)
  const replaceDisabled = busy || activeLayer === null || activeLayer.locked

  const pickReplacement = (file: File | undefined): void => {
    if (file === undefined || activeLayer === null) return
    onReplacePixels(activeLayer.id, file)
  }

  return (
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
  )
}

/**
 * 列表按画面叠放顺序自上而下展示，索引仍指向文档中自下而上的原始位置；
 * 行内只保留缩略图、名称、可见/锁定开关与拖拽排序。
 */
interface LayerStateGroupProps {
  definition: Live2DLayerStateDefinition
  items: readonly OrderedLayer[]
  layerCount: number
  selectedLayerIds: readonly string[]
  activeLayerStateId: string | null
  busy: boolean
  activeLayerId: string | null
  dragPropsOf(layerId: string): LayerRowDragProps
  onToggleSelect(layerId: string): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
}

const LayerStateGroup: React.FC<LayerStateGroupProps> = ({
  definition,
  items,
  layerCount,
  selectedLayerIds,
  activeLayerStateId,
  busy,
  activeLayerId,
  dragPropsOf,
  onToggleSelect,
  onToggleLock,
  onReorder
}) => {
  if (items.length === 0) return null
  const highlighted =
    activeLayerStateId === definition.id || items.some(({ item }) => selectedLayerIds.includes(item.id))
  return (
    <li className={styles.layerStateGroup}>
      <Disclosure
        key={`${definition.id}:${highlighted ? 'active' : 'idle'}`}
        summary={`图层状态：${definition.label}`}
        defaultOpen={highlighted}
        className={styles.layerStateDisclosure!}
      >
        <ul className={styles.layerStateList} aria-label={`图层状态 ${definition.label}`}>
          {items.map(({ item, index }) => (
            <LayerRow
              key={item.id}
              item={item}
              index={index}
              layerCount={layerCount}
              active={selectedLayerIds.includes(item.id)}
              busy={busy}
              showVisibilityToggle={false}
              drag={dragPropsOf(item.id)}
              onSelect={onToggleSelect}
              onToggleVisibility={() => undefined}
              onToggleLock={onToggleLock}
              onReorder={onReorder}
            />
          ))}
        </ul>
      </Disclosure>
    </li>
  )
}

export const LayerTree: React.FC<LayerTreeProps> = ({
  state,
  selectedLayerIds,
  activeLayerId,
  activeLayerStateId = null,
  busy,
  onToggleSelect,
  onToggleVisibility,
  onToggleLock,
  onReorder,
  onImportLayer,
  onReplacePixels
}) => {
  const activeLayer = state.items.find((item) => item.id === activeLayerId) ?? null
  const ordered = state.items.map((item, index) => ({ item, index })).reverse()
  const { dragPropsOf, clearDrop } = useLayerDrag(ordered, onReorder)
  const layerStates = state.layerStates ?? []
  const stateLayerIds = new Set(layerStates.flatMap((definition) => definition.showLayerIds))
  for (const item of state.items) {
    if (item.source?.kind === 'layer_state') stateLayerIds.add(item.id)
  }
  const baseOrdered = ordered.filter(({ item }) => !stateLayerIds.has(item.id))
  const stateGroups = layerStates.map((definition) => ({
    definition,
    items: ordered.filter(({ item }) => definition.showLayerIds.includes(item.id))
  }))
  const ungroupedStateLayers = ordered.filter(
    ({ item }) =>
      stateLayerIds.has(item.id) &&
      !layerStates.some((definition) => definition.showLayerIds.includes(item.id))
  )
  const activeState = layerStates.find((definition) => definition.id === activeLayerStateId) ?? null
  const hiddenByState = new Set(activeState?.hideLayerIds ?? [])
  const visible = resolveLayerVisibility(state, activeLayerStateId)
  const baseCount = state.items.filter(
    (item) => !stateLayerIds.has(item.id) && item.source?.kind !== 'missing_layer'
  ).length
  const missingCount = state.items.filter(
    (item) => !stateLayerIds.has(item.id) && item.source?.kind === 'missing_layer'
  ).length
  const stateLayerCount = state.items.length - baseCount - missingCount

  const clearDropOutsideList = (event: React.DragEvent<HTMLUListElement>): void => {
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) return
    clearDrop()
  }

  return (
    <section className={`${styles.card} ${styles.layerPanel}`} aria-label="图层">
      <header className={styles.layerHeader}>
        <h2 className={styles.layerTitle}>图层</h2>
        <span className={styles.layerCountLabel} data-testid="layer-count-summary">
          {state.items.length} 层 · 基础 {baseCount} / 补层 {missingCount} / 表情 {stateLayerCount}
        </span>
        <span className={styles.layerHeaderSpacer} aria-hidden="true" />
      </header>
      {ordered.length === 0 ? (
        <p className={styles.muted}>没有匹配的图层。</p>
      ) : (
        <ul className={styles.layerList} aria-label="图层列表" onDragLeave={clearDropOutsideList}>
          {baseOrdered.map(({ item, index }) => (
            <LayerRow
              key={item.id}
              item={item}
              index={index}
              layerCount={state.items.length}
              active={selectedLayerIds.includes(item.id)}
              busy={busy}
              stateHidden={
                hiddenByState.has(item.id) || (activeState !== null && item.visible && !visible.has(item.id))
              }
              drag={dragPropsOf(item.id)}
              onSelect={onToggleSelect}
              onToggleVisibility={onToggleVisibility}
              onToggleLock={onToggleLock}
              onReorder={onReorder}
            />
          ))}
          {stateGroups.map(({ definition, items }) => (
            <LayerStateGroup
              key={definition.id}
              definition={definition}
              items={items}
              layerCount={state.items.length}
              selectedLayerIds={selectedLayerIds}
              activeLayerStateId={activeLayerStateId}
              busy={busy}
              activeLayerId={activeLayerId}
              dragPropsOf={dragPropsOf}
              onToggleSelect={onToggleSelect}
              onToggleLock={onToggleLock}
              onReorder={onReorder}
            />
          ))}
          {ungroupedStateLayers.length === 0 ? null : (
            <LayerStateGroup
              definition={{
                id: 'ungrouped',
                label: '未分组',
                showLayerIds: [],
                hideLayerIds: [],
                source: 'manual',
                editRunId: ''
              }}
              items={ungroupedStateLayers}
              layerCount={state.items.length}
              selectedLayerIds={selectedLayerIds}
              activeLayerStateId={activeLayerStateId}
              busy={busy}
              activeLayerId={activeLayerId}
              dragPropsOf={dragPropsOf}
              onToggleSelect={onToggleSelect}
              onToggleLock={onToggleLock}
              onReorder={onReorder}
            />
          )}
        </ul>
      )}
      <LayerTreeFooter
        busy={busy}
        activeLayer={activeLayer}
        onImportLayer={onImportLayer}
        onReplacePixels={onReplacePixels}
      />
    </section>
  )
}
