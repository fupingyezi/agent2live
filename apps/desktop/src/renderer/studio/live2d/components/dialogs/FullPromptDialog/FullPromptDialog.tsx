import React from 'react'
import { Button, Dialog, Textarea } from '@agent2live/design-system'
import type { BoardPromptSection, BoardPromptStats } from '../../../views/PreparationView/preparation-view'
import styles from '../preparation-dialogs.module.scss'

export interface FullPromptDialogProps {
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

export const FullPromptDialog: React.FC<FullPromptDialogProps> = ({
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
  <Dialog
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
        <span className={styles.dialogBadge} data-tone={editing ? 'warning' : 'accent'}>
          {editing ? '编辑中' : '当前'}
        </span>
      </>
    }
    busy={busy}
    className={styles.promptDialog ?? ''}
    footer={
      editing ? (
        <div className={styles.dialogFooterRow}>
          <p className={styles.dialogNote}>确认后替换当前提示词，不产生版本</p>
          <Button
            variant="quiet"
            className={styles.dialogSecondary ?? ''}
            disabled={busy}
            onClick={onCancelEdit}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className={styles.dialogPrimary ?? ''}
            disabled={busy}
            onClick={onConfirm}
          >
            确认替换
          </Button>
        </div>
      ) : (
        <div className={styles.dialogFooterRow}>
          <p className={styles.dialogNote}>
            {proposalNumber === null
              ? `来源立绘 第 ${sourceVersionNumber} 版`
              : `第 ${proposalNumber} 次提案　来源立绘 第 ${sourceVersionNumber} 版`}
          </p>
          <Button variant="quiet" className={styles.dialogSecondary ?? ''} disabled={busy} onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="primary"
            className={styles.dialogPrimary ?? ''}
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
  </Dialog>
)
