import React, { forwardRef, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import styles from './NumberInput.module.scss'
import { Input } from '../Input'

export interface NumberInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'onChange' | 'type'> {
  value?: number | null
  defaultValue?: number | null
  min?: number
  max?: number
  step?: number
  unit?: string
  appearance?: 'default' | 'borderless'
  onValueChange?(value: number | null): void
}

function clamp(value: number, min: number | undefined, max: number | undefined): number {
  return Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min ?? Number.NEGATIVE_INFINITY, value))
}

export const NumberInput = forwardRef<HTMLInputElement, NumberInputProps>(function NumberInput(
  { value, defaultValue, min, max, step = 1, unit, appearance = 'default', onValueChange, disabled, ...rest },
  ref
) {
  const [innerValue, setInnerValue] = useState<number | null>(defaultValue ?? null)
  const currentValue = value === undefined ? innerValue : value
  const [text, setText] = useState(currentValue === null ? '' : String(currentValue))

  const commit = (next: number | null): void => {
    const normalized = next === null ? null : clamp(next, min, max)
    if (value === undefined) setInnerValue(normalized)
    setText(normalized === null ? '' : String(normalized))
    onValueChange?.(normalized)
  }

  const stepBy = (delta: number): void => {
    commit((currentValue ?? min ?? 0) + delta * step)
  }

  return (
    <div className={styles.numberInput}>
      <Input
        {...rest}
        ref={ref}
        inputMode="decimal"
        value={text}
        disabled={disabled}
        appearance={appearance}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          const parsed = Number(text)
          commit(text.trim() === '' || Number.isNaN(parsed) ? null : parsed)
        }}
        suffix={
          appearance === 'borderless' ? undefined : (
            <>
              {unit ? <span className={styles.unit}>{unit}</span> : null}
              <span className={styles.steps}>
                <button
                  type="button"
                  aria-label="增加数值"
                  disabled={disabled}
                  onClick={() => stepBy(1)}
                  className={styles.step}
                >
                  <ChevronUp size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="减少数值"
                  disabled={disabled}
                  onClick={() => stepBy(-1)}
                  className={styles.step}
                >
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </span>
            </>
          )
        }
      />
    </div>
  )
})
