import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Stack.module.scss'

export interface StackProps extends React.HTMLAttributes<HTMLDivElement> {
  direction?: 'row' | 'column'
  gap?: number
  align?: React.CSSProperties['alignItems']
  justify?: React.CSSProperties['justifyContent']
  children: React.ReactNode
}

export const Stack: React.FC<StackProps> = ({
  direction = 'column',
  gap = 2,
  align,
  justify,
  className,
  children,
  style,
  ...rest
}) => (
  <div
    className={cx(styles.stack, className)}
    data-direction={direction}
    data-gap={gap}
    style={
      {
        '--stack-gap': `${String(gap * 4)}px`,
        alignItems: align,
        justifyContent: justify,
        ...style
      } as React.CSSProperties
    }
    {...rest}
  >
    {children}
  </div>
)
