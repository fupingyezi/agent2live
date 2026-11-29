import React from 'react'
import { cx } from '../../internal/polymorphic'
import styles from './StageRail.module.scss'

export type StageStatus = 'complete' | 'current' | 'blocked' | 'upcoming'

export interface StageStep {
  id: string
  label: string
  status: StageStatus
}

export interface StageRailProps {
  steps: StageStep[]
  label?: string
  className?: string
  onSelectStep?: (id: string) => void
  stepTestIdPrefix?: string
}

const MARKERS: Record<StageStatus, string> = {
  complete: '✓',
  current: '●',
  blocked: '!',
  upcoming: '○'
}

export const StageRail: React.FC<StageRailProps> = ({
  steps,
  label = '阶段进度',
  className,
  onSelectStep,
  stepTestIdPrefix
}) => {
  return (
    <nav className={cx(styles.stageRail, className)} aria-label={label}>
      <ol>
        {steps.map((step) => {
          const current = step.status === 'current'
          const content = (
            <>
              <span className={styles.stageMarker} aria-hidden="true">
                {MARKERS[step.status]}
              </span>
              <span className={styles.stageLabel}>{step.label}</span>
            </>
          )
          return (
            <li
              key={step.id}
              className={styles.stageStep}
              data-state={step.status}
              aria-current={!onSelectStep && current ? 'step' : undefined}
            >
              {onSelectStep ? (
                <button
                  type="button"
                  className={styles.stageButton}
                  data-testid={stepTestIdPrefix ? `${stepTestIdPrefix}${step.id}` : undefined}
                  aria-current={current ? 'page' : undefined}
                  onClick={() => onSelectStep(step.id)}
                >
                  {content}
                </button>
              ) : (
                content
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
