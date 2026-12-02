import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Tag.module.scss'

export type TagTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface TagProps extends React.HTMLAttributes<HTMLSpanElement> {
  children: React.ReactNode
  tone?: TagTone
}

export const Tag: React.FC<TagProps> = ({ tone = 'neutral', className, children, ...rest }) => {
  return (
    <span
      className={cx(styles.tag, className)}
      data-size="20"
      data-state={tone}
      {...rest}
    >
      {children}
    </span>
  )
}
