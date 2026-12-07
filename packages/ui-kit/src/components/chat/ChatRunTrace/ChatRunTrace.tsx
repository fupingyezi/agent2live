import React from 'react'
import { Check, ChevronRight, LoaderCircle, TriangleAlert } from 'lucide-react'
import { ChatRunHeader } from '../ChatRunHeader'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatRunTrace.module.scss'

export type ChatRunTraceStatus = 'running' | 'completed' | 'error' | 'stopped'

export interface ChatRunTraceStep {
  id: string
  label: string
  /** 折叠态第二行：目标或结果摘要，密度低时不传。 */
  detail?: string
  elapsed?: string
  status: ChatRunTraceStatus
  /** 展开体；与 children 同时存在时只渲染 children。 */
  content?: string
  /** 子行；存在时该行成为可折叠的过程组。 */
  children?: readonly ChatRunTraceStep[]
  /** 过程组初始展开；受控于密度档，用户仍可手动折叠。 */
  defaultOpen?: boolean
}

export interface ChatRunTraceProps {
  label: string
  elapsed?: string
  status?: ChatRunTraceStatus
  /** 展开后显示的步骤；过程组可以再嵌套一层。 */
  steps?: readonly ChatRunTraceStep[]
  moreLabel?: string
  /** 右下角的补充入口，例如「后台运行」。 */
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

interface StepRowProps {
  step: ChatRunTraceStep
  level: number
}

interface StepListProps {
  steps: readonly ChatRunTraceStep[]
  level: number
}

const StepIcon: React.FC<StepIconProps> = ({ status }) => {
  if (status === 'completed') return <Check size={14} />
  if (status === 'error') return <TriangleAlert size={14} />
  if (status === 'stopped') return <span className={styles.stopDot} />
  return <LoaderCircle className={styles.spin} size={14} />
}

const StepList: React.FC<StepListProps> = ({ steps, level }) => (
  <ol className={cx(styles.steps, level > 0 && styles.nested)}>
    {steps.map((step) => (
      <StepRow key={step.id} step={step} level={level} />
    ))}
  </ol>
)

/** 一行步骤；有子行时整行是过程组头，展开后渲染子步骤。 */
const StepRow: React.FC<StepRowProps> = ({ step, level }) => {
  const children = step.children ?? []
  const grouped = children.length > 0
  const head = (
    <>
      <span className={styles.stepRow}>
        <span className={styles.stepIcon} aria-hidden="true">
          <StepIcon status={step.status} />
        </span>
        <span className={styles.stepLabel}>{step.label}</span>
        {step.elapsed === undefined ? null : <span className={styles.stepElapsed}>{step.elapsed}</span>}
        {grouped ? <ChevronRight className={styles.stepChevron} size={12} aria-hidden="true" /> : null}
      </span>
      {step.detail === undefined || step.detail.length === 0 ? null : (
        <span className={styles.stepDetail}>{step.detail}</span>
      )}
    </>
  )

  if (grouped) {
    return (
      <li className={styles.step} data-status={step.status}>
        <details className={styles.group} open={step.defaultOpen === true}>
          <summary className={styles.groupSummary}>{head}</summary>
          <StepList steps={children} level={level + 1} />
        </details>
      </li>
    )
  }

  return (
    <li className={styles.step} data-status={step.status}>
      {head}
      {step.content === undefined || step.content.length === 0 ? null : (
        <details className={styles.stepDetails}>
          <summary className={styles.stepToggle}>查看内容</summary>
          <pre className={styles.stepContent}>{step.content}</pre>
        </details>
      )}
    </li>
  )
}

/** 对话里的一次运行：默认只占一行，展开后显示步骤与过程组，结束后收回一行。 */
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
          {steps.length > 0 ? <StepList steps={steps} level={0} /> : null}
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
