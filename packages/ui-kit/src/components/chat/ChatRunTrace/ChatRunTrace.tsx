import React from 'react'
import { Check, LoaderCircle, TriangleAlert } from 'lucide-react'
import { ChatRunHeader } from '../ChatRunHeader'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatRunTrace.module.scss'

export type ChatRunTraceStatus = 'running' | 'completed' | 'error' | 'stopped'

export interface ChatRunTraceStep {
  id: string
  label: string
  elapsed?: string
  status: ChatRunTraceStatus
  /** 任务期间产生的可读输出；存在时步骤行可展开查看。 */
  content?: string
}

export interface ChatRunTraceProps {
  label: string
  elapsed?: string
  status?: ChatRunTraceStatus
  /** 展开后显示的步骤，最多三步；多出来的用 moreLabel 折成一行。 */
  steps?: readonly ChatRunTraceStep[]
  moreLabel?: string
  /** 右下角的补充入口，例如「后台运行」或「运行记录」。 */
  action?: React.ReactNode
  expanded?: boolean
  defaultExpanded?: boolean
  onExpandedChange?(expanded: boolean): void
  children?: React.ReactNode
  className?: string
}

interface StepIconProps {
  status: ChatRunTraceStatus
}

const StepIcon: React.FC<StepIconProps> = ({ status }) => {
  if (status === 'completed') return <Check size={14} />
  if (status === 'error') return <TriangleAlert size={14} />
  if (status === 'stopped') return <span className={styles.stopDot} />
  return <LoaderCircle className={styles.spin} size={14} />
}

/** 对话里的一次运行：默认只占一行，展开后显示步骤，结束后收回一行。 */
export const ChatRunTrace: React.FC<ChatRunTraceProps> = ({
  label,
  elapsed = '',
  status = 'running',
  steps = [],
  moreLabel,
  action,
  expanded,
  defaultExpanded = false,
  onExpandedChange,
  children,
  className
}) => {
  const [innerExpanded, setInnerExpanded] = React.useState(defaultExpanded)
  const open = expanded ?? innerExpanded

  const toggle = (): void => {
    if (expanded === undefined) setInnerExpanded(!open)
    onExpandedChange?.(!open)
  }

  const showFooter = (moreLabel !== undefined && moreLabel.length > 0) || action !== undefined

  return (
    <div className={cx(styles.trace, className)} data-chat-run-trace data-status={status}>
      <ChatRunHeader label={label} elapsed={elapsed} status={status} expanded={open} onToggle={toggle} />
      {open ? (
        <div className={styles.body}>
          {steps.length > 0 ? (
            <ol className={styles.steps}>
              {steps.map((step) => (
                <li key={step.id} className={styles.step} data-status={step.status}>
                  <span className={styles.stepRow}>
                    <span className={styles.stepIcon} aria-hidden="true">
                      <StepIcon status={step.status} />
                    </span>
                    <span className={styles.stepLabel}>{step.label}</span>
                    {step.elapsed === undefined ? null : (
                      <span className={styles.stepElapsed}>{step.elapsed}</span>
                    )}
                  </span>
                  {step.content === undefined || step.content.length === 0 ? null : (
                    <details className={styles.stepDetails}>
                      <summary className={styles.stepToggle}>查看内容</summary>
                      <pre className={styles.stepContent}>{step.content}</pre>
                    </details>
                  )}
                </li>
              ))}
            </ol>
          ) : null}
          {showFooter ? (
            <div className={styles.footer}>
              {moreLabel === undefined ? null : <span className={styles.more}>{moreLabel}</span>}
              <span className={styles.spacer} />
              {action}
            </div>
          ) : null}
          {children}
        </div>
      ) : null}
    </div>
  )
}
