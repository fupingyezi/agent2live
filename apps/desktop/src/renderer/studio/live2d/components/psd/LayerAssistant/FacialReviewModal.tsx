import React from 'react'
import { Button, Modal } from '@agent2live/ui-kit'
import type { Live2DEditRunDto, Live2DFacialExpressionResultDto } from '../../../api/types'
import {
  FacialExpressionPanel,
  FacialPartsEditor,
  type FacialExpressionPanelProps
} from '../FacialExpressionsPanel'
import styles from '../../../views/PsdView/PsdView.module.scss'

/** 对话只展示本轮结果摘要，逐项操作由审核弹窗负责。 */
export function facialReviewEntry(
  items: readonly Live2DFacialExpressionResultDto[] | undefined,
  candidates: readonly Live2DEditRunDto[],
  activeRunId: string | null,
  onOpen: (id: string) => void
): React.ReactNode {
  if (!items?.length) return undefined
  const id = items[0]!.agentRunId
  if (id === activeRunId) return undefined
  const count = items.length
  const accepted = candidates.filter((item) => item.agentRunId === id && item.status === 'accepted').length
  const rejected = candidates.filter((item) => item.agentRunId === id && item.status === 'rejected').length
  return (
    <div className={styles.facialReviewEntry}>
      <span className={styles.candidateStatusLine}>
        脸部表情 · {count} 项{accepted > 0 ? ` · 已接受 ${accepted}` : ''}
        {rejected > 0 ? ` · 已拒绝 ${rejected}` : ''}
      </span>
      <Button size="sm" variant="quiet" data-testid={`facial-review-${id}`} onClick={() => onOpen(id)}>
        查看生成结果
      </Button>
    </div>
  )
}

interface FacialReviewModalProps extends FacialExpressionPanelProps {
  open: boolean
  showEditor: boolean
  onClose(): void
  onPreviewLayers?(layerIds: readonly string[] | null): void
}

/** 独立的批次审核弹窗与单项预览互斥，避免两个模态框争夺焦点。 */
export const FacialReviewModal: React.FC<FacialReviewModalProps> = ({
  open,
  showEditor,
  onClose,
  onPreviewLayers,
  ...panel
}) => {
  if (!open) return null
  return (
    <Modal
      open
      title="脸部表情审核"
      className={styles.candidatePreviewModal ?? ''}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <div className={styles.facialPanels}>
        <FacialExpressionPanel {...panel} />
        {showEditor ? (
          <FacialPartsEditor
            documentId={panel.document.id}
            state={panel.state}
            busy={panel.busy}
            {...(onPreviewLayers === undefined ? {} : { onPreviewLayers })}
          />
        ) : null}
      </div>
    </Modal>
  )
}
