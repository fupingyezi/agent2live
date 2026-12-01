import React from 'react'
import { Button, FileDropZone, InlineNotice, ProgressBar } from '@agent2live/design-system'
import { formatBytes } from '@studio/format'
import styles from '../layer-components.module.scss'

export interface PsdImportControlProps {
  disabled?: boolean
  error?: string | null
  /** 嵌入已有卡片或弹窗表面时用 plain 关闭自身卡片外观，避免卡片套卡片。 */
  variant?: 'card' | 'plain'
  /** 外层已经提供标题与说明时关闭组件自带头部，避免重复文案。 */
  showHeading?: boolean
  onUpload: (file: File, signal: AbortSignal) => Promise<void>
}

/** 与服务端 PSD 解析上限一致；先在本地拒绝明显超限的文件，避免无谓上传。 */
export const PSD_IMPORT_MAX_BYTES = 209_715_200

export function validatePsdFile(file: File): string | null {
  if (!/\.psd$/i.test(file.name)) return '仅支持 .psd 文件。'
  if (file.size === 0) return '文件为空，请选择有效的 PSD。'
  if (file.size > PSD_IMPORT_MAX_BYTES) {
    return `文件超过 ${formatBytes(PSD_IMPORT_MAX_BYTES)} 上限。`
  }
  return null
}

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return 'PSD 上传失败'
}

export const PsdImportControl: React.FC<PsdImportControlProps> = ({
  disabled = false,
  error = null,
  variant = 'card',
  showHeading = true,
  onUpload
}) => {
  const [file, setFile] = React.useState<File | null>(null)
  const [validation, setValidation] = React.useState<string | null>(null)
  const [uploadError, setUploadError] = React.useState<string | null>(null)
  const [uploading, setUploading] = React.useState(false)
  const [canceled, setCanceled] = React.useState(false)
  const [started, setStarted] = React.useState(false)
  const controllerRef = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    return () => controllerRef.current?.abort()
  }, [])

  const selectFiles = (files: File[]): void => {
    const candidate = files[0] ?? null
    if (!candidate) return
    const problem = validatePsdFile(candidate)
    setCanceled(false)
    setStarted(false)
    setUploadError(null)
    if (problem) {
      setFile(null)
      setValidation(problem)
      return
    }
    setFile(candidate)
    setValidation(null)
  }

  const startUpload = (): void => {
    if (!file || uploading || disabled) return
    const controller = new AbortController()
    controllerRef.current = controller
    setUploading(true)
    setUploadError(null)
    setCanceled(false)
    setStarted(false)
    void onUpload(file, controller.signal)
      .then(() => {
        if (controller.signal.aborted) return
        setFile(null)
        setStarted(true)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setUploadError(failureText(reason))
      })
      .finally(() => {
        if (controllerRef.current !== controller) return
        controllerRef.current = null
        setUploading(false)
      })
  }

  const cancelUpload = (): void => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setUploading(false)
    setCanceled(true)
  }

  return (
    <section
      className={variant === 'plain' ? styles.plain : `${styles.card} ${styles.importCard}`}
      aria-label="导入 PSD"
      data-testid="psd-import-control"
    >
      {showHeading ? (
        <>
          <header className={styles.cardHeader}>
            <h2 className={styles.cardTitle}>导入自己的 PSD</h2>
          </header>
        </>
      ) : null}

      <FileDropZone
        className={styles.importDropZone}
        label="选择 PSD 文件"
        accept=".psd"
        disabled={disabled || uploading}
        onFiles={selectFiles}
      >
        选择或拖入 .psd 文件
      </FileDropZone>

      {validation ? (
        <p className={styles.validation} role="alert">
          {validation}
        </p>
      ) : null}
      {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
      {uploadError ? <InlineNotice tone="danger">{uploadError}</InlineNotice> : null}
      {file ? (
        <p className={styles.muted}>
          已选择：{file.name}（{formatBytes(file.size)}）
        </p>
      ) : null}

      {uploading ? (
        <div className={styles.subSection}>
          <ProgressBar label="PSD 上传进度" />
          <p className={styles.muted}>
            正在上传 {file ? formatBytes(file.size) : ''}；取消不会改动图层文档。
          </p>
          <div className={styles.row}>
            <Button size="sm" variant="danger" onClick={cancelUpload}>
              取消上传
            </Button>
          </div>
        </div>
      ) : null}

      {canceled ? <InlineNotice tone="info">上传已取消，文档未发生变化。</InlineNotice> : null}
      {started ? (
        <InlineNotice tone="info">PSD 已上传，解析完成后会直接写入图层文档并进入修层页。</InlineNotice>
      ) : null}

      <div className={styles.editorActions}>
        <Button variant="secondary" disabled={!file || uploading || disabled} onClick={startUpload}>
          上传并解析 PSD
        </Button>
      </div>
    </section>
  )
}
