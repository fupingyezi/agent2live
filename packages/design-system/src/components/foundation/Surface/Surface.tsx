import React from 'react'
import { cx, renderAsChild } from '../../../internal/polymorphic'
import styles from './Surface.module.scss'

export type SurfaceTone = 'page' | 'white' | 'muted' | 'work-area' | 'floating'

export interface SurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: SurfaceTone
  asChild?: boolean
  children?: React.ReactNode
}

export const Surface: React.FC<SurfaceProps> = ({
  tone = 'white',
  asChild = false,
  className,
  children,
  ...rest
}) => {
  const classes = cx(styles.surface, className)
  if (asChild) return renderAsChild(children, classes, { ...rest, 'data-surface': tone })
  return (
    <div className={classes} data-surface={tone} {...rest}>
      {children}
    </div>
  )
}
