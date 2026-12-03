import React from 'react'
import { Paperclip, X } from 'lucide-react'
import { Icon } from '../../foundation/Icon'
import { Thumbnail } from '../../data-display/Thumbnail'
import { cx } from '../../../internal/polymorphic'
import styles from './ChatAttachment.module.scss'

export interface ChatAttachmentProps {
  name: string
  description?: React.ReactNode
  icon?: React.ReactNode
  thumbnail?: string
  removeLabel?: string
  onRemove?(): void
  className?: string
}

/** 对话消息和输入区共用的附件纸片。 */
export const ChatAttachment: React.FC<ChatAttachmentProps> = ({
  name,
  description,
  icon,
  thumbnail,
  removeLabel = `移除 ${name}`,
  onRemove,
  className
}) => (
  <div
    className={cx(styles.attachment, className)}
    data-chat-attachment
    data-has-thumbnail={thumbnail !== undefined}
  >
    <span className={cx(styles.preview, thumbnail !== undefined && styles.thumbnail)} aria-hidden="true">
      {thumbnail === undefined ? (
        (icon ?? (
          <Icon size={14}>
            <Paperclip />
          </Icon>
        ))
      ) : (
        <Thumbnail src={thumbnail} alt="" />
      )}
    </span>
    <span className={styles.copy}>
      <span className={styles.name}>{name}</span>
      {description === undefined ? null : <span className={styles.description}>{description}</span>}
    </span>
    {onRemove === undefined ? null : (
      <Icon interactive label={removeLabel} size={14} onClick={onRemove}>
        <X size={12} />
      </Icon>
    )}
  </div>
)
