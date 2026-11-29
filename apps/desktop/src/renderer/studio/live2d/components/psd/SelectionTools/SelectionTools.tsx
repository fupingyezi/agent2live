import React from 'react'
import { Button, Field, TextField } from '@agent2live/design-system'
import type { MaskBooleanOperation } from '../../../views/PsdView/selection/mask-ops'
import type { SelectionTool } from '../PsdCanvas'
import styles from '../../../views/PsdView/PsdView.module.scss'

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

const TOOL_LABELS: Array<{ tool: SelectionTool; label: string }> = [
  { tool: 'wand', label: '魔棒' },
  { tool: 'lasso', label: '自由套索' },
  { tool: 'polygon', label: '多边形套索' }
]

const BOOLEAN_LABELS: Array<{ op: MaskBooleanOperation; label: string }> = [
  { op: 'replace', label: '新选区' },
  { op: 'add', label: '加选' },
  { op: 'subtract', label: '减选' },
  { op: 'intersect', label: '交集' }
]

export const SelectionTools: React.FC<SelectionToolsProps> = ({
  tool,
  onToolChange,
  booleanOp,
  onBooleanOpChange,
  tolerance,
  onToleranceChange,
  contiguous,
  onContiguousChange,
  hasSelection,
  canSelect,
  moving,
  onSelectAll,
  onClear,
  onInvert,
  onExpand,
  onContract,
  onNudge,
  onCommitMove,
  onCancelMove
}) => {
  const [radiusText, setRadiusText] = React.useState('1')
  const radius = Math.max(0, Math.trunc(Number(radiusText)) || 0)

  return (
    <section className={styles.card} aria-label="选区工具">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>选区工具</h2>
        {hasSelection ? <span className={styles.badge}>已建立选区</span> : null}
      </header>

      <div className={styles.toolRow} role="group" aria-label="选区方式">
        {TOOL_LABELS.map((entry) => (
          <Button
            key={entry.tool}
            size="sm"
            variant={tool === entry.tool ? 'secondary' : 'quiet'}
            aria-pressed={tool === entry.tool}
            onClick={() => onToolChange(entry.tool)}
          >
            {entry.label}
          </Button>
        ))}
      </div>

      <Field label="容差">
        <TextField
          type="number"
          min={0}
          max={255}
          value={String(tolerance)}
          disabled={tool !== 'wand'}
          onChange={(event) => {
            const next = Math.min(255, Math.max(0, Math.trunc(Number(event.target.value)) || 0))
            onToleranceChange(next)
          }}
        />
      </Field>
      <label className={styles.checkboxRow}>
        <input
          type="checkbox"
          checked={contiguous}
          disabled={tool !== 'wand'}
          onChange={(event) => onContiguousChange(event.target.checked)}
        />
        连续填充
      </label>

      <div className={styles.toolRow} role="group" aria-label="布尔运算">
        {BOOLEAN_LABELS.map((entry) => (
          <Button
            key={entry.op}
            size="sm"
            variant={booleanOp === entry.op ? 'secondary' : 'quiet'}
            aria-pressed={booleanOp === entry.op}
            onClick={() => onBooleanOpChange(entry.op)}
          >
            {entry.label}
          </Button>
        ))}
        <Button size="sm" variant="quiet" disabled={!hasSelection} onClick={onInvert}>
          反选
        </Button>
      </div>

      <div className={styles.toolRow}>
        <Button size="sm" variant="quiet" disabled={!canSelect} onClick={onSelectAll}>
          全选
        </Button>
        <Button size="sm" variant="quiet" disabled={!hasSelection} onClick={onClear}>
          清除选区
        </Button>
      </div>

      <div className={styles.toolRow}>
        <Field label="半径">
          <TextField
            type="number"
            min={0}
            max={64}
            value={radiusText}
            onChange={(event) => setRadiusText(event.target.value)}
          />
        </Field>
        <Button size="sm" variant="quiet" disabled={!hasSelection} onClick={() => onExpand(radius)}>
          扩展选区
        </Button>
        <Button size="sm" variant="quiet" disabled={!hasSelection} onClick={() => onContract(radius)}>
          收缩选区
        </Button>
      </div>

      <div className={styles.toolRow} role="group" aria-label="选区移动">
        <Button
          size="sm"
          variant="quiet"
          disabled={!hasSelection}
          aria-label="选区左移"
          onClick={() => onNudge(-1, 0)}
        >
          ←
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={!hasSelection}
          aria-label="选区右移"
          onClick={() => onNudge(1, 0)}
        >
          →
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={!hasSelection}
          aria-label="选区上移"
          onClick={() => onNudge(0, -1)}
        >
          ↑
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={!hasSelection}
          aria-label="选区下移"
          onClick={() => onNudge(0, 1)}
        >
          ↓
        </Button>
        <Button size="sm" variant="secondary" disabled={!hasSelection || !moving} onClick={onCommitMove}>
          应用选区移动
        </Button>
        <Button size="sm" variant="quiet" disabled={!hasSelection || !moving} onClick={onCancelMove}>
          取消选区移动
        </Button>
      </div>

      <p className={styles.muted}>
        画布获得焦点后，方向键微调选区（Shift 为 10 像素），Enter 应用，Esc 取消；多边形套索双击闭合。
      </p>
    </section>
  )
}
