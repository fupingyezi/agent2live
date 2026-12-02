import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { Check, Minus } from 'lucide-react'
import { cx } from '../../../internal/polymorphic'
import styles from './Checkbox.module.scss'

export interface CheckboxProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  checked: boolean
  indeterminate?: boolean
  onCheckedChange?(checked: boolean): void
  children?: React.ReactNode
}

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
  { checked, indeterminate = false, onCheckedChange, className, disabled, children, ...rest },
  forwardedRef
) {
  const localRef = useRef<HTMLInputElement>(null)
  useImperativeHandle(forwardedRef, () => localRef.current as HTMLInputElement)

  useEffect(() => {
    if (localRef.current) localRef.current.indeterminate = indeterminate
  }, [indeterminate])

  return (
    <label className={cx(styles.row, className)} data-state={disabled ? 'disabled' : 'default'}>
      <input
        {...rest}
        ref={localRef}
        type="checkbox"
        className={styles.input}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
      />
      <span className={styles.box} data-state={indeterminate ? 'mixed' : checked ? 'checked' : 'unchecked'}>
        {indeterminate ? <Minus size={12} /> : checked ? <Check size={12} /> : null}
      </span>
      {children ? <span className={styles.label}>{children}</span> : null}
    </label>
  )
})
