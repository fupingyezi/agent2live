import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './ListItem.module.scss'

export interface ListItemProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title: React.ReactNode
  description?: React.ReactNode
  leading?: React.ReactNode
  trailing?: React.ReactNode
  selected?: boolean
  onClick?: React.MouseEventHandler<HTMLDivElement>
}

export const ListItem: React.FC<ListItemProps> = ({
  title,
  description,
  leading,
  trailing,
  selected = false,
  className,
  onClick,
  onKeyDown,
  ...rest
}) => {
  const interactive = onClick !== undefined
  return (
    <div
      className={cx(styles.row, className)}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-current={selected ? 'true' : undefined}
      data-state={selected ? 'selected' : 'default'}
      data-height={description ? '56' : '44'}
      {...rest}
      onClick={onClick}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        if (event.defaultPrevented) return
        if (interactive && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          event.currentTarget.click()
        }
      }}
    >
      {leading ? <span className={styles.leading}>{leading}</span> : null}
      <span className={styles.copy}>
        <span className={styles.title}>{title}</span>
        {description ? <span className={styles.description}>{description}</span> : null}
      </span>
      {trailing ? (
        <span
          className={styles.trailing}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {trailing}
        </span>
      ) : null}
    </div>
  )
}
