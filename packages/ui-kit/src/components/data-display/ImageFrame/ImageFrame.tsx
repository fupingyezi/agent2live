import React, { useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './ImageFrame.module.scss'

export interface ImageFrameProps extends React.HTMLAttributes<HTMLDivElement> {
  selected?: boolean
  ratio?: '16:9' | '1:1' | '3:4'
  children: React.ReactNode
}

export const ImageFrame: React.FC<ImageFrameProps> = ({
  selected = false,
  ratio,
  className,
  children,
  onError,
  ...rest
}) => {
  const [error, setError] = useState(false)
  return (
    <div
      className={cx(styles.imageFrame, ratio && styles[`ratio${ratio.replace(':', 'x')}`], className)}
      data-state={error ? 'error' : selected ? 'selected' : 'default'}
      data-ratio={ratio}
      {...rest}
      onError={(event) => {
        onError?.(event)
        setError(true)
      }}
    >
      {children}
    </div>
  )
}
