import React from 'react'
import { Button, FileDropZone, InlineNotice } from '@agent2live/design-system'
import { formatBytes } from '@studio/format'
import styles from '../preparation-components.module.scss'

export interface ReadyArtUploadProps {
  busy?: boolean
  error?: string | null
  auditPending?: boolean
  disabled?: boolean
  onUpload: (file: File) => void
}

/** 与服务端上传路由相同的校验边界，先在本机拒绝不合格文件。 */
export const READY_ART_MAX_BYTES = 20 * 1024 * 1024

const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg'])

export function validateReadyArtFile(file: File): string | null {
  if (!ALLOWED_TYPES.has(file.type)) return '仅支持 PNG 或 JPEG 图片。'
  if (file.size === 0) return '文件为空，请选择有效的图片。'
  if (file.size > READY_ART_MAX_BYTES) {
    return `文件超过 ${formatBytes(READY_ART_MAX_BYTES)} 上限。`
  }
  return null
}

export const ReadyArtUpload: React.FC<ReadyArtUploadProps> = ({
  busy = false,
  error = null,
  auditPending = false,
  disabled = false,
  onUpload
}) => {
  const [file, setFile] = React.useState<File | null>(null)
  const [validation, setValidation] = React.useState<string | null>(null)

  const selectFiles = (files: File[]): void => {
    const candidate = files[0] ?? null
    if (!candidate) return
    const problem = validateReadyArtFile(candidate)
    if (problem) {
      setFile(null)
      setValidation(problem)
      return
    }
    setFile(candidate)
    setValidation(null)
  }

  return (
    <section className={styles.card} aria-label="手动上传分层用立绘" data-testid="ready-art-upload">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>手动上传分层用立绘</h2>
      </header>
      <p className={styles.muted}>上传不需要配置 Provider；文件会直接写入文档并开始本机脚本审计。</p>

      <FileDropZone
        label="上传分层用立绘"
        accept="image/png,image/jpeg"
        disabled={disabled || busy}
        onFiles={selectFiles}
      >
        选择或拖入 PNG / JPEG 图片
      </FileDropZone>

      {validation ? (
        <p className={styles.validation} role="alert">
          {validation}
        </p>
      ) : null}
      {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
      {file ? (
        <p className={styles.muted}>
          已选择：{file.name}（{formatBytes(file.size)}）
        </p>
      ) : null}
      {busy ? <InlineNotice tone="info">正在上传并开始审计…</InlineNotice> : null}
      {!busy && auditPending ? <InlineNotice tone="info">上传完成，审计运行中…</InlineNotice> : null}

      <div className={styles.editorActions}>
        <Button
          variant="secondary"
          disabled={!file || busy || disabled}
          onClick={() => {
            if (file) onUpload(file)
          }}
        >
          上传并审计
        </Button>
      </div>
    </section>
  )
}
