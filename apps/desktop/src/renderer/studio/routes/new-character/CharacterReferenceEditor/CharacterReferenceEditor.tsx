import React, { useEffect, useId, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Button, Icon, Modal, Popover } from '@agent2live/ui-kit'
import type { MaterialRole } from '@studio/api'
import { StudioPageTopbar } from '@studio/components'
import { strengthToWeight, type CharacterReferenceDraft, type ReferenceStrength } from '../reference-draft'
import {
  isCropSelectionUsable,
  selectionFromPoints,
  toSourceCropRect,
  type CropSelection,
  type PixelPoint
} from './image-edits'
import styles from './CharacterReferenceEditor.module.scss'

const ROLE_OPTIONS: Array<{ value: MaterialRole; label: string }> = [
  { value: 'identity_reference', label: '身份' },
  { value: 'style_reference', label: '画风' },
  { value: 'outfit_reference', label: '服装' },
  { value: 'color_reference', label: '配色' },
  { value: 'pose_reference', label: '姿势' },
  { value: 'sketch', label: '草图' },
  { value: 'other', label: '其他' }
]

const ROLE_ROWS = [ROLE_OPTIONS.slice(0, 4), ROLE_OPTIONS.slice(4)]

const STRENGTH_OPTIONS: Array<{ value: ReferenceStrength; label: string }> = [
  { value: 'loose', label: '只参考' },
  { value: 'balanced', label: '主要参考' },
  { value: 'strict', label: '严格照做' }
]

const ROLE_LABELS: Record<MaterialRole, string> = {
  identity_reference: '身份',
  style_reference: '画风',
  outfit_reference: '服装',
  color_reference: '配色',
  background_reference: '背景',
  pose_reference: '姿势',
  sketch: '草图',
  texture: '质感',
  other: '其他'
}

const MIN_BRIGHTNESS = 100

const MAX_BRIGHTNESS = 200

const BRIGHTNESS_STEP = 10

interface CanvasSize {
  width: number
  height: number
}

interface CropDrag {
  start: PixelPoint
  offset: PixelPoint
}

export interface CharacterReferenceEditorProps {
  reference: CharacterReferenceDraft
  onCancel: () => void
  onComplete: (reference: CharacterReferenceDraft) => void
}

