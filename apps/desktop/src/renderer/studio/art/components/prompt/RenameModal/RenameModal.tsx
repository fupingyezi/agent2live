import React, { useEffect, useState } from 'react'
import { Button, Modal, Field, InlineNotice, TextField } from '@agent2live/ui-kit'
import styles from './RenameModal.module.scss'

export interface RenameModalProps {
  open: boolean
  currentTitle: string
  saving: boolean
  error: string | null
  onClose(): void
  onSave(title: string): void
}

export const RenameModal: React.FC<RenameModalProps> = ({
  open,
  currentTitle,
  saving,
  error,
  onClose,
  onSave
}) => {
  const [title, setTitle] = useState(currentTitle)

  useEffect(() => {
    if (open) setTitle(currentTitle)
  }, [open, currentTitle])

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onClose()
      }}
      title="改名"
      busy={saving}
      footer={
        <>
          <Button variant="quiet" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={saving || title.trim().length === 0}
            onClick={() => onSave(title.trim())}
          >
            {saving ? '保存中…' : '保存'}
          </Button>
        </>
      }
    >
      <div className={styles['wb3-modal-stack']!}>
        <Field label="角色名称">
          <TextField value={title} maxLength={100} disabled={saving} onValueChange={setTitle} />
        </Field>
        {error ? (
          <div>
            <InlineNotice tone="danger">{error}</InlineNotice>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
