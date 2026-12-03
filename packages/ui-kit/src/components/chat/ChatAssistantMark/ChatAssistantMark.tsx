import React from 'react'
import { Sparkles } from 'lucide-react'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatAssistantMark.module.scss'

export interface ChatAssistantMarkProps {
  className?: string
}

/** 对话中统一的 AI 标识。 */
export const ChatAssistantMark: React.FC<ChatAssistantMarkProps> = ({ className }) => (
  <span
    className={cx(styles.mark, className)}
    data-chat-assistant-mark
    data-testid="chat-assistant-mark"
    aria-hidden="true"
  >
    <Sparkles size={14} />
  </span>
)
