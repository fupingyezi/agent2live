import React from 'react'
import { Check, ChevronRight, CircleStop, LoaderCircle, TriangleAlert } from 'lucide-react'
import { Icon } from '../../foundation/Icon'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatRunHeader.module.scss'

export interface ChatRunHeaderProps {
  label: string
  elapsed: string
  status?: 'running' | 'completed' | 'error' | 'stopped'
  expanded?: boolean
  onToggle?(): void
  className?: string
}

/** 运行步骤的标题行，提供当前动作、耗时和折叠入口。 */
export const ChatRunHeader: React.FC<ChatRunHeaderProps> = ({
  label,
  elapsed,
  status = 'running',
  expanded = true,
  onToggle,
  className
}) => (
  <div className={cx(styles.header, className)} data-chat-run-header data-status={status}>
    <span className={styles.statusIcon} aria-hidden="true">
      {status === 'running' ? (
        <LoaderCircle size={14} />
      ) : status === 'completed' ? (
        <Check size={14} />
      ) : status === 'error' ? (
        <TriangleAlert size={14} />
      ) : status === 'stopped' ? (
        <span className={styles.stopDot} />
      ) : (
        <CircleStop size={14} />
      )}
    </span>
    <span className={styles.label}>{label}</span>
    <span className={styles.elapsed}>{elapsed}</span>
    {onToggle === undefined ? (
      <ChevronRight
        className={styles.chevron}
        size={14}
        aria-hidden="true"
        data-run-chevron={expanded ? 'expanded' : 'collapsed'}
      />
    ) : (
      <Icon
        interactive
        label={expanded ? '收起运行详情' : '展开运行详情'}
        size={14}
        glyphSize={14}
        onClick={onToggle}
      >
        <ChevronRight
          className={cx(styles.chevron, expanded && styles.expanded)}
          data-run-chevron={expanded ? 'expanded' : 'collapsed'}
        />
      </Icon>
    )}
  </div>
)
