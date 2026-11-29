import React from 'react'
import styles from './RigExperienceBar.module.scss'

export interface RigExperienceBarProps {
  id: 'idle' | 'blink' | 'mouth' | 'expression' | 'nod' | 'wave'
  label: string
  active: boolean
  supported: boolean
  onSelect(id: RigExperienceBarProps['id']): void
}

/** 方向键在同组体验项之间移动焦点，跳过当前模型不支持的行。 */
function focusSibling(current: HTMLButtonElement, direction: 1 | -1): void {
  const group = current.parentElement
  if (group === null) return
  const items = Array.from(
    group.querySelectorAll<HTMLButtonElement>('[data-experience-item="true"]:not(:disabled)')
  )
  const index = items.indexOf(current)
  if (index === -1 || items.length === 0) return
  items[(index + direction + items.length) % items.length]?.focus()
}

/**
 * 单个体验能力是一枚可选中按钮；缺失能力仍占位展示，但禁用且不参与键盘选择。
 */
export const RigExperienceBar: React.FC<RigExperienceBarProps> = ({
  id,
  label,
  active,
  supported,
  onSelect
}) => {
  return (
    <button
      type="button"
      className={styles.item}
      data-experience-item="true"
      data-capability={id}
      data-supported={supported ? 'true' : 'false'}
      aria-label={label}
      aria-pressed={active}
      disabled={!supported}
      onClick={() => onSelect(id)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight') {
          event.preventDefault()
          focusSibling(event.currentTarget, 1)
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault()
          focusSibling(event.currentTarget, -1)
        }
      }}
    >
      <span className={styles.label}>{label}</span>
      {!supported ? (
        <span className={styles.unavailable} aria-hidden="true">
          不可用
        </span>
      ) : null}
    </button>
  )
}
