import React from 'react'
import { Button, Modal } from '@agent2live/ui-kit'
import { AssetCanvas } from '../../preparation'
import styles from '../preparation-modals.module.scss'

export interface BoardCompareModalProps {
  open: boolean
  currentAssetId: string | null
  candidateAssetId: string | null
  onClose(): void
}

export const BoardCompareModal: React.FC<BoardCompareModalProps> = ({
  open,
  currentAssetId,
  candidateAssetId,
  onClose
}) => (
  <Modal
    open={open}
    onOpenChange={(next) => {
      if (!next) onClose()
    }}
    title="对比角色板"
    description="候选接受后替换当前角色板"
    className={styles.compareModal ?? ''}
    footer={
      <Button variant="quiet" className={styles.modalSecondary ?? ''} onClick={onClose}>
        关闭
      </Button>
    }
  >
    <div className={styles.compareGrid}>
      <figure className={styles.compareFigure}>
        <figcaption>当前角色板</figcaption>
        <div className={styles.compareViewport}>
          <AssetCanvas assetId={currentAssetId} label="当前角色板" empty="当前角色板未生成" />
        </div>
      </figure>
      <figure className={styles.compareFigure}>
        <figcaption>候选角色板</figcaption>
        <div className={styles.compareViewport}>
          <AssetCanvas assetId={candidateAssetId} label="候选角色板" empty="候选角色板不可用" />
        </div>
      </figure>
    </div>
  </Modal>
)
