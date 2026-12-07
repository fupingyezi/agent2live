import React, { forwardRef } from 'react'
import { cx, renderAsChild } from '../../../internal/polymorphic'
import styles from './Button.module.scss'

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger' | 'ghost'

export type ButtonSize = 'sm' | 'md' | 'icon'

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  /** 常规操作使用 32px；行内对话操作使用 26px。 */
  size?: ButtonSize
  block?: boolean
  asChild?: boolean
  leadingIcon?: React.ReactNode
  busy?: boolean
  busyLabel?: React.ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'primary',
    asChild = false,
    leadingIcon,
    busy = false,
    busyLabel = '处理中…',
    size = 'md',
    block = false,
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
  const iconOnly = size === 'icon'
  const iconContent = leadingIcon ?? children
  const classes = cx(
    styles.button,
    styles[resolvedVariant],
    size === 'sm' && styles.small,
    iconOnly && styles.iconOnly,
    block && styles.block,
    className
  )
  const disabledState = busy || disabled

  if (asChild) {
    return renderAsChild(children, classes, {
      ...rest,
      'aria-busy': busy ? 'true' : ariaBusy,
      'data-state': busy ? 'busy' : 'idle',
      'data-variant': resolvedVariant,
      'data-block': block ? 'true' : undefined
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
      data-variant={resolvedVariant}
      data-size={size}
      {...rest}
      data-state={busy ? 'busy' : disabled ? 'disabled' : 'idle'}
      data-block={block ? 'true' : undefined}
    >
      {iconOnly ? (
        iconContent === undefined || iconContent === null ? null : (
          <span className={styles.buttonIcon} aria-hidden="true">
            {iconContent}
          </span>
        )
      ) : (
        <>
          {leadingIcon ? (
            <span className={styles.buttonIcon} aria-hidden="true">
              {leadingIcon}
            </span>
          ) : null}
          <span className={styles.buttonLabel}>{busy ? busyLabel : children}</span>
        </>
      )}
    </button>
  )
})
