import React from 'react'
import { Button, Dialog } from '@agent2live/design-system'
import { AssetCanvas } from '../../preparation'
import styles from '../preparation-dialogs.module.scss'

export interface BoardCompareDialogProps {
  open: boolean
  currentAssetId: string | null
  candidateAssetId: string | null
  onClose(): void
}

export const BoardCompareDialog: React.FC<BoardCompareDialogProps> = ({
  open,
  currentAssetId,
  candidateAssetId,
  onClose
}) => (
  <Dialog
    open={open}
    onOpenChange={(next) => {
      if (!next) onClose()
    }}
    title="对比角色板"
    description="候选接受后替换当前角色板"
    className={styles.compareDialog ?? ''}
    footer={
      <Button variant="quiet" className={styles.dialogSecondary ?? ''} onClick={onClose}>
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
  </Dialog>
)
