import React from 'react'
import {
  Check,
  ChevronRight,
  Eye,
  FileCode2,
  Image as ImageIcon,
  Lightbulb,
  ListTree,
  LoaderCircle,
  MessageSquareText,
  Pencil,
  Search,
  Sparkles,
  SquareTerminal,
  TriangleAlert,
  Workflow,
  Wrench
} from 'lucide-react'
import { ChatRunHeader } from '../ChatRunHeader'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatRunTrace.module.scss'

export type ChatRunTraceStatus = 'running' | 'completed' | 'error' | 'stopped'

export type ChatRunTraceIcon =
  | 'lightbulb'
  | 'message'
  | 'wrench'
  | 'terminal'
  | 'file-code'
  | 'image'
  | 'eye'
  | 'sparkles'
  | 'workflow'
  | 'list-tree'
  | 'search'
  | 'pencil'

export type ChatRunTraceBody =
  | { kind: 'text'; text: string }
  | { kind: 'terminal'; text: string }
  | { kind: 'code'; text: string; language?: string }
  | { kind: 'diff'; text: string }
  | { kind: 'asset'; node: React.ReactNode }

export interface ChatRunTraceStep {
  id: string
  label: string
  /** 操作语义图标；省略时退回状态图标。 */
  icon?: ChatRunTraceIcon
  /** 折叠态第二行：目标或结果摘要，密度低时不传。 */
  detail?: string
  elapsed?: string
  status: ChatRunTraceStatus
  /** 类型化展开体：文本、终端、代码或 diff。 */
  body?: ChatRunTraceBody
  bodies?: readonly ChatRunTraceBody[]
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

function operationIcon(icon: ChatRunTraceIcon): React.ReactNode {
  switch (icon) {
    case 'lightbulb':
      return <Lightbulb size={14} />
    case 'message':
      return <MessageSquareText size={14} />
    case 'terminal':
      return <SquareTerminal size={14} />
    case 'file-code':
      return <FileCode2 size={14} />
    case 'image':
      return <ImageIcon size={14} />
    case 'eye':
      return <Eye size={14} />
    case 'sparkles':
      return <Sparkles size={14} />
    case 'workflow':
      return <Workflow size={14} />
    case 'list-tree':
      return <ListTree size={14} />
    case 'search':
      return <Search size={14} />
    case 'pencil':
      return <Pencil size={14} />
    case 'wrench':
      return <Wrench size={14} />
  }
}

function disclosureBody(body: ChatRunTraceBody): React.ReactNode {
  if (body.kind === 'asset') return body.node
  if (body.kind === 'text') return <div className={styles.textContent}>{body.text}</div>
  return (
    <pre className={styles.stepContent} data-body-kind={body.kind}>
      <code>{body.text}</code>
    </pre>
  )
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
  const grouped = level === 0 && children.length > 0
  const body =
    step.body ?? (step.content === undefined ? undefined : { kind: 'text' as const, text: step.content })
  const bodies = step.bodies ?? (body === undefined ? [] : [body])
  const expandable = grouped || bodies.length > 0
  const head = (
    <>
      <span className={styles.stepRow}>
        <span className={styles.stepIcon} aria-hidden="true">
          {step.icon === undefined ? (
            <StepIcon status={step.status} />
          ) : (
            <span data-step-icon={step.icon}>{operationIcon(step.icon)}</span>
          )}
        </span>
        <span className={styles.stepTitleGroup}>
          <span className={styles.stepLabel}>{step.label}</span>
          <span className={styles.stepAction} data-step-action>
            {expandable ? <ChevronRight className={styles.stepChevron} size={12} aria-hidden="true" /> : null}
          </span>
        </span>
        <span className={styles.stepElapsed}>{step.elapsed ?? ''}</span>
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
          <summary className={styles.rowSummary}>{head}</summary>
          <StepList steps={children} level={level + 1} />
        </details>
      </li>
    )
  }

  if (bodies.length > 0) {
    return (
      <li className={styles.step} data-status={step.status}>
        <details className={styles.stepDetails}>
          <summary className={styles.rowSummary}>{head}</summary>
          {bodies.map((item, index) => (
            <React.Fragment key={index}>{disclosureBody(item)}</React.Fragment>
          ))}
        </details>
      </li>
    )
  }

  return (
    <li className={styles.step} data-status={step.status}>
      <div className={styles.staticRow}>{head}</div>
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
