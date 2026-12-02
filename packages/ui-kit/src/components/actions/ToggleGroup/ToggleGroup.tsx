import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './ToggleGroup.module.scss'
import { Toggle } from '../Toggle'

export interface ToggleGroupOption {
  id: string
  label: React.ReactNode
  icon?: React.ReactNode
  disabled?: boolean
}

export interface ToggleGroupProps {
  ariaLabel: string
  options: ToggleGroupOption[]
  value: string | null
  onValueChange(value: string): void
  iconOnly?: boolean
  className?: string
}

export const ToggleGroup: React.FC<ToggleGroupProps> = ({
  ariaLabel,
  options,
  value,
  onValueChange,
  iconOnly = false,
  className
}) => (
  <div className={cx(styles.group, className)} role="group" aria-label={ariaLabel}>
    {options.map((option) => (
      <Toggle
        key={option.id}
        pressed={option.id === value}
        iconOnly={iconOnly}
        disabled={option.disabled}
        onPressedChange={() => onValueChange(option.id)}
      >
        {option.icon ?? option.label}
      </Toggle>
    ))}
  </div>
)
