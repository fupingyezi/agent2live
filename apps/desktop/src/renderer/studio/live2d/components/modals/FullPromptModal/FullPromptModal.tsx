import React from 'react'
import { Button, Modal, Textarea } from '@agent2live/ui-kit'
import type { BoardPromptSection, BoardPromptStats } from '../../../views/PreparationView/preparation-view'
import styles from '../preparation-modals.module.scss'

export interface FullPromptModalProps {
  open: boolean
  sections: BoardPromptSection[]
  stats: BoardPromptStats
  editing: boolean
  draft: string
  proposalNumber: number | null
  sourceVersionNumber: number
  busy: boolean
  editorRef: React.RefObject<HTMLTextAreaElement>
  onClose(): void
  onBeginEdit(): void
  onCancelEdit(): void
  onDraftChange(value: string): void
  onConfirm(): void
}

export const FullPromptModal: React.FC<FullPromptModalProps> = ({
  open,
  sections,
  stats,
  editing,
  draft,
  proposalNumber,
  sourceVersionNumber,
  busy,
  editorRef,
  onClose,
  onBeginEdit,
  onCancelEdit,
  onDraftChange,
  onConfirm
}) => (
  <Modal
    open={open}
    onOpenChange={(next) => {
      if (!next && !busy) onClose()
    }}
    title="角色板提示词"
    description={
      <>
        <span>
          {stats.chars} 字　{stats.sections} 段
        </span>
        <span className={styles.modalBadge} data-tone={editing ? 'warning' : 'accent'}>
          {editing ? '编辑中' : '当前'}
        </span>
      </>
    }
    busy={busy}
    className={styles.promptModal ?? ''}
    footer={
      editing ? (
        <div className={styles.modalFooterRow}>
          <p className={styles.modalNote}>确认后替换当前提示词，不产生版本</p>
          <Button
            variant="quiet"
            className={styles.modalSecondary ?? ''}
            disabled={busy}
            onClick={onCancelEdit}
          >
            取消
          </Button>
          <Button variant="primary" className={styles.modalPrimary ?? ''} disabled={busy} onClick={onConfirm}>
            确认替换
          </Button>
        </div>
      ) : (
        <div className={styles.modalFooterRow}>
          <p className={styles.modalNote}>
            {proposalNumber === null
              ? `来源立绘 第 ${sourceVersionNumber} 版`
              : `第 ${proposalNumber} 次提案　来源立绘 第 ${sourceVersionNumber} 版`}
          </p>
          <Button variant="quiet" className={styles.modalSecondary ?? ''} disabled={busy} onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="primary"
            className={styles.modalPrimary ?? ''}
            disabled={busy}
            onClick={onBeginEdit}
          >
            编辑提示词
          </Button>
        </div>
      )
    }
  >
    <div className={styles.promptBody}>
      {editing ? (
        <div className={styles.editorShell}>
          <Textarea
            ref={editorRef}
            aria-label="角色板提示词"
            className={styles.promptEditor ?? ''}
            rows={18}
            maxLength={30_000}
            value={draft}
            onValueChange={onDraftChange}
          />
        </div>
      ) : sections.length === 0 ? (
        <p className={styles.muted}>角色板提示词未生成。</p>
      ) : (
        <div className={styles.fullPromptBlocks}>
          {sections.map((section, index) => (
            <section
              key={`${section.title ?? 'paragraph'}-${String(index)}`}
              className={styles.promptSection}
            >
              {section.title !== null ? (
                <h3 className={styles.promptSectionTitle}>【{section.title}】</h3>
              ) : null}
              <p className={section.title !== null ? styles.promptSectionText : styles.promptParagraph}>
                {section.text}
              </p>
            </section>
          ))}
        </div>
      )}
    </div>
  </Modal>
)
