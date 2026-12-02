import React, { forwardRef } from 'react'
import { cx, renderAsChild } from '../../../internal/polymorphic'
import styles from './Button.module.scss'

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger' | 'ghost'

export type ButtonSize = 'sm' | 'md' | 'icon'

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  /** 旧页面迁移期间保留；所有值都映射到设计稿的 32px 高度。 */
  size?: ButtonSize
  asChild?: boolean
  leadingIcon?: React.ReactNode
  iconOnly?: boolean
  busy?: boolean
  busyLabel?: React.ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'primary',
    asChild = false,
    leadingIcon,
    iconOnly = false,
    busy = false,
    busyLabel = '处理中…',
    className,
    children,
    disabled,
    type = 'button',
    'aria-busy': ariaBusy,
    ...rest
  },
  ref
) {
  const resolvedVariant = variant === 'ghost' ? 'quiet' : variant
  const classes = cx(styles.button, styles[resolvedVariant], iconOnly && styles.iconOnly, className)
  const disabledState = busy || disabled

  if (asChild) {
    return renderAsChild(children, classes, {
      ...rest,
      'aria-busy': busy ? 'true' : ariaBusy,
      'data-state': busy ? 'busy' : 'idle',
      'data-variant': resolvedVariant
    })
  }

  return (
    <button
      ref={ref}
      type={type}
      className={classes}
      disabled={disabledState}
      aria-busy={busy ? 'true' : ariaBusy}
      data-busy={busy ? 'true' : undefined}
      data-icon-only={iconOnly ? 'true' : undefined}
      data-variant={resolvedVariant}
      {...rest}
      data-state={busy ? 'busy' : disabled ? 'disabled' : 'idle'}
    >
      {leadingIcon || (iconOnly && children) ? (
        <span className={styles.buttonIcon} aria-hidden="true">
          {leadingIcon ?? children}
        </span>
      ) : null}
      {!iconOnly ? <span className={styles.buttonLabel}>{busy ? busyLabel : children}</span> : null}
    </button>
  )
})
