import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './ButtonGroup.module.scss'
import { Surface } from '../../foundation/Surface'

export type ButtonGroupMode = 'text' | 'icon' | 'short'

export interface ButtonGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  label: string
  mode?: ButtonGroupMode
  children: React.ReactNode
}

export const ButtonGroup: React.FC<ButtonGroupProps> = ({
  label,
  mode = 'text',
  className,
  children,
  ...rest
}) => (
  <Surface asChild tone="white">
    <div
      className={cx(styles.group, styles[mode], className)}
      role="group"
      aria-label={label}
      data-mode={mode}
      {...rest}
    >
      {children}
    </div>
  </Surface>
)
