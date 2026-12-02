import React, { useState } from 'react'
import { ChevronRight, Eye, EyeOff, Lock, Unlock } from 'lucide-react'
import { CollapsedRegion } from '../../../internal/CollapsedRegion/CollapsedRegion'
import { cx } from '../../../internal/polymorphic'
import styles from './Tree.module.scss'

export interface TreeItem {
  id: string
  label: React.ReactNode
  children?: TreeItem[]
  selected?: boolean
  visible?: boolean
  locked?: boolean
  disabled?: boolean
}

export interface TreeProps {
  label: string
  items: TreeItem[]
  defaultExpandedIds?: string[]
  expandedIds?: string[]
  selectedId?: string | null
  onExpandedChange?(ids: string[]): void
  onSelect?(id: string): void
  onToggleVisibility?(id: string, visible: boolean): void
  onToggleLock?(id: string, locked: boolean): void
  className?: string
}

interface TreeBranchProps {
  item: TreeItem
  level: number
  expanded: Set<string>
  selectedId: string | null | undefined
  toggleExpanded(id: string): void
  onSelect: ((id: string) => void) | undefined
  onToggleVisibility: ((id: string, visible: boolean) => void) | undefined
  onToggleLock: ((id: string, locked: boolean) => void) | undefined
}

const TreeBranch: React.FC<TreeBranchProps> = ({
  item,
  level,
  expanded,
  selectedId,
  toggleExpanded,
  onSelect,
  onToggleVisibility,
  onToggleLock
}) => {
  const hasChildren = Boolean(item.children?.length)
  const isExpanded = expanded.has(item.id)
  const labelText = typeof item.label === 'string' ? item.label : item.id
  const selected = item.selected || item.id === selectedId
  const visible = item.visible ?? true
  const locked = item.locked ?? false

  return (
    <li role="treeitem" aria-expanded={hasChildren ? isExpanded : undefined} aria-selected={selected}>
      <div
        className={styles.row}
        data-state={selected ? 'selected' : 'default'}
        style={{ paddingInlineStart: `${String(level * 16)}px` }}
      >
        {hasChildren ? (
          <button
            type="button"
            className={styles.expand}
            aria-label={`${isExpanded ? '收起' : '展开'}${labelText}`}
            onClick={() => toggleExpanded(item.id)}
          >
            <ChevronRight
              size={14}
              aria-hidden="true"
              className={cx(styles.chevron, isExpanded && styles.chevronOpen)}
            />
          </button>
        ) : (
          <span className={styles.spacer} />
        )}
        <button
          type="button"
          className={styles.label}
          disabled={item.disabled}
          onClick={() => onSelect?.(item.id)}
        >
          {item.label}
        </button>
        <span className={styles.actions}>
          {onToggleVisibility ? (
            <button
              type="button"
              aria-label={`${visible ? '隐藏' : '显示'}${labelText}`}
              onClick={() => onToggleVisibility(item.id, !visible)}
            >
              {visible ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
          ) : null}
          {onToggleLock ? (
            <button
              type="button"
              aria-label={`${locked ? '解锁' : '锁定'}${labelText}`}
              onClick={() => onToggleLock(item.id, !locked)}
            >
              {locked ? <Unlock size={14} /> : <Lock size={14} />}
            </button>
          ) : null}
        </span>
      </div>
      {hasChildren ? (
        <CollapsedRegion open={isExpanded}>
          <ul role="group" className={styles.children}>
            {item.children?.map((child) => (
              <TreeBranch
                key={child.id}
                item={child}
                level={level + 1}
                expanded={expanded}
                selectedId={selectedId}
                toggleExpanded={toggleExpanded}
                onSelect={onSelect}
                onToggleVisibility={onToggleVisibility}
                onToggleLock={onToggleLock}
              />
            ))}
          </ul>
        </CollapsedRegion>
      ) : null}
    </li>
  )
}

export const Tree: React.FC<TreeProps> = ({
  label,
  items,
  defaultExpandedIds = [],
  expandedIds,
  selectedId = null,
  onExpandedChange,
  onSelect,
  onToggleVisibility,
  onToggleLock,
  className
}) => {
  const [internalExpanded, setInternalExpanded] = useState(defaultExpandedIds)
  const currentExpanded = new Set(expandedIds ?? internalExpanded)

  const toggleExpanded = (id: string): void => {
    const next = new Set(currentExpanded)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    const values = Array.from(next)
    if (expandedIds === undefined) setInternalExpanded(values)
    onExpandedChange?.(values)
  }

  return (
    <ul role="tree" aria-label={label} className={cx(styles.tree, className)}>
      {items.map((item) => (
        <TreeBranch
          key={item.id}
          item={item}
          level={0}
          expanded={currentExpanded}
          selectedId={selectedId}
          toggleExpanded={toggleExpanded}
          onSelect={onSelect}
          onToggleVisibility={onToggleVisibility}
          onToggleLock={onToggleLock}
        />
      ))}
    </ul>
  )
}
