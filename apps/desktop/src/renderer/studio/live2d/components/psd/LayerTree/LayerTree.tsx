import React from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { Button, Disclosure, Icon, Menu, Thumbnail, Toggle } from '@agent2live/ui-kit'
import { useAssetUrl } from '@studio/hooks'
import type {
  Live2DLayerDocumentItem,
  Live2DLayerDocumentState,
  Live2DLayerStateDefinition
} from '@agent2live/contracts'
import { resolvePreviewVisibility } from '../../../views/PsdView/psd-view'
import styles from '../../../views/PsdView/PsdView.module.scss'

export interface LayerTreeProps {
  state: Live2DLayerDocumentState
  selectedLayerIds: readonly string[]
  activeLayerId: string | null
  /** 当前预览状态；仅用于分组展开、弱化被隐藏的基础层，不修改文档显隐。 */
  activeLayerStateId?: string | null
  /** 页面内预览显隐覆盖；只影响图层树与画布显示，不写入文档。 */
  visibilityOverrides?: ReadonlyMap<string, boolean>
  busy: boolean
  onToggleSelect(layerId: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
  onRemoveLayer(layerId: string): void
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
  visible: boolean
  stateHidden?: boolean
  showVisibilityToggle?: boolean
  drag: LayerRowDragProps
  onSelect(layerId: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
  onContextMenu(layerId: string, event: React.MouseEvent<HTMLLIElement>): void
}

interface LayerVisibilityToggleProps {
  item: Live2DLayerDocumentItem
  visible: boolean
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

const LayerVisibilityToggle: React.FC<LayerVisibilityToggleProps> = ({
  item,
  visible,
  disabled,
  onToggle
}) => (
  <Icon
    interactive
    size={16}
    glyphSize={12}
    label={`${visible ? '隐藏' : '显示'}图层 ${item.name}`}
    disabled={disabled}
    className={styles.layerGlyph!}
    data-visible={visible ? 'true' : 'false'}
    onClick={() => onToggle(item.id, !visible)}
  >
    {visible ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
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
  visible,
  stateHidden = false,
  showVisibilityToggle = true,
  drag,
  onSelect,
  onToggleVisibility,
  onToggleLock,
  onReorder,
  onContextMenu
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
      onContextMenu={(event) => onContextMenu(item.id, event)}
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
        <LayerVisibilityToggle item={item} visible={visible} disabled={busy} onToggle={onToggleVisibility} />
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

interface LayerContextMenuTarget {
  layerId: string
  x: number
  y: number
}

interface LayerContextMenuProps {
  target: LayerContextMenuTarget | null
  layer: Live2DLayerDocumentItem | null
  layerCount: number
  busy: boolean
  onRemoveLayer(layerId: string): void
  onClose(): void
}

function removeBlockedReason(layer: Live2DLayerDocumentItem | null, layerCount: number): string | null {
  if (layer === null) return null
  if (layer.locked) return '先解锁图层'
  if (layerCount <= 1) return '至少保留一个图层'
  return null
}

/** 图层行右键菜单只承载删除；锁定、忙碌或仅剩一层时禁用并说明原因。 */
const LayerContextMenu: React.FC<LayerContextMenuProps> = ({
  target,
  layer,
  layerCount,
  busy,
  onRemoveLayer,
  onClose
}) => {
  const reason = removeBlockedReason(layer, layerCount)
  const disabled = busy || layer === null || reason !== null
  return (
    <Menu
      label="图层操作"
      position={target === null ? null : { x: target.x, y: target.y }}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      groups={[
        {
          id: 'layer',
          items: [
            {
              id: 'remove-layer',
              label: '删除图层',
              tone: 'danger',
              disabled,
              ...(reason === null ? {} : { description: reason }),
              onSelect: () => {
                if (layer !== null) onRemoveLayer(layer.id)
              }
            }
          ]
        }
      ]}
    />
  )
}

interface LayerTreeLayout {
  activeLayer: Live2DLayerDocumentItem | null
  ordered: OrderedLayer[]
  baseOrdered: OrderedLayer[]
  stateGroups: Array<{ definition: Live2DLayerStateDefinition; items: OrderedLayer[] }>
  ungroupedStateLayers: OrderedLayer[]
  visible: ReadonlySet<string>
}

/** 图层树分组、计数与预览可见集合只依赖文档和显隐覆盖，集中在纯计算里保持组件渲染清晰。 */
function layerTreeLayout(
  state: Live2DLayerDocumentState,
  activeLayerId: string | null,
  activeLayerStateId: string | null,
  visibilityOverrides: ReadonlyMap<string, boolean> | undefined
): LayerTreeLayout {
  const ordered = state.items.map((item, index) => ({ item, index })).reverse()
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
  return {
    activeLayer: state.items.find((item) => item.id === activeLayerId) ?? null,
    ordered,
    baseOrdered,
    stateGroups,
    ungroupedStateLayers,
    visible: resolvePreviewVisibility(state, activeLayerStateId, visibilityOverrides)
  }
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
  visibleLayerIds: ReadonlySet<string>
  dragPropsOf(layerId: string): LayerRowDragProps
  onToggleSelect(layerId: string): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
  onLayerContextMenu(layerId: string, event: React.MouseEvent<HTMLLIElement>): void
}

const LayerStateGroup: React.FC<LayerStateGroupProps> = ({
  definition,
  items,
  layerCount,
  selectedLayerIds,
  activeLayerStateId,
  busy,
  activeLayerId,
  visibleLayerIds,
  dragPropsOf,
  onToggleSelect,
  onToggleLock,
  onReorder,
  onLayerContextMenu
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
              visible={visibleLayerIds.has(item.id)}
              showVisibilityToggle={false}
              drag={dragPropsOf(item.id)}
              onSelect={onToggleSelect}
              onToggleVisibility={() => undefined}
              onToggleLock={onToggleLock}
              onReorder={onReorder}
              onContextMenu={onLayerContextMenu}
            />
          ))}
        </ul>
      </Disclosure>
    </li>
  )
}

interface LayerTreeListProps {
  state: Live2DLayerDocumentState
  selectedLayerIds: readonly string[]
  activeLayerId: string | null
  activeLayerStateId: string | null
  busy: boolean
  visible: ReadonlySet<string>
  baseOrdered: OrderedLayer[]
  stateGroups: LayerTreeLayout['stateGroups']
  ungroupedStateLayers: OrderedLayer[]
  dragPropsOf(layerId: string): LayerRowDragProps
  clearDrop(): void
  onToggleSelect(layerId: string): void
  onToggleVisibility(layerId: string, visible: boolean): void
  onToggleLock(layerId: string, locked: boolean): void
  onReorder(layerId: string, toIndex: number): void
  onContextMenu(layerId: string, event: React.MouseEvent<HTMLLIElement>): void
}

const BaseLayerRows: React.FC<LayerTreeListProps> = ({
  state,
  selectedLayerIds,
  busy,
  visible,
  baseOrdered,
  dragPropsOf,
  onToggleSelect,
  onToggleVisibility,
  onToggleLock,
  onReorder,
  onContextMenu
}) => (
  <>
    {baseOrdered.map(({ item, index }) => (
      <LayerRow
        key={item.id}
        item={item}
        index={index}
        layerCount={state.items.length}
        active={selectedLayerIds.includes(item.id)}
        busy={busy}
        visible={visible.has(item.id)}
        stateHidden={!visible.has(item.id)}
        drag={dragPropsOf(item.id)}
        onSelect={onToggleSelect}
        onToggleVisibility={onToggleVisibility}
        onToggleLock={onToggleLock}
        onReorder={onReorder}
        onContextMenu={onContextMenu}
      />
    ))}
  </>
)

const LayerStateGroups: React.FC<LayerTreeListProps> = ({
  state,
  selectedLayerIds,
  activeLayerId,
  activeLayerStateId,
  busy,
  visible,
  stateGroups,
  ungroupedStateLayers,
  dragPropsOf,
  onToggleSelect,
  onToggleLock,
  onReorder,
  onContextMenu
}) => (
  <>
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
        visibleLayerIds={visible}
        dragPropsOf={dragPropsOf}
        onToggleSelect={onToggleSelect}
        onToggleLock={onToggleLock}
        onReorder={onReorder}
        onLayerContextMenu={onContextMenu}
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
        visibleLayerIds={visible}
        dragPropsOf={dragPropsOf}
        onToggleSelect={onToggleSelect}
        onToggleLock={onToggleLock}
        onReorder={onReorder}
        onLayerContextMenu={onContextMenu}
      />
    )}
  </>
)

