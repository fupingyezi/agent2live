import React from 'react'
import { ConfirmModal } from '@agent2live/ui-kit'
import type { PetDto } from '../../api'

export interface ConfirmReplacePetModalProps {
  target: PetDto
  current: PetDto | null
  busy?: boolean
  onConfirm(): Promise<void>
  onClose(): void
}

export const ConfirmReplacePetModal: React.FC<ConfirmReplacePetModalProps> = ({
  target,
  current,
  busy = false,
  onConfirm,
  onClose
}) => (
  <ConfirmModal
    open
    title={current === null ? '启用桌宠' : '替换当前桌宠'}
    description={`启用 ${target.name}`}
    confirmLabel="启用"
    busy={busy}
    onCancel={onClose}
    onConfirm={() => void onConfirm()}
  >
    {current === null ? '启用后桌宠会显示在桌面。' : '启用操作会替换当前显示的桌宠，是否启用？'}
  </ConfirmModal>
)
