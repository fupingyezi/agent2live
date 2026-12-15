import React, { useRef } from 'react'
import { Send, X } from 'lucide-react'
import { Button, Icon, Textarea } from '@agent2live/ui-kit'
import styles from './QuickChatInput.module.scss'

export interface QuickChatInputProps {
  value: string
  disabled?: boolean
  error?: string | null
  onChange(value: string): void
  onSubmit(): void
  onClose(): void
  onOpenSettings(): void
}

/** 306×48 输入框，右侧依次为 30×30 圆形发送与关闭按钮；组合输入期间不把 Enter 当成发送。 */
export const QuickChatInput: React.FC<QuickChatInputProps> = ({
  value,
  disabled = false,
  error = null,
  onChange,
  onSubmit,
  onClose,
  onOpenSettings
}) => {
  const composing = useRef(false)

  return (
    <div className={styles.input} data-interactive="true">
      <Textarea
        aria-label="快捷聊天"
        className={styles.field!}
        appearance="borderless"
        rows={1}
        value={value}
        disabled={disabled}
        placeholder="今天的工作还剩什么"
        onValueChange={onChange}
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={() => {
          composing.current = false
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
            return
          }
          if (event.key === 'Enter' && !event.shiftKey && !composing.current) {
            event.preventDefault()
            onSubmit()
          }
        }}
      />
      <Button
        size="icon"
        variant="primary"
        className={styles.send}
        aria-label="发送"
        disabled={disabled || value.trim().length === 0}
        onClick={onSubmit}
      >
        <Send size={16} aria-hidden="true" />
      </Button>
      <Icon
        interactive
        size={16}
        glyphSize={14}
        className={styles.close!}
        aria-label="收起快捷聊天"
        onClick={onClose}
      >
        <X size={14} aria-hidden="true" />
      </Icon>
      {error === null ? null : (
        <div className={styles.error}>
          <span>{error}</span>
          <Button size="sm" variant="quiet" onClick={onOpenSettings}>
            设置
          </Button>
        </div>
      )}
    </div>
  )
}
