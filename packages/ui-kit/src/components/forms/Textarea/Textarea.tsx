import React, { forwardRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Textarea.module.scss'

export type TextareaResize = 'none' | 'vertical' | 'horizontal' | 'both'

const RESIZE_CLASS: Record<TextareaResize, string | undefined> = {
  none: styles.resizeNone,
  vertical: styles.resizeVertical,
  horizontal: styles.resizeHorizontal,
  both: styles.resizeBoth
}

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  appearance?: 'default' | 'borderless'
  invalid?: boolean
  resize?: TextareaResize
  size?: 'default' | 'large'
  showCount?: boolean
  onValueChange?: (value: string) => void
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  {
    appearance = 'default',
    invalid = false,
    resize = 'none',
    size = 'default',
    showCount = false,
    className,
    value,
    defaultValue,
    maxLength,
    onValueChange,
    onChange,
    rows,
    ...rest
  },
  ref
) {
  const [innerValue, setInnerValue] = useState(String(defaultValue ?? ''))
  const currentValue = value === undefined ? innerValue : String(value)

  return (
    <div
      className={cx(
        styles.shell,
        styles[size],
        styles[appearance],
        invalid && styles.invalid,
        className
      )}
      data-control-shell
      data-appearance={appearance}
      data-state={invalid ? 'invalid' : 'default'}
    >
      <textarea
        ref={ref}
        rows={rows ?? (size === 'large' ? 6 : 4)}
        value={value}
        defaultValue={defaultValue}
        maxLength={maxLength}
        className={cx(styles.textarea, RESIZE_CLASS[resize])}
        aria-invalid={invalid || undefined}
        onChange={(event) => {
          if (value === undefined) setInnerValue(event.target.value)
          onChange?.(event)
          onValueChange?.(event.target.value)
        }}
        {...rest}
      />
      {showCount ? (
        <span className={styles.counter} data-testid="textarea-counter">
          {currentValue.length}
          {maxLength === undefined ? null : ` / ${String(maxLength)}`}
        </span>
      ) : null}
    </div>
  )
})
