import React, { forwardRef, useEffect, useRef, useState } from 'react'
import { cx } from '../../../internal/polymorphic'
import { usePresence } from '../../../internal/presence'
import styles from './FileDropZone.module.scss'

export interface UploadFileItem {
  id: string
  name: string
  progress: number
  status: 'uploading' | 'complete' | 'error'
}

export interface FileDropZoneProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> {
  label: string
  onFiles?: (files: File[]) => void
  items?: UploadFileItem[]
  onRemove?(id: string): void
  children: React.ReactNode
}

interface TrackedUploadItem extends UploadFileItem {
  present: boolean
}

interface UploadRowProps {
  item: TrackedUploadItem
  onRemove: ((id: string) => void) | undefined
  onFinished(id: string): void
}

const EMPTY_ITEMS: UploadFileItem[] = []

const UploadRow: React.FC<UploadRowProps> = ({ item, onRemove, onFinished }) => {
  const presence = usePresence(item.present)

  return presence.rendered ? (
    <div
      className={styles.uploadRow}
      data-upload-row
      data-state={presence.phase}
      onAnimationEnd={() => {
        if (presence.phase === 'exit') {
          presence.completeTransition()
          onFinished(item.id)
        }
      }}
    >
      <span className={styles.uploadName}>{item.name}</span>
      <span className={styles.uploadProgress}>{item.progress}%</span>
      <span className={styles.progressTrack} aria-hidden="true">
        <span className={styles.progressFill} style={{ width: `${String(item.progress)}%` }} />
      </span>
      {onRemove ? (
        <button
          type="button"
          className={styles.remove}
          aria-label={`移除 ${item.name}`}
          onClick={() => onRemove(item.id)}
        >
          移除
        </button>
      ) : null}
    </div>
  ) : null
}

export const FileDropZone = forwardRef<HTMLInputElement, FileDropZoneProps>(function FileDropZone(
  { label, onFiles, items = EMPTY_ITEMS, onRemove, children, className, accept, multiple, disabled, ...rest },
  ref
) {
  const [dragging, setDragging] = useState(false)
  const fallbackRef = useRef<HTMLInputElement>(null)
  const [tracked, setTracked] = useState<TrackedUploadItem[]>(
    items.map((item) => ({ ...item, present: true }))
  )

  useEffect(() => {
    setTracked((current) => {
      const nextById = new Map(items.map((item) => [item.id, item]))
      const updated = current.map((item) => {
        const next = nextById.get(item.id)
        return next ? { ...next, present: true } : { ...item, present: false }
      })
      const existing = new Set(current.map((item) => item.id))
      return [
        ...updated,
        ...items.filter((item) => !existing.has(item.id)).map((item) => ({ ...item, present: true }))
      ]
    })
  }, [items])

  return (
    <>
      <label
        className={cx(styles.dropZone, className)}
        data-state={disabled ? 'disabled' : dragging ? 'dragover' : 'idle'}
        onDragOver={(event) => {
          if (disabled) return
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          if (disabled) return
          event.preventDefault()
          setDragging(false)
          const files = Array.from(event.dataTransfer.files)
          if (files.length > 0) onFiles?.(files)
        }}
      >
        <input
          ref={ref ?? fallbackRef}
          type="file"
          className={styles.fileInput}
          aria-label={label}
          accept={accept}
          multiple={multiple}
          disabled={disabled}
          onChange={(event) => {
            const files = Array.from(event.target.files ?? [])
            if (files.length > 0) onFiles?.(files)
            event.target.value = ''
          }}
          {...rest}
        />
        <span className={styles.dropZoneContent}>{children}</span>
      </label>
      {tracked.length > 0 ? (
        <div className={styles.uploadList}>
          {tracked.map((item) => (
            <UploadRow
              key={item.id}
              item={item}
              onRemove={onRemove}
              onFinished={(id) => setTracked((current) => current.filter((entry) => entry.id !== id))}
            />
          ))}
        </div>
      ) : null}
    </>
  )
})
