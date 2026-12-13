import React from 'react'
import { cx, renderAsChild } from '../../../internal/polymorphic'
import styles from './Card.module.scss'

export interface CardProps extends Omit<React.HTMLAttributes<HTMLElement>, 'title'> {
  title?: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  selected?: boolean
  clickable?: boolean
  asChild?: boolean
  bodyClassName?: string
  children?: React.ReactNode
}

export const Card: React.FC<CardProps> = ({
  title,
  description,
  actions,
  selected = false,
  clickable = false,
  asChild = false,
  className,
  bodyClassName,
  children,
  onClick,
  onKeyDown,
  ...rest
}) => {
  const classes = cx(styles.card, clickable && styles.clickable, className)
  const interactive = clickable || onClick !== undefined
  const dataState = selected ? 'selected' : 'default'

  if (asChild) {
    return renderAsChild(children, classes, { 'data-state': dataState, ...rest })
  }

  return (
    <section
      className={classes}
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive && typeof title === 'string' ? title : undefined}
      data-state={dataState}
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
      {title || actions ? (
        <header className={styles.header}>
          <div>
            {title ? <h2 className={styles.title}>{title}</h2> : null}
            {description ? <p className={styles.description}>{description}</p> : null}
          </div>
          {actions ? (
            <div
              className={styles.actions}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {actions}
            </div>
          ) : null}
        </header>
      ) : null}
      {children ? <div className={cx(styles.body, bodyClassName)}>{children}</div> : null}
    </section>
  )
}
