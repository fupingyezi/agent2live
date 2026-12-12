import React, { forwardRef } from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Radio.module.scss'

export interface RadioProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  checked: boolean
  onCheckedChange?(checked: boolean): void
}

/** 基础单选输入：只提供隐藏的原生 radio 与状态语义，视觉由调用方定制。 */
export const Radio = forwardRef<HTMLInputElement, RadioProps>(function Radio(
  { checked, onCheckedChange, className, ...rest },
  forwardedRef
) {
  return (
    <input
      {...rest}
      ref={forwardedRef}
      type="radio"
      checked={checked}
      className={cx(styles.input, className)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  )
})
