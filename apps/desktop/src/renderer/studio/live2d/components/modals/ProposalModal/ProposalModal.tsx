import React from 'react'
import { Button, Modal, InlineNotice } from '@agent2live/ui-kit'
import type { BoardPromptDiff } from '../../../views/PreparationView/preparation-view'
import styles from '../preparation-modals.module.scss'

export interface ProposalModalProps {
  open: boolean
  prompt: string | null
  feedback: string
  refinement: boolean
  diff: BoardPromptDiff
  promptNumber: number
  expired: boolean
  busy: boolean
  onClose(): void
  onApply(): void
  onReject(): void
  onRetry(): void
}

function diffStatsText(diff: BoardPromptDiff): string {
  if (diff.addedCount === 0 && diff.removedCount === 0) return '无改动'
  if (diff.removedCount === 0 && diff.unchangedCount === 0) return `整段 +${diff.addedCount} 段`
  const parts: string[] = []
  if (diff.addedCount > 0) parts.push(`+${diff.addedCount} 段`)
  if (diff.removedCount > 0) parts.push(`−${diff.removedCount} 段`)
  return parts.join('　')
}

export const ProposalModal: React.FC<ProposalModalProps> = ({
  open,
  prompt,
  feedback,
  refinement,
  diff,
  promptNumber,
  expired,
  busy,
  onClose,
  onApply,
  onReject,
  onRetry
}) => (
  <Modal
    open={open}
    onOpenChange={(next) => {
      if (!next && !busy) onClose()
    }}
    title="提示词提案"
    description={
      <>
        <span>{`第 ${promptNumber} 次　${refinement ? '根据反馈修改' : '根据来源立绘生成'}`}</span>
        <span className={styles.modalStat}>{diffStatsText(diff)}</span>
      </>
    }
    busy={busy}
    className={styles.proposalModal ?? ''}
    footer={
      <div className={styles.modalFooterRow}>
        <p className={styles.modalNote}>应用后替换提示词，不生成角色板</p>
        <Button variant="quiet" className={styles.modalSecondary ?? ''} disabled={busy} onClick={onReject}>
          放弃
        </Button>
        <Button
          variant="primary"
          className={styles.modalPrimary ?? ''}
          disabled={busy || expired || prompt === null}
          onClick={onApply}
        >
          应用全部
        </Button>
      </div>
    }
  >
    <div className={styles.proposalBody}>
      {refinement && feedback.length > 0 ? (
        <div className={styles.quoteRow}>
          <span className={styles.quoteKey}>你的反馈</span>
          <span className={styles.quoteValue}>{feedback}</span>
        </div>
      ) : null}
      {expired ? (
        <div className={styles.expiredBar}>
          <span className={styles.expiredText}>提示词已被其他操作修改，提案无法应用。</span>
          <Button size="sm" variant="quiet" className={styles.expiredAction} onClick={onRetry}>
            重新生成提案
          </Button>
        </div>
      ) : null}
      <div className={styles.diffScroll}>
        {diff.blocks.length === 0 ? (
          <InlineNotice tone="info">提示词没有改动。</InlineNotice>
        ) : (
          diff.blocks.map((block, index) => (
            <section
              key={`${block.kind}-${String(index)}`}
              className={styles.diffBlock}
              data-kind={block.kind}
            >
              <div className={styles.diffHead}>
                <span className={styles.diffSymbol}>{block.kind === 'added' ? '+' : '−'}</span>
                <span className={styles.diffTitle}>{block.title ?? `第 ${String(index + 1)} 段`}</span>
                <span className={styles.diffBadge}>{block.kind === 'added' ? '新增' : '删除'}</span>
              </div>
              <p className={styles.diffText}>{block.text}</p>
            </section>
          ))
        )}
        {diff.unchangedCount > 0 ? (
          <p className={styles.foldedNote}>其余 {diff.unchangedCount} 段未改动，已折叠</p>
        ) : null}
      </div>
    </div>
  </Modal>
)
