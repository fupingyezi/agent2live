import React from 'react'
import { Send } from 'lucide-react'
import { Button } from '../../actions/Button'
import { Icon } from '../../foundation/Icon'
import { Textarea } from '../../forms/Textarea'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatComposer.module.scss'

export type ChatModelSelectSlot =
  | React.ReactNode
  | ((composerAnchorRef: React.RefObject<HTMLElement>) => React.ReactNode)

export interface ChatComposerProps {
  label: string
  placeholder?: string
  value: string
  onValueChange(value: string): void
  attachments?: React.ReactNode
  references?: React.ReactNode
  modelSelect?: ChatModelSelectSlot
  leadingAction?: React.ReactNode
  hint?: React.ReactNode
  submitLabel: string
  disabled?: boolean
  submitDisabled?: boolean
  inputRef?: React.RefObject<HTMLTextAreaElement>
  onSubmit(): void
  className?: string
}

/** 对话输入区：附件、引用、正文、模型与提交动作。 */
export const ChatComposer: React.FC<ChatComposerProps> = ({
  label,
  placeholder,
  value,
  onValueChange,
  attachments,
  references,
  modelSelect,
  leadingAction,
  hint,
  submitLabel,
  disabled = false,
  submitDisabled = false,
  inputRef,
  onSubmit,
  className
}) => {
  const inputId = React.useId()
  const composingRef = React.useRef(false)
  const boxRef = React.useRef<HTMLDivElement>(null)
  const submit = (): void => {
    if (disabled || submitDisabled) return
    onSubmit()
  }
  const resolvedModelSelect = typeof modelSelect === 'function' ? modelSelect(boxRef) : modelSelect

  return (
    <form
      className={cx(styles.composer, className)}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <div ref={boxRef} className={styles.box} data-chat-composer-box>
        {attachments === undefined ? null : <div className={styles.papers}>{attachments}</div>}
        {references === undefined ? null : <div className={styles.papers}>{references}</div>}
        <label className={styles.visuallyHidden} htmlFor={inputId}>
          {label}
        </label>
        <Textarea
          ref={inputRef}
          id={inputId}
          value={value}
          rows={2}
          resize="none"
          appearance="borderless"
          placeholder={placeholder}
          disabled={disabled}
          onValueChange={onValueChange}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey) return
            event.preventDefault()
            if (composingRef.current || event.nativeEvent.isComposing) return
            event.currentTarget.form?.requestSubmit()
          }}
        />
        <div className={styles.tools}>
          {leadingAction ?? <span className={styles.leadingPlaceholder} aria-hidden="true" />}
          <span className={styles.hint}>{hint}</span>
          {resolvedModelSelect === undefined ? null : (
            <span className={styles.modelSelect}>{resolvedModelSelect}</span>
          )}
          <Button
            type="submit"
            className={styles.submit}
            aria-label={submitLabel}
            leadingIcon={<Send size={15} />}
            disabled={disabled || submitDisabled}
          >
            {null}
          </Button>
        </div>
      </div>
    </form>
  )
}
