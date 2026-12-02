import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Toggle.module.scss'
import { Button, type ButtonProps } from '../Button'

export interface ToggleProps extends Omit<ButtonProps, 'variant' | 'busy'> {
  pressed: boolean
  onPressedChange?(pressed: boolean): void
  iconOnly?: boolean
}

export const Toggle: React.FC<ToggleProps> = ({
  pressed,
  onPressedChange,
  iconOnly = false,
  className,
  children,
  onClick,
  ...rest
}) => (
  <Button
    {...rest}
    variant="quiet"
    iconOnly={iconOnly}
    className={cx(styles.toggle, className)}
    aria-pressed={pressed}
    data-pressed={pressed ? 'true' : 'false'}
    onClick={(event) => {
      onClick?.(event)
      onPressedChange?.(!pressed)
    }}
  >
    {children}
  </Button>
)
