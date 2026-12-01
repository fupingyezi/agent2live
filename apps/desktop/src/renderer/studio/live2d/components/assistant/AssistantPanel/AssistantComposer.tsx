import React from 'react'
import { Plus, Send } from 'lucide-react'
import styles from './AssistantPanel.module.scss'

export interface AssistantComposerProps {
  chips?: React.ReactNode
  chipsLabel?: string
  value: string
  onValueChange(value: string): void
  inputLabel: string
  placeholder: string
  rows?: number
  maxLength?: number
  disabled?: boolean
  /** 输入区暂不可用时替换输入框的提示文案。 */
  frozen?: boolean
  frozenText?: string
  /** 输入框与工具行之间的阶段专属控件。 */
  extra?: React.ReactNode
  hint?: React.ReactNode
  hintTestId?: string
  plusLabel: string
  sendLabel: string
  sendDisabled: boolean
  inputRef?: React.RefObject<HTMLTextAreaElement>
  onSend(): void
}

/** 助手输入区：上下文胶囊、输入框与发送工具行在三个阶段共用。 */
export const AssistantComposer: React.FC<AssistantComposerProps> = ({
  chips = null,
  chipsLabel = '助手上下文',
  value,
  onValueChange,
  inputLabel,
  placeholder,
  rows = 2,
  maxLength = 4000,
  disabled = false,
  frozen = false,
  frozenText = '暂时不能输入',
  extra = null,
  hint = null,
  hintTestId,
  plusLabel,
  sendLabel,
  sendDisabled,
  inputRef,
  onSend
}) => {
  const localRef = React.useRef<HTMLTextAreaElement>(null)
  const textareaRef = inputRef ?? localRef

  return (
    <div className={styles.composer}>
      <div className={styles.composerBox}>
        {chips === null ? null : (
          <div className={styles.chips} aria-label={chipsLabel}>
            {chips}
          </div>
        )}
        {frozen ? (
          <span className={styles.frozenText}>{frozenText}</span>
        ) : (
          <textarea
            ref={textareaRef}
            className={styles.composerInput}
            aria-label={inputLabel}
            value={value}
            rows={rows}
            maxLength={maxLength}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(event) => onValueChange(event.target.value)}
          />
        )}
        {extra}
        <div className={styles.composerTools}>
          <button
            type="button"
            className={styles.composerPlus}
            aria-label={plusLabel}
            disabled={frozen}
            onClick={() => textareaRef.current?.focus()}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
          <span
            className={styles.composerHint}
            {...(hintTestId === undefined ? {} : { 'data-testid': hintTestId })}
          >
            {hint}
          </span>
          <button
            type="button"
            className={styles.sendButton}
            data-active={sendDisabled ? 'false' : 'true'}
            aria-label={sendLabel}
            disabled={sendDisabled}
            onClick={onSend}
          >
            <Send size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  )
}
