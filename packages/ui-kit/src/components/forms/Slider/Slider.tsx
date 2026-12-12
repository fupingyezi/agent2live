import React, { forwardRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Slider.module.scss'

export interface SliderProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'defaultValue' | 'onChange'> {
  value?: number
  defaultValue?: number
  min?: number
  max?: number
  step?: number
  showValue?: boolean
  onValueChange?(value: number): void
  onValueCommit?(value: number): void
}

export const Slider = forwardRef<HTMLInputElement, SliderProps>(function Slider(
  {
    value,
    defaultValue = 0,
    min = 0,
    max = 100,
    step = 1,
    showValue = true,
    onValueChange,
    onValueCommit,
    className,
    ...rest
  },
  ref
) {
  const [innerValue, setInnerValue] = useState(defaultValue)
  const currentValue = value ?? innerValue

  const update = (next: number): void => {
    if (value === undefined) setInnerValue(next)
    onValueChange?.(next)
  }

  return (
    <div className={cx(styles.slider, className)}>
      <input
        {...rest}
        ref={ref}
        type="range"
        min={min}
        max={max}
        step={step}
        value={currentValue}
        className={styles.input}
        onChange={(event) => update(Number(event.target.value))}
        onPointerUp={() => onValueCommit?.(currentValue)}
        onKeyUp={() => onValueCommit?.(currentValue)}
        onBlur={() => onValueCommit?.(currentValue)}
      />
      {showValue ? <span className={styles.value}>{currentValue.toFixed(2)}</span> : null}
    </div>
  )
})
