import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Grid.module.scss'

export interface GridProps extends React.HTMLAttributes<HTMLDivElement> {
  columns?: number
  gap?: number
  children?: React.ReactNode
}

export const Grid: React.FC<GridProps> = ({
  columns = 12,
  gap = 8,
  className,
  style,
  ...rest
}) => (
  <div
    className={cx(styles.grid, className)}
    data-columns={columns}
    style={
      {
        '--grid-columns': columns,
        '--grid-gap': `${String(gap)}px`,
        ...style
      } as React.CSSProperties
    }
    {...rest}
  />
)
