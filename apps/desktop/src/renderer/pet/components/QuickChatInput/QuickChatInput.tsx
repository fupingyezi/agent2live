import React, { useRef } from 'react'
import { Send } from 'lucide-react'
import { Button } from '@agent2live/ui-kit'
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

/** 268×48 输入框，右侧为 30×30 圆形发送按钮；组合输入期间不把 Enter 当成发送。 */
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
      <textarea
        aria-label="快捷聊天"
        className={styles.textarea}
        rows={1}
        value={value}
        disabled={disabled}
        placeholder="说点什么"
        onChange={(event) => onChange(event.target.value)}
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
