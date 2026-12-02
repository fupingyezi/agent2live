import React from 'react'
import { Button } from '../../actions/Button'
import { Modal } from '../Modal'

export interface ConfirmModalProps {
  open: boolean
  title: React.ReactNode
  children?: React.ReactNode
  description?: React.ReactNode
  confirmLabel?: string
  cancelLabel?: string
  busy?: boolean
  destructive?: boolean
  confirmDisabled?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  title,
  children,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  busy = false,
  destructive = false,
  confirmDisabled = false,
  onConfirm,
  onCancel
}) => {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel()
      }}
      title={title}
      description={description}
      busy={busy}
      showClose={false}
      footer={
        <>
          <Button variant="quiet" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? 'danger' : 'primary'}
            busy={busy}
            busyLabel="处理中…"
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Modal>
  )
}
