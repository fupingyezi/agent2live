import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Icon.module.scss'

export type IconSize = 8 | 12 | 14 | 15 | 16 | 18 | 22 | 26

export type IconTone = 'current' | 'secondary' | 'accent' | 'warning' | 'danger'

export interface IconProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  children: React.ReactNode
  size?: IconSize
  glyphSize?: IconSize
  strokeWidth?: number
  tone?: IconTone
  label?: string
  className?: string
  interactive?: boolean
  pressed?: boolean
}

export const Icon: React.FC<IconProps> = ({
  children,
  size = 16,
  glyphSize,
  strokeWidth,
  tone = 'current',
  label,
  className,
  interactive = false,
  pressed,
  type = 'button',
  disabled,
  'aria-label': ariaLabel,
  'aria-pressed': ariaPressed,
  ...rest
}) => {
  const resolvedGlyphSize = glyphSize ?? size
  const style = {
    '--a2l-icon-size': `${String(size)}px`,
    '--a2l-icon-glyph-size': `${String(resolvedGlyphSize)}px`,
    ...(strokeWidth === undefined ? {} : { '--a2l-icon-stroke-width': String(strokeWidth) })
  } as React.CSSProperties
  if (interactive) {
    return (
      <button
        {...rest}
        type={type}
        disabled={disabled}
        className={cx(styles.icon, styles.interactive, className)}
        style={style}
        data-size={size}
        data-glyph-size={resolvedGlyphSize}
        data-tone={tone}
        aria-label={label ?? ariaLabel}
        aria-pressed={pressed === undefined ? ariaPressed : pressed}
      >
        {children}
      </button>
    )
  }

  return (
    <span
      {...rest}
      className={cx(styles.icon, className)}
      style={style}
      data-size={size}
      data-glyph-size={resolvedGlyphSize}
      data-tone={tone}
      role={label ? 'img' : undefined}
      aria-label={label ?? ariaLabel}
      aria-hidden={label ? undefined : 'true'}
    >
      {children}
    </span>
  )
}
