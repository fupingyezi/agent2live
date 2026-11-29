import React from 'react'
import { StatusPill } from '@agent2live/design-system'
import { stageGatePresentation, type StageGateItem, type StageGateStatus } from '../stage-gates'
import shared from '../live2d-layout.module.scss'
import styles from './StageGateStrip.module.scss'

export interface StageGateStripProps {
  items: readonly StageGateItem[]
  summary: string
  /** 紧凑行只保留状态符号与验收项名称，详情留在各自的诊断面板里。 */
  compact?: boolean
}

const COMPACT_SYMBOLS: Record<StageGateStatus, string> = {
  pass: '✓',
  warning: '!',
  blocked: '×',
  pending: '·'
}

/** 验收项并排成一行紧凑文本；符号和文字同时表达状态，长说明在自己的元素内换行。 */
export const StageGateStrip: React.FC<StageGateStripProps> = ({ items, summary, compact = false }) => {
  if (compact) {
    return (
      <section
        className={`${styles.strip} ${styles.compactStrip}`}
        aria-label={summary}
        data-testid="live2d-stage-gate-strip"
      >
        <p className={styles.summary}>{summary}</p>
        <ul className={`${styles.gates} ${styles.compactGates}`}>
          {items.map((item) => {
            const presentation = stageGatePresentation(item.status)
            return (
              <li
                key={item.id}
                className={`${styles.gate} ${styles.compactGate}`}
                data-status={item.status}
                data-testid={`live2d-stage-gate-${item.id}`}
              >
                <span className={styles.compactMarker} aria-hidden="true">
                  {COMPACT_SYMBOLS[item.status]}
                </span>
                <span className={styles.label} data-testid={`live2d-stage-gate-${item.id}-label`}>
                  {item.label}
                </span>
                <span className={styles.visuallyHidden}>{presentation.accessibleLabel}</span>
              </li>
            )
          })}
        </ul>
      </section>
    )
  }

  return (
    <section className={styles.strip} aria-label={summary} data-testid="live2d-stage-gate-strip">
      <p className={styles.summary}>{summary}</p>
      <ul className={styles.gates}>
        {items.map((item) => {
          const presentation = stageGatePresentation(item.status)
          return (
            <li
              key={item.id}
              className={styles.gate}
              data-status={item.status}
              data-testid={`live2d-stage-gate-${item.id}`}
            >
              <span className={styles.marker} role="img" aria-label={presentation.accessibleLabel}>
                <StatusPill label={presentation.label} tone={presentation.tone} />
              </span>
              <span className={styles.label} data-testid={`live2d-stage-gate-${item.id}-label`}>
                {item.label}
              </span>
              {item.detail ? (
                <span
                  className={`${styles.detail} ${shared.wrappingText}`}
                  data-testid={`live2d-stage-gate-${item.id}-detail`}
                >
                  {item.detail}
                </span>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
