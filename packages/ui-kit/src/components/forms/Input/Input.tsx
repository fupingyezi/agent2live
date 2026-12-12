import React, { forwardRef, useState } from 'react'
import { X } from 'lucide-react'
import { cx } from '../../../internal/polymorphic'
import styles from './Input.module.scss'
import { Icon } from '../../foundation/Icon'

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'prefix'> {
  invalid?: boolean
  appearance?: 'default' | 'borderless'
  prefix?: React.ReactNode
  suffix?: React.ReactNode
  clearable?: boolean
  clearLabel?: string
  onValueChange?: (value: string) => void
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    invalid = false,
    appearance = 'default',
    prefix,
    suffix,
    clearable = false,
    clearLabel = '清除',
    className,
    value,
    defaultValue,
    onValueChange,
    onChange,
    disabled,
    'aria-invalid': ariaInvalid,
    ...rest
  },
  ref
) {
  const [innerValue, setInnerValue] = useState(String(defaultValue ?? ''))
  const currentValue = value === undefined ? innerValue : String(value)
  const hasClear = clearable && currentValue.length > 0 && !disabled

  return (
    <div
      className={cx(
        styles.shell,
        appearance === 'borderless' && styles.borderless,
        invalid && styles.invalid,
        disabled && styles.disabled,
        className
      )}
      data-control-shell
      data-appearance={appearance}
      data-state={invalid ? 'invalid' : disabled ? 'disabled' : 'default'}
    >
      {prefix ? <span className={styles.affix}>{prefix}</span> : null}
      <input
        {...rest}
        ref={ref}
        className={styles.input}
        value={value}
        defaultValue={defaultValue}
        disabled={disabled}
        aria-invalid={invalid || ariaInvalid === true || ariaInvalid === 'true' || undefined}
        onChange={(event) => {
          if (value === undefined) setInnerValue(event.target.value)
          onChange?.(event)
          onValueChange?.(event.target.value)
        }}
      />
      {suffix ? <span className={styles.affix}>{suffix}</span> : null}
      {hasClear ? (
        <Icon
          interactive
          label={clearLabel}
          className={styles.clear!}
          onClick={() => {
            if (value === undefined) setInnerValue('')
            onValueChange?.('')
          }}
        >
          <X size={14} aria-hidden="true" />
        </Icon>
      ) : null}
    </div>
  )
})
