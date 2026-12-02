import React, { useRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Resizable.module.scss'

export interface ResizableProps extends React.HTMLAttributes<HTMLDivElement> {
  defaultSize?: number
  min?: number
  max?: number
  step?: number
  onResizeEnd?(size: number): void
  children: React.ReactNode
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export const Resizable: React.FC<ResizableProps> = ({
  defaultSize = 300,
  min = 240,
  max = 480,
  step = 10,
  onResizeEnd,
  className,
  children,
  ...rest
}) => {
  const [size, setSize] = useState(clamp(defaultSize, min, max))
  const sizeRef = useRef(size)
  const dragStartRef = useRef<{ x: number; size: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  const updateSize = (next: number): void => {
    const clamped = clamp(next, min, max)
    sizeRef.current = clamped
    setSize(clamped)
  }

  return (
    <div
      className={cx(styles.resizable, className)}
      data-size={size}
      data-state={dragging ? 'resizing' : 'default'}
      style={{ gridTemplateColumns: `${String(size)}px 5px minmax(0, 1fr)` }}
      {...rest}
    >
      <div className={styles.panel}>{children}</div>
      <div
        className={styles.handle}
        role="separator"
        aria-label="调整分栏宽度"
        aria-orientation="vertical"
        aria-valuenow={size}
        aria-valuemin={min}
        aria-valuemax={max}
        tabIndex={0}
        onPointerDown={(event) => {
          dragStartRef.current = { x: event.clientX, size }
          setDragging(true)
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }}
        onPointerMove={(event) => {
          const start = dragStartRef.current
          if (start === null) return
          updateSize(start.size + event.clientX - start.x)
        }}
        onPointerUp={(event) => {
          if (dragStartRef.current === null) return
          dragStartRef.current = null
          setDragging(false)
          event.currentTarget.releasePointerCapture?.(event.pointerId)
          onResizeEnd?.(sizeRef.current)
        }}
        onPointerCancel={() => {
          dragStartRef.current = null
          setDragging(false)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const next = clamp(
            sizeRef.current + (event.key === 'ArrowRight' ? step : -step),
            min,
            max
          )
          updateSize(next)
          onResizeEnd?.(next)
        }}
      />
      <div className={styles.content} />
    </div>
  )
}
