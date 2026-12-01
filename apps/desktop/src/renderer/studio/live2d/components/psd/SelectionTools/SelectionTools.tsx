import React from 'react'
import { Button, TextField } from '@agent2live/design-system'
import type { MaskBooleanOperation } from '../../../views/PsdView/selection/mask-ops'
import type { SelectionTool } from '../PsdCanvas'
import styles from '../../../views/PsdView/PsdView.module.scss'

export type SelectionToolsLayout = 'toolbar' | 'panel'

export interface SelectionToolsProps {
  tool: SelectionTool
  onToolChange(tool: SelectionTool): void
  booleanOp: MaskBooleanOperation
  onBooleanOpChange(op: MaskBooleanOperation): void
  tolerance: number
  onToleranceChange(tolerance: number): void
  contiguous: boolean
  onContiguousChange(contiguous: boolean): void
  hasSelection: boolean
  canSelect: boolean
  moving: boolean
  onSelectAll(): void
  onClear(): void
  onInvert(): void
  onExpand(radius: number): void
  onContract(radius: number): void
  onNudge(deltaX: number, deltaY: number): void
  onCommitMove(): void
  onCancelMove(): void
}

export interface SelectionToolsComponentProps extends SelectionToolsProps {
  layout?: SelectionToolsLayout
  disabled?: boolean
}

interface ToolGroupProps {
  tool: SelectionTool
  onToolChange(tool: SelectionTool): void
}

interface BooleanGroupProps {
  booleanOp: MaskBooleanOperation
  onBooleanOpChange(op: MaskBooleanOperation): void
  hasSelection: boolean
  onInvert(): void
}

interface ToleranceGroupProps {
  tool: SelectionTool
  tolerance: number
  onToleranceChange(tolerance: number): void
  contiguous: boolean
  onContiguousChange(contiguous: boolean): void
}

interface EdgeGroupProps {
  hasSelection: boolean
  onExpand(radius: number): void
  onContract(radius: number): void
}

interface SelectionActionsProps {
  hasSelection: boolean
  canSelect: boolean
  moving: boolean
  onSelectAll(): void
  onClear(): void
  onNudge(deltaX: number, deltaY: number): void
  onCommitMove(): void
  onCancelMove(): void
}

const TOOL_ENTRIES: ReadonlyArray<{ tool: SelectionTool; label: string; shortcut: string }> = [
  { tool: 'wand', label: '魔棒', shortcut: 'W' },
  { tool: 'lasso', label: '套索', shortcut: 'L' },
  { tool: 'polygon', label: '多边形', shortcut: 'P' },
  { tool: 'rect', label: '矩形', shortcut: 'M' }
]

const BOOLEAN_ENTRIES: ReadonlyArray<{ op: MaskBooleanOperation; label: string }> = [
  { op: 'add', label: '加选' },
  { op: 'subtract', label: '减选' },
  { op: 'intersect', label: '交集' }
]

const TOOL_SHORTCUTS: Record<string, SelectionTool> = {
  w: 'wand',
  l: 'lasso',
  p: 'polygon',
  m: 'rect'
}

/** 工具栏按钮显示快捷键，状态摘要与无障碍标签复用同一份短标签。 */
export const SELECTION_TOOL_LABELS: Record<SelectionTool, string> = {
  wand: '魔棒',
  lasso: '套索',
  polygon: '多边形',
  rect: '矩形'
}

export const SELECTION_BOOLEAN_LABELS: Record<MaskBooleanOperation, string> = {
  replace: '新选区',
  add: '加选',
  subtract: '减选',
  intersect: '交集',
  invert: '反选'
}

const TOOLBAR_EXPAND_RADIUS = 2

function editableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  )
}

const ToolGroup: React.FC<ToolGroupProps> = ({ tool, onToolChange }) => {
  return (
    <div className={styles.controlGroup} role="group" aria-label="选区方式">
      {TOOL_ENTRIES.map((entry) => (
        <button
          key={entry.tool}
          type="button"
          className={styles.toolChip}
          data-active={tool === entry.tool ? 'true' : 'false'}
          aria-pressed={tool === entry.tool}
          onClick={() => onToolChange(entry.tool)}
        >
          {`${entry.label} ${entry.shortcut}`}
        </button>
      ))}
    </div>
  )
}

const BooleanGroup: React.FC<BooleanGroupProps> = ({
  booleanOp,
  onBooleanOpChange,
  hasSelection,
  onInvert
}) => {
  return (
    <div className={styles.controlGroup} role="group" aria-label="选区组合方式">
      {BOOLEAN_ENTRIES.map((entry) => (
        <button
          key={entry.op}
          type="button"
          className={`${styles.toolChip} ${styles.toolChipCompact}`}
          data-active={booleanOp === entry.op ? 'true' : 'false'}
          aria-pressed={booleanOp === entry.op}
          onClick={() => onBooleanOpChange(booleanOp === entry.op ? 'replace' : entry.op)}
        >
          {entry.label}
        </button>
      ))}
      <button
        type="button"
        className={`${styles.toolChip} ${styles.toolChipCompact}`}
        disabled={!hasSelection}
        onClick={onInvert}
      >
        反选
      </button>
    </div>
  )
}

