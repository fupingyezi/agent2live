import React from 'react'
import { Button, Modal } from '@agent2live/ui-kit'
import type { PetDto } from '../../api'
import { CreatePetSourcePicker } from './CreatePetSourcePicker'
import { useCreatePetForm } from './useCreatePetForm'
import styles from './CreatePetModal.module.scss'

export interface CreatePetModalProps {
  open: boolean
  initialMode: 'live2d' | 'import'
  onClose(): void
  onCreated(pet: PetDto): void
}

export const CreatePetModal: React.FC<CreatePetModalProps> = ({ open, initialMode, onClose, onCreated }) => {
  const form = useCreatePetForm({ open, initialMode, onCreated })

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !form.busy) onClose()
      }}
      title="创建桌宠"
      busy={form.busy}
      className={styles.modal!}
      footer={
        <>
          <Button variant="quiet" disabled={form.busy} onClick={onClose}>
            取消
          </Button>
          <Button busy={form.busy} disabled={!form.canCreate} onClick={() => void form.submit()}>
            创建桌宠
          </Button>
        </>
      }
    >
      <CreatePetSourcePicker form={form} />
    </Modal>
  )
}
