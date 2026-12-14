import React, { useEffect, useRef, useState } from 'react'
import { Button } from '@agent2live/ui-kit'
import type { PetChatRunStatus } from '../../hooks'
import { ThinkingIcon } from '../ThinkingIcon'
import styles from './SpeechBubble.module.scss'

export interface SpeechBubbleProps {
  text: string
  status: PetChatRunStatus
  error?: string | null
  onExpand(): void
  onRetry(): void
  onOpenSettings(): void
}

/** 底部锚定、向上增长；超出 160px 时只保留滚动与“查看全文”入口。 */
export const SpeechBubble: React.FC<SpeechBubbleProps> = ({
  text,
  status,
  error = null,
  onExpand,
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
      {text.length === 0 ? (
        status === 'thinking' ? (
          <div className={styles.thinking}>
            <ThinkingIcon />
          </div>
        ) : null
      ) : (
        <>
          <div ref={bodyRef} className={styles.body}>
            {text}
          </div>
          {overflow ? (
            <Button size="sm" variant="quiet" onClick={onExpand}>
              查看全文
            </Button>
          ) : null}
        </>
      )}
      {status === 'error' && error !== null ? (
        <Button size="sm" variant="quiet" onClick={onRetry}>
          重试
        </Button>
      ) : null}
    </section>
  )
}