export const CharacterReferenceEditor: React.FC<CharacterReferenceEditorProps> = ({
  reference,
  onCancel,
  onComplete
}) => {
  const [draft, setDraft] = useState(reference)
  const [imageSize, setImageSize] = useState<CanvasSize | null>(null)
  const [imageError, setImageError] = useState(false)
  const [brightness, setBrightness] = useState(MIN_BRIGHTNESS)
  const [geometryDirty, setGeometryDirty] = useState(false)
  const [renderVersion, setRenderVersion] = useState(0)
  const [cropMode, setCropMode] = useState(false)
  const [selection, setSelection] = useState<CropSelection | null>(null)
  const [exporting, setExporting] = useState(false)
  const noteId = useId()
  const brightnessId = useId()
  const stageRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLCanvasElement>(null)
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const sourceBitmapRef = useRef<ImageBitmap | null>(null)
  const dragRef = useRef<CropDrag | null>(null)

  const ready = imageSize !== null && !imageError
  const dirty = geometryDirty || brightness !== MIN_BRIGHTNESS

  useEffect(() => {
    setDraft(reference)
  }, [reference])

  useEffect(() => {
    let cancelled = false
    let bitmap: ImageBitmap | null = null
    const base = document.createElement('canvas')
    baseCanvasRef.current = base
    setImageSize(null)
    setImageError(false)
    setBrightness(MIN_BRIGHTNESS)
    setGeometryDirty(false)
    setCropMode(false)
    setSelection(null)
    dragRef.current = null
    createImageBitmap(draft.file)
      .then((loaded) => {
        if (cancelled) {
          loaded.close()
          return
        }
        bitmap = loaded
        sourceBitmapRef.current = loaded
        base.width = loaded.width
        base.height = loaded.height
        base.getContext('2d')?.drawImage(loaded, 0, 0)
        setImageSize({ width: loaded.width, height: loaded.height })
        setRenderVersion((version) => version + 1)
      })
      .catch(() => {
        if (!cancelled) setImageError(true)
      })
    return () => {
      cancelled = true
      bitmap?.close()
      sourceBitmapRef.current = null
    }
  }, [draft.file])

  useEffect(() => {
    const base = baseCanvasRef.current
    const preview = previewRef.current
    if (!base || !preview || base.width === 0 || base.height === 0) return
    preview.width = base.width
    preview.height = base.height
    const context = preview.getContext('2d')
    if (!context) return
    context.filter = brightness === MIN_BRIGHTNESS ? 'none' : `brightness(${String(brightness / 100)})`
    context.drawImage(base, 0, 0)
    context.filter = 'none'
  }, [brightness, renderVersion])

  const clearCropState = (): void => {
    dragRef.current = null
    setSelection(null)
    setCropMode(false)
  }

  const redrawBase = (
    draw: (context: CanvasRenderingContext2D) => void,
    width: number,
    height: number
  ): void => {
    const base = baseCanvasRef.current
    if (!base) return
    const next = document.createElement('canvas')
    next.width = width
    next.height = height
    const nextContext = next.getContext('2d')
    if (!nextContext) return
    draw(nextContext)
    base.width = width
    base.height = height
    const baseContext = base.getContext('2d')
    if (!baseContext) return
    baseContext.drawImage(next, 0, 0)
    setImageSize({ width, height })
    setGeometryDirty(true)
    clearCropState()
    setRenderVersion((version) => version + 1)
  }

  const rotateClockwise = (): void => {
    const base = baseCanvasRef.current
    if (!base || !ready) return
    const sourceWidth = base.width
    const sourceHeight = base.height
    redrawBase(
      (context) => {
        context.translate(sourceHeight, 0)
        context.rotate(Math.PI / 2)
        context.drawImage(base, 0, 0)
      },
      sourceHeight,
      sourceWidth
    )
  }

  const applyCrop = (crop: CropSelection): void => {
    const base = baseCanvasRef.current
    const preview = previewRef.current
    if (!base || !preview) return
    const sourceRect = toSourceCropRect(
      crop,
      { width: preview.clientWidth, height: preview.clientHeight },
      { width: base.width, height: base.height }
    )
    if (!sourceRect) return
    redrawBase(
      (context) => {
        context.drawImage(
          base,
          sourceRect.x,
          sourceRect.y,
          sourceRect.width,
          sourceRect.height,
          0,
          0,
          sourceRect.width,
          sourceRect.height
        )
      },
      sourceRect.width,
      sourceRect.height
    )
  }

  const resetEdits = (): void => {
    const bitmap = sourceBitmapRef.current
    const base = baseCanvasRef.current
    if (!bitmap || !base) return
    base.width = bitmap.width
    base.height = bitmap.height
    base.getContext('2d')?.drawImage(bitmap, 0, 0)
    setImageSize({ width: bitmap.width, height: bitmap.height })
    setBrightness(MIN_BRIGHTNESS)
    setGeometryDirty(false)
    clearCropState()
    setRenderVersion((version) => version + 1)
  }

  const complete = (): void => {
    const preview = previewRef.current
    if (!dirty || !preview) {
      onComplete(draft)
      return
    }
    const mime =
      draft.file.type === 'image/jpeg' || draft.file.type === 'image/webp' ? draft.file.type : 'image/png'
    setExporting(true)
    preview.toBlob(
      (blob) => {
        setExporting(false)
        if (!blob) return
        onComplete({ ...draft, file: new File([blob], draft.file.name, { type: mime }) })
      },
      mime,
      mime === 'image/jpeg' ? 0.92 : undefined
    )
  }

  const readPointer = (
    event: React.PointerEvent<HTMLDivElement>,
    requireInside: boolean
  ): { point: PixelPoint; offset: PixelPoint } | null => {
    const preview = previewRef.current
    const stage = stageRef.current
    if (!preview || !stage) return null
    const previewRect = preview.getBoundingClientRect()
    const stageRect = stage.getBoundingClientRect()
    const left = previewRect.left + preview.clientLeft
    const top = previewRect.top + preview.clientTop
    const width = preview.clientWidth
    const height = preview.clientHeight
    if (width <= 0 || height <= 0) return null
    const x = event.clientX - left
    const y = event.clientY - top
    if (requireInside && (x < 0 || y < 0 || x > width || y > height)) return null
    return {
      point: { x: Math.min(width, Math.max(0, x)), y: Math.min(height, Math.max(0, y)) },
      offset: { x: left - stageRect.left, y: top - stageRect.top }
    }
  }

  const beginCrop = (event: React.PointerEvent<HTMLDivElement>): void => {
    const hit = readPointer(event, true)
    if (!hit) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { start: hit.point, offset: hit.offset }
    setSelection({ x: hit.point.x, y: hit.point.y, width: 0, height: 0 })
  }

  const moveCrop = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    const hit = readPointer(event, false)
    if (!hit) return
    setSelection(selectionFromPoints(drag.start, hit.point))
  }

  const finishCrop = (event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    const hit = readPointer(event, false)
    const finalSelection = hit ? selectionFromPoints(drag.start, hit.point) : null
    setSelection(null)
    if (finalSelection && isCropSelectionUsable(finalSelection)) applyCrop(finalSelection)
  }

  const cancelCrop = (): void => {
    dragRef.current = null
    setSelection(null)
  }

  return (
    <Modal
      open
      className={styles['reference-editor-modal']!}
      title="参考图"
      description="编辑参考图、用途、参考强度和备注。"
      showClose={false}
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
      footer={
        <div className={styles['reference-editor-footer']!}>
          <div className={styles['reference-editor-footer-actions']!}>
            <Button
              type="button"
              className={styles['reference-editor-cancel-action']!}
              variant="secondary"
              onClick={onCancel}
            >
              取消
            </Button>
            <Button
              type="button"
              className={styles['reference-editor-complete-action']!}
              busy={exporting}
              busyLabel="处理中…"
              onClick={complete}
            >
              完成
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles['reference-editor-content']!}>
        <StudioPageTopbar
          breadcrumb="参考图"
          tone="editor"
          status={<span className={styles['reference-editor-role-tag']!}>{ROLE_LABELS[draft.role]}</span>}
          actions={
            <Icon interactive label="关闭参考图编辑" onClick={onCancel}>
              <X size={16} aria-hidden="true" />
            </Icon>
          }
        />

        <div className={styles['reference-editor-main']!}>
          <section className={styles['reference-editor-stage']!} aria-label="参考图预览">
            <article className={styles['reference-editor-preview-card']!}>
              <header>
                <span>
                  {imageSize
                    ? `${String(imageSize.width)} × ${String(imageSize.height)}`
                    : imageError
                      ? '图片不可用'
                      : '读取尺寸中…'}
                </span>
              </header>
              <div className={styles['reference-editor-image']!} ref={stageRef}>
                {imageSize ? (
                  <canvas
                    ref={previewRef}
                    className={styles['reference-editor-canvas']!}
                    role="img"
                    aria-label={draft.file.name}
                  />
                ) : (
                  <span aria-hidden="true">{imageError ? '图片不可用' : '…'}</span>
                )}
                {cropMode && ready ? (
                  <div
                    className={styles['reference-editor-crop-layer']!}
                    onPointerDown={beginCrop}
                    onPointerMove={moveCrop}
                    onPointerUp={finishCrop}
                    onPointerCancel={cancelCrop}
                  >
                    {selection && dragRef.current ? (
                      <span
                        className={styles['reference-editor-crop-selection']!}
                        style={{
                          left: dragRef.current.offset.x + selection.x,
                          top: dragRef.current.offset.y + selection.y,
                          width: selection.width,
                          height: selection.height
                        }}
                      />
                    ) : (
                      <span className={styles['reference-editor-crop-hint']!}>拖拽选择裁切区域</span>
                    )}
                  </div>
                ) : null}
              </div>
              <footer>
                <div className={styles['reference-editor-tools']!} aria-label="图片工具">
                  <button
                    type="button"
                    aria-pressed={cropMode}
                    disabled={!ready}
                    onClick={() => {
                      setCropMode((current) => !current)
                      setSelection(null)
                      dragRef.current = null
                    }}
                  >
                    裁切
                  </button>
                  <button type="button" disabled={!ready} onClick={rotateClockwise}>
                    旋转
                  </button>
                  <Popover
                    label="提亮"
                    className={styles['reference-editor-brightness-anchor']!}
                    trigger={
                      <button
                        type="button"
                        disabled={!ready}
                        onClick={() => {
                          setCropMode(false)
                          setSelection(null)
                          dragRef.current = null
                        }}
                      >
                        提亮
                      </button>
                    }
                  >
                    <div
                      className={styles['reference-editor-brightness']!}
                      onKeyDown={(event) => {
                        // 浮层内的 Esc 只关闭浮层，外层弹窗保留。
                        if (event.key === 'Escape') event.preventDefault()
                      }}
                    >
                      <div className={styles['reference-editor-brightness-header']!}>
                        <label htmlFor={brightnessId}>亮度</label>
                        <span>{brightness}%</span>
                      </div>
                      <input
                        id={brightnessId}
                        type="range"
                        min={MIN_BRIGHTNESS}
                        max={MAX_BRIGHTNESS}
                        step={BRIGHTNESS_STEP}
                        value={brightness}
                        onChange={(event) => setBrightness(Number(event.currentTarget.value))}
                      />
                      <button
                        type="button"
                        disabled={brightness === MIN_BRIGHTNESS}
                        onClick={() => setBrightness(MIN_BRIGHTNESS)}
                      >
                        重置
                      </button>
                    </div>
                  </Popover>
                  <button type="button" disabled title="去背景暂未开放">
                    去背景
                  </button>
                  <button type="button" disabled={!ready || !dirty} onClick={resetEdits}>
                    还原
                  </button>
                </div>
              </footer>
            </article>
          </section>

          <aside className={styles['reference-editor-settings']!}>
            <h2>参考图设置</h2>

            <section className={styles['reference-editor-group']!}>
              <h3>用途</h3>
              <div className={styles['reference-editor-chip-rows']!} role="group" aria-label="参考图用途">
                {ROLE_ROWS.map((row, rowIndex) => (
                  <div key={rowIndex} className={styles['reference-editor-chip-row']!}>
                    {row.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={draft.role === option.value}
                        onClick={() => setDraft((current) => ({ ...current, role: option.value }))}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </section>

            <section className={styles['reference-editor-group']!}>
              <h3>参考强度</h3>
              <div className={styles['reference-editor-chip-row']!} role="group" aria-label="参考强度">
                {STRENGTH_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={draft.strength === option.value}
                    title={`权重 ${strengthToWeight(option.value)}`}
                    onClick={() => setDraft((current) => ({ ...current, strength: option.value }))}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </section>

            <section className={`${styles['reference-editor-group']!} ${styles['reference-editor-note']!}`}>
              <label htmlFor={noteId}>备注</label>
              <textarea
                id={noteId}
                value={draft.note}
                maxLength={1000}
                placeholder="示例：脸型参考此图，发型不参考"
                onChange={(event) => {
                  const note = event.currentTarget.value
                  setDraft((current) => ({ ...current, note }))
                }}
              />
            </section>
          </aside>
        </div>
      </div>
    </Modal>
  )
}
