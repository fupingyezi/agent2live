import React from 'react'
import type { PromptSpecV2 } from '@studio/api'
import { Button, Modal, InlineNotice } from '@agent2live/ui-kit'
import { PromptReferenceEditor } from '../../PromptReferenceEditor'
import styles from './ReferenceGalleryModal.module.scss'

export interface ReferenceGalleryModalProps {
  open: boolean
  spec: PromptSpecV2 | null
  readOnly: boolean
  onClose(): void
  onChange(references: PromptSpecV2['materialRefs']): void
  onOpenReverse(): void
}

export const ReferenceGalleryModal: React.FC<ReferenceGalleryModalProps> = ({
  open,
  spec,
  readOnly,
  onClose,
  onChange,
  onOpenReverse
}) => {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      title="参考图"
      className={styles['wb3-reference-modal']!}
      footer={
        <>
          <Button variant="quiet" disabled={readOnly} onClick={onOpenReverse}>
            读参考图反推
          </Button>
          <span className={styles['wb3-modal-spacer']!} />
          <Button variant="primary" onClick={onClose}>
            完成
          </Button>
        </>
      }
    >
      {spec ? (
        <PromptReferenceEditor references={spec.materialRefs} disabled={readOnly} onChange={onChange} />
      ) : (
        <InlineNotice tone="info">正在载入参考图…</InlineNotice>
      )}
    </Modal>
  )
}
