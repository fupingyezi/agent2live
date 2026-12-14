import React, { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Button, Icon } from '@agent2live/ui-kit'
import type { PetChatRunStatus } from '../../hooks'
import { ThinkingIcon } from '../ThinkingIcon'
import styles from './SpeechBubble.module.scss'

export interface SpeechBubbleProps {
  text: string
  status: PetChatRunStatus
  error?: string | null
  onExpand(): void
  onClose(): void
  onRetry(): void
  onOpenSettings(): void
}

/** 思考中显示独立圆点胶囊；回复气泡正文最多 3 行，超出提供“查看全文”，流式时尾部带光标。 */
export const SpeechBubble: React.FC<SpeechBubbleProps> = ({
  text,
  status,
  error = null,
  onExpand,
  onClose,
  onRetry,
  onOpenSettings
}) => {
  const bodyRef = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)

  useEffect(() => {
    const body = bodyRef.current
    setOverflow(body !== null && body.scrollHeight > body.clientHeight + 1)
  }, [text, status])

  if (text.length === 0 && error === null && status !== 'thinking') return null

  if (text.length === 0 && error === null) {
    return (
      <div className={styles.thinking} data-interactive="true">
        <ThinkingIcon />
      </div>
    )
  }

  return (
    <section
      className={styles.bubble}
      data-interactive="true"
      aria-label="桌宠回复"
      role="status"
      aria-live="polite"
    >
      {error === null ? null : (
        <div className={styles.error}>
          <span>对话失败</span>
          <Button size="sm" variant="quiet" onClick={onOpenSettings}>
            设置
          </Button>
        </div>
      )}
      {text.length !== 0 && (
        <>
          <div ref={bodyRef} className={styles.body}>
            {text}
            {status === 'streaming' ? <span className={styles.cursor} aria-hidden="true" /> : null}
          </div>
          {overflow ? (
            <div className={styles.footer}>
              <Button size="sm" variant="quiet" className={styles.expand} onClick={onExpand}>
                查看全文
              </Button>
            </div>
          ) : null}
        </>
      )}
      {status === 'error' && error !== null ? (
        <Button size="sm" variant="quiet" onClick={onRetry}>
          重试
        </Button>
      ) : null}
      <Icon interactive className={styles.close!} aria-label="收起回复" onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </Icon>
    </section>
  )
}
