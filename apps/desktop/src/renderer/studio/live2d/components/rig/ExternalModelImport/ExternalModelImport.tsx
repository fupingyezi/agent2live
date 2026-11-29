import React from 'react'
import { Button, FileDropZone, InlineNotice, ProgressBar } from '@agent2live/design-system'
import { formatBytes } from '@studio/format'
import { importModelPackage } from '../../../api/mutations'
import type { ModelImportStartResult } from '../../../api/types'
import styles from '../rig-components.module.scss'

export interface ExternalModelImportProps {
  versionId: string
  disabled?: boolean
  /** 收进高级预览时不再使用整卡边框，只保留导入控件。 */
  compact?: boolean
  onImported: (result: ModelImportStartResult) => void | Promise<void>
}

/** 与服务端归档上限一致；本地先拒绝明显超限文件，解压与文件族限制仍在服务端执行。 */
export const MODEL_IMPORT_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024

export function validateModelArchiveFile(file: File): string | null {
  if (!/\.zip$/i.test(file.name)) return '仅支持 .zip 模型包。'
  if (file.size === 0) return '文件为空，请选择有效的模型包。'
  if (file.size > MODEL_IMPORT_MAX_ARCHIVE_BYTES) {
    return `文件超过 ${formatBytes(MODEL_IMPORT_MAX_ARCHIVE_BYTES)} 上限。`
  }
  return null
}

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '模型包导入失败'
}

/**
 * 导入只新增一个外部构建，不改写当前版本与三份文档；
 * 导入的构建与 Binder 构建共用预览、体验验收与交付确认。
 */
export const ExternalModelImport: React.FC<ExternalModelImportProps> = ({
  versionId,
  disabled = false,
  compact = false,
  onImported
}) => {
  const [file, setFile] = React.useState<File | null>(null)
  const [validation, setValidation] = React.useState<string | null>(null)
  const [importing, setImporting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [imported, setImported] = React.useState<ModelImportStartResult | null>(null)

  const selectFiles = (files: File[]): void => {
    const candidate = files[0] ?? null
    if (!candidate) return
    const problem = validateModelArchiveFile(candidate)
    setImported(null)
    setError(null)
    if (problem !== null) {
      setFile(null)
      setValidation(problem)
      return
    }
    setFile(candidate)
    setValidation(null)
  }

  const startImport = (): void => {
    if (file === null || importing || disabled) return
    setImporting(true)
    setError(null)
    setImported(null)
    void importModelPackage(versionId, file)
      .then(async (result) => {
        setFile(null)
        setImported(result)
        await onImported(result)
      })
      .catch((reason: unknown) => {
        setError(failureText(reason))
      })
      .finally(() => {
        setImporting(false)
      })
  }

  return (
    <section
      className={compact ? styles.importBlock : styles.card}
      aria-label="导入模型包"
      data-testid="external-model-import"
    >
      <header className={styles.cardHeader}>
        <h2 className={compact ? styles.subTitle : styles.cardTitle}>导入模型包</h2>
      </header>
      <p className={styles.muted}>
        导入已导出的 .zip 模型包，不需要 PSD 与 Binder；导入只新增待验收构建，不改动版本文档。
      </p>

      <FileDropZone
        label="选择模型包"
        accept=".zip,application/zip"
        disabled={disabled || importing}
        onFiles={selectFiles}
      >
        选择或拖入 .zip 模型包
      </FileDropZone>

      {validation !== null ? (
        <p className={styles.error} role="alert">
          {validation}
        </p>
      ) : null}
      {error !== null ? <InlineNotice tone="danger">{error}</InlineNotice> : null}
      {file !== null ? (
        <p className={styles.muted}>
          已选择：{file.name}（{formatBytes(file.size)}）
        </p>
      ) : null}

      {importing ? (
        <div className={styles.stack}>
          <ProgressBar label="模型包导入进度" />
          <p className={styles.muted}>正在上传并静态校验模型包；解压、条目数与总大小都有固定上限。</p>
        </div>
      ) : null}

      {imported !== null ? (
        <InlineNotice tone="success">
          模型包已导入，构建 {imported.buildId} 已进入体验验收；确认交付前不会改动版本。
        </InlineNotice>
      ) : null}

      <div className={styles.row}>
        <Button
          variant="secondary"
          size="sm"
          disabled={file === null || importing || disabled}
          onClick={startImport}
        >
          导入模型包
        </Button>
      </div>
    </section>
  )
}