const ToleranceGroup: React.FC<ToleranceGroupProps> = ({
  tool,
  tolerance,
  onToleranceChange,
  contiguous,
  onContiguousChange
}) => {
  return (
    <div className={styles.toolParams}>
      <label className={styles.toleranceField}>
        容差
        <input
          className={styles.toleranceInput}
          type="number"
          min={0}
          max={255}
          aria-label="容差"
          value={tolerance}
          disabled={tool !== 'wand'}
          onChange={(event) => {
            const next = Math.min(255, Math.max(0, Math.trunc(Number(event.target.value)) || 0))
            onToleranceChange(next)
          }}
        />
      </label>
      <label className={styles.contiguousToggle} data-active={contiguous ? 'true' : 'false'}>
        <input
          className={styles.visuallyHidden}
          type="checkbox"
          checked={contiguous}
          disabled={tool !== 'wand'}
          onChange={(event) => onContiguousChange(event.target.checked)}
        />
        <span>连续</span>
      </label>
    </div>
  )
}

const EdgeGroup: React.FC<EdgeGroupProps> = ({ hasSelection, onExpand, onContract }) => {
  return (
    <div className={styles.controlGroup}>
      <button
        type="button"
        className={styles.toolAction}
        disabled={!hasSelection}
        onClick={() => onExpand(TOOLBAR_EXPAND_RADIUS)}
      >
        扩边 2px
      </button>
      <button
        type="button"
        className={styles.toolAction}
        disabled={!hasSelection}
        onClick={() => onContract(TOOLBAR_EXPAND_RADIUS)}
      >
        收边 2px
      </button>
    </div>
  )
}

const SelectionActions: React.FC<SelectionActionsProps> = ({
  hasSelection,
  canSelect,
  moving,
  onSelectAll,
  onClear,
  onNudge,
  onCommitMove,
  onCancelMove
}) => {
  return (
    <div className={styles.controlGroup}>
      <Button size="sm" variant="quiet" disabled={!canSelect} onClick={onSelectAll}>
        全选
      </Button>
      <Button size="sm" variant="quiet" disabled={!hasSelection} onClick={onClear}>
        清除选区
      </Button>
      {hasSelection ? (
        <>
          <Button size="sm" variant="quiet" aria-label="选区左移" onClick={() => onNudge(-1, 0)}>
            ←
          </Button>
          <Button size="sm" variant="quiet" aria-label="选区右移" onClick={() => onNudge(1, 0)}>
            →
          </Button>
          <Button size="sm" variant="quiet" aria-label="选区上移" onClick={() => onNudge(0, -1)}>
            ↑
          </Button>
          <Button size="sm" variant="quiet" aria-label="选区下移" onClick={() => onNudge(0, 1)}>
            ↓
          </Button>
          <Button size="sm" variant="secondary" disabled={!moving} onClick={onCommitMove}>
            应用选区移动
          </Button>
          <Button size="sm" variant="quiet" disabled={!moving} onClick={onCancelMove}>
            取消选区移动
          </Button>
        </>
      ) : null}
    </div>
  )
}

export const SelectionTools: React.FC<SelectionToolsComponentProps> = ({
  layout = 'toolbar',
  disabled = false,
  ...props
}) => {
  const [radiusText, setRadiusText] = React.useState('1')
  const radius = Math.max(0, Math.trunc(Number(radiusText)) || 0)

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey || editableTarget(event.target)) return
    const tool = TOOL_SHORTCUTS[event.key.toLowerCase()]
    if (tool === undefined) return
    event.preventDefault()
    props.onToolChange(tool)
  }

  const toolbar = (
    <section
      className={styles.selectionToolbar}
      role="toolbar"
      aria-label="选区工具"
      onKeyDown={handleKeyDown}
    >
      <ToolGroup tool={props.tool} onToolChange={props.onToolChange} />
      <span className={styles.toolbarDivider} aria-hidden="true" />
      <BooleanGroup
        booleanOp={props.booleanOp}
        onBooleanOpChange={props.onBooleanOpChange}
        hasSelection={props.hasSelection}
        onInvert={props.onInvert}
      />
      <span className={styles.toolbarDivider} aria-hidden="true" />
      <ToleranceGroup
        tool={props.tool}
        tolerance={props.tolerance}
        onToleranceChange={props.onToleranceChange}
        contiguous={props.contiguous}
        onContiguousChange={props.onContiguousChange}
      />
      <span className={styles.toolbarSpacer} aria-hidden="true" />
      <EdgeGroup hasSelection={props.hasSelection} onExpand={props.onExpand} onContract={props.onContract} />
    </section>
  )

  const content =
    layout === 'toolbar' ? (
      toolbar
    ) : (
      <section className={styles.card} aria-label="选区工具">
        <header className={styles.cardHeader}>
          <h2 className={styles.cardTitle}>选区工具</h2>
        </header>
        {toolbar}
        <SelectionActions
          hasSelection={props.hasSelection}
          canSelect={props.canSelect}
          moving={props.moving}
          onSelectAll={props.onSelectAll}
          onClear={props.onClear}
          onNudge={props.onNudge}
          onCommitMove={props.onCommitMove}
          onCancelMove={props.onCancelMove}
        />
        <div className={styles.toolRow}>
          <TextField
            className={styles.compactInput}
            aria-label="半径"
            type="number"
            min={0}
            max={64}
            value={radiusText}
            onChange={(event) => setRadiusText(event.target.value)}
          />
          <Button
            size="sm"
            variant="quiet"
            disabled={!props.hasSelection}
            onClick={() => props.onExpand(radius)}
          >
            扩展选区
          </Button>
          <Button
            size="sm"
            variant="quiet"
            disabled={!props.hasSelection}
            onClick={() => props.onContract(radius)}
          >
            收缩选区
          </Button>
        </div>
        <p className={styles.muted}>
          画布获得焦点后，方向键微调选区（Shift 为 10 像素），Enter 应用，Esc 取消；多边形套索双击闭合。
        </p>
      </section>
    )

  return (
    <fieldset className={styles.selectionFieldset} disabled={disabled} aria-disabled={disabled || undefined}>
      {content}
    </fieldset>
  )
}