const LayerTreeList: React.FC<LayerTreeListProps> = (props) => {
  const clearDropOutsideList = (event: React.DragEvent<HTMLUListElement>): void => {
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) return
    props.clearDrop()
  }
  if (
    props.baseOrdered.length === 0 &&
    props.stateGroups.length === 0 &&
    props.ungroupedStateLayers.length === 0
  ) {
    return <p className={styles.muted}>没有匹配的图层。</p>
  }
  return (
    <ul className={styles.layerList} aria-label="图层列表" onDragLeave={clearDropOutsideList}>
      <BaseLayerRows {...props} />
      <LayerStateGroups {...props} />
    </ul>
  )
}

export const LayerTree: React.FC<LayerTreeProps> = ({
  state,
  selectedLayerIds,
  activeLayerId,
  activeLayerStateId = null,
  visibilityOverrides,
  busy,
  onToggleSelect,
  onToggleVisibility,
  onToggleLock,
  onReorder,
  onRemoveLayer,
  onImportLayer,
  onReplacePixels
}) => {
  const { activeLayer, ordered, baseOrdered, stateGroups, ungroupedStateLayers, visible } = layerTreeLayout(
    state,
    activeLayerId,
    activeLayerStateId,
    visibilityOverrides
  )
  const { dragPropsOf, clearDrop } = useLayerDrag(ordered, onReorder)
  const [contextMenu, setContextMenu] = React.useState<LayerContextMenuTarget | null>(null)
  const contextLayer =
    contextMenu === null ? null : (state.items.find((item) => item.id === contextMenu.layerId) ?? null)

  const openContextMenu = (layerId: string, event: React.MouseEvent<HTMLLIElement>): void => {
    event.preventDefault()
    setContextMenu({ layerId, x: event.clientX, y: event.clientY })
  }

  return (
    <section className={`${styles.card} ${styles.layerPanel}`} aria-label="图层">
      <header className={styles.layerHeader}>
        <h2 className={styles.layerTitle}>图层</h2>
        <span className={styles.layerCountLabel} data-testid="layer-count-summary">
          {state.items.length} 层
        </span>
        <span className={styles.layerHeaderSpacer} aria-hidden="true" />
      </header>
      <LayerTreeList
        state={state}
        selectedLayerIds={selectedLayerIds}
        activeLayerId={activeLayerId}
        activeLayerStateId={activeLayerStateId}
        busy={busy}
        visible={visible}
        baseOrdered={baseOrdered}
        stateGroups={stateGroups}
        ungroupedStateLayers={ungroupedStateLayers}
        dragPropsOf={dragPropsOf}
        clearDrop={clearDrop}
        onToggleSelect={onToggleSelect}
        onToggleVisibility={onToggleVisibility}
        onToggleLock={onToggleLock}
        onReorder={onReorder}
        onContextMenu={openContextMenu}
      />
      <LayerTreeFooter
        busy={busy}
        activeLayer={activeLayer}
        onImportLayer={onImportLayer}
        onReplacePixels={onReplacePixels}
      />
      <LayerContextMenu
        target={contextMenu}
        layer={contextLayer}
        layerCount={state.items.length}
        busy={busy}
        onRemoveLayer={onRemoveLayer}
        onClose={() => setContextMenu(null)}
      />
    </section>
  )
}
