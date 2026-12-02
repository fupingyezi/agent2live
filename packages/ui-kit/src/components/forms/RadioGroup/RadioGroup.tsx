import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './RadioGroup.module.scss'

export interface RadioGroupOption {
  value: string
  label: React.ReactNode
  disabled?: boolean
}

export interface RadioGroupProps {
  ariaLabel: string
  options: RadioGroupOption[]
  value: string | null
  onValueChange(value: string): void
  className?: string
}

export const RadioGroup: React.FC<RadioGroupProps> = ({
  ariaLabel,
  options,
  value,
  onValueChange,
  className
}) => (
  <div className={cx(styles.group, className)} role="radiogroup" aria-label={ariaLabel}>
    {options.map((option, index) => (
      <label key={option.value} className={styles.row} data-state={option.disabled ? 'disabled' : 'default'}>
        <input
          type="radio"
          className={styles.input}
          name={ariaLabel}
          value={option.value}
          checked={option.value === value}
          disabled={option.disabled}
          onChange={() => onValueChange(option.value)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
            event.preventDefault()
            const delta = event.key === 'ArrowRight' ? 1 : -1
            let nextIndex = index
            for (let count = 0; count < options.length; count += 1) {
              nextIndex = (nextIndex + delta + options.length) % options.length
              if (!options[nextIndex]?.disabled) break
            }
            const next = options[nextIndex]
            if (next) {
              onValueChange(next.value)
              const input = event.currentTarget
                .closest('[role="radiogroup"]')
                ?.querySelector<HTMLInputElement>(`input[value="${next.value}"]`)
              input?.focus()
            }
          }}
        />
        <span className={styles.radio} aria-hidden="true" />
        <span>{option.label}</span>
      </label>
    ))}
  </div>
)
