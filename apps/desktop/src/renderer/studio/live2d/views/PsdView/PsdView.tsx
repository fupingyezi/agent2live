import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ActionBar, Button, InlineNotice, useNotification } from '@agent2live/ui-kit'
import { uploadAsset } from '@studio/api'
import { StudioError, StudioLoading, WorkbenchLayout } from '@studio/components'
import {
  LayerAssistant,
  LayerTree,
  PsdCanvas,
  PsdViewToolbar,
  type SelectionTool
} from '../../components/psd'
import { live2dKeys } from '../../api/keys'
import {
  acceptEditRun,
  patchLive2DDocument,
  redoLive2DDocument,
  rejectEditRun,
  setLive2DStage,
  undoLive2DDocument
} from '../../api/mutations'
import {
  getLive2DDocument,
  getLive2DVersion,
  listLive2DDocuments,
  listLive2DOperations
} from '../../api/queries'
import type { Live2DDocumentDto, Live2DEditOperationDto, Live2DEditRunDto } from '../../api/types'
import { live2dHref } from '../../view-state'
import {
  formatPixelCount,
  layerCandidateDiff,
  layerCandidateReview,
  layerSelectionOrigin,
  layerSizeOf,
  pngDimensions,
  psdViewModes,
  readLayerDocumentState,
  selectionSummary,
  type PsdViewMode
} from './psd-view'
import {
  usePsdStore,
  type PsdBatchInput,
  type PsdDocumentSnapshot,
  type PsdHistoryInput,
  type PsdSelection,
  type PsdStoreCallbacks
} from './psd-store'
import { applyMaskOp, contractMask, expandMask, type MaskBooleanOperation } from './selection/mask-ops'
import styles from './PsdView.module.scss'

export interface PsdViewProps {
  characterId: string
  projectId: string
  versionId: string
  versionNumber?: number
  onDirtyChange?: (dirty: boolean) => void
}

function failureText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200)
  return '操作失败'
}

/** 浏览器 File 直接提供 arrayBuffer；测试环境回退到 FileReader，读取结果与浏览器一致。 */
function readFileBytes(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer()
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result)
      else reject(new Error('无法读取文件内容'))
    }
    reader.onerror = () => reject(new Error('无法读取文件内容'))
    reader.readAsArrayBuffer(file)
  })
}

function snapshotFromDocument(document: Live2DDocumentDto): PsdDocumentSnapshot | null {
  const state = readLayerDocumentState(document.state)
  if (state === null) return null
  return {
    id: document.id,
    rowVersion: document.rowVersion,
    contentHash: document.contentHash,
    state
  }
}

function boundLabel(left: number, top: number, right: number, bottom: number): string {
  return `${String(left)},${String(top)}–${String(right)},${String(bottom)}`
}

interface PsdUnavailableWorkbenchProps {
  kind: 'empty' | 'invalid'
  layersHref: string
  message?: string
  onRetry?(): void
}

/**
 * 图层文档缺失或不可读时仍渲染完整工作台框架：阶段行、空图层栏、禁用工具条、
 * 中央可操作说明与助手占位，避免页面退回旧的全宽标题和孤立提示条。
 */
const PsdUnavailableWorkbench: React.FC<PsdUnavailableWorkbenchProps> = ({
  kind,
  layersHref,
  message,
  onRetry
}) => {
  const empty = kind === 'empty'
  const title = empty ? '图层为空' : '图层不可用'
  const description = empty
    ? '当前版本还没有可编辑的图层，请回到图层工作台重新采用方案。'
    : '图层内容无法读取，请回到图层工作台重新采用方案。'
  const statusLabel = empty ? '图层为空' : '图层不可用'

  return (
    <WorkbenchLayout
      layout="cards"
      contextSize={264}
      inspectorSize="344px"
      context={
        <section className={`${styles.card} ${styles.unavailablePanel}`} aria-label="图层">
          <header className={styles.cardHeader}>
            <h2 className={styles.cardTitle}>图层</h2>
            <span className={styles.muted}>0 层</span>
            <div className={styles.layerHeaderActions}>
              <Button size="icon" variant="quiet" aria-label="新增图层" disabled>
                +
              </Button>
              <Button size="sm" variant="quiet" disabled>
                筛选
              </Button>
            </div>
          </header>
          <p className={styles.muted}>{empty ? '还没有图层。' : '图层不可读，无法加载图层。'}</p>
          <div className={styles.layerFooter}>
            <Button size="sm" variant="secondary" disabled>
              新建
            </Button>
            <Button size="sm" variant="quiet" disabled>
              导入
            </Button>
            <Button size="sm" variant="quiet" disabled>
              替换
            </Button>
          </div>
        </section>
      }
      inspector={
        <section className={`${styles.card} ${styles.unavailablePanel}`} aria-label="AI 图层助手">
          <header className={styles.cardHeader}>
            <h2 className={styles.cardTitle}>AI 图层助手</h2>
          </header>
          <InlineNotice tone="warning">先恢复图层，图层助手暂不可用。</InlineNotice>
        </section>
      }
      actionBar={
        <ActionBar
          status={<span data-testid="psd-action-status">{statusLabel}</span>}
          testId="psd-action-bar"
        >
          <Button size="sm" variant="quiet" disabled title="当前阶段暂不支持导出 PSD">
            导出 PSD
          </Button>
          <Button asChild variant="secondary">
            <Link to={layersHref}>返回图层工作台</Link>
          </Button>
        </ActionBar>
      }
    >
      <div className={styles.page} data-testid="psd-page" data-state={kind}>
        <div className={styles.canvasCard}>
          <PsdViewToolbar
            tool="wand"
            onToolChange={() => undefined}
            booleanOp="replace"
            onBooleanOpChange={() => undefined}
            tolerance={24}
            onToleranceChange={() => undefined}
            contiguous
            onContiguousChange={() => undefined}
            hasSelection={false}
            canSelect={false}
            moving={false}
            onSelectAll={() => undefined}
            onClear={() => undefined}
            onInvert={() => undefined}
            onExpand={() => undefined}
            onContract={() => undefined}
            onNudge={() => undefined}
            onCommitMove={() => undefined}
            onCancelMove={() => undefined}
            disabled
          />
          <div className={styles.unavailableStage}>
            <div className={styles.unavailableCard} role="status" data-testid="psd-empty-card">
              <h2 className={styles.unavailableTitle}>{title}</h2>
              <p className={styles.unavailableText}>{message ?? description}</p>
              <div className={styles.unavailableActions}>
                <Button asChild variant="primary">
                  <Link to={layersHref}>回到图层工作台</Link>
                </Button>
                {onRetry !== undefined ? (
                  <Button variant="quiet" onClick={onRetry}>
                    重试读取
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </WorkbenchLayout>
  )
}

export const PsdView: React.FC<PsdViewProps> = ({ characterId, projectId, versionId, onDirtyChange }) => {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const store = usePsdStore()
  const { notify } = useNotification()
  const [tool, setTool] = React.useState<SelectionTool>('wand')
  const [booleanOp, setBooleanOp] = React.useState<MaskBooleanOperation>('replace')
  const [tolerance, setTolerance] = React.useState(24)
  const [contiguous, setContiguous] = React.useState(true)
  const [selectedLayerIds, setSelectedLayerIds] = React.useState<string[]>([])
  const [busy, setBusy] = React.useState<string | null>(null)
  const [viewMode, setViewMode] = React.useState<PsdViewMode>('current')
  const [activeCandidate, setActiveCandidate] = React.useState<Live2DEditRunDto | null>(null)
  const moveRef = React.useRef({ x: 0, y: 0 })

  const documentsQuery = useQuery({
    queryKey: live2dKeys.documents(versionId),
    queryFn: ({ signal }) => listLive2DDocuments(versionId, signal)
  })
  const documentId = documentsQuery.data?.find((candidate) => candidate.kind === 'layers')?.id ?? ''
  const documentQuery = useQuery({
    queryKey: live2dKeys.document(documentId),
    queryFn: ({ signal }) => getLive2DDocument(documentId, signal),
    enabled: documentId.length > 0
  })
  const operationsQuery = useQuery({
    queryKey: live2dKeys.operations(documentId),
    queryFn: ({ signal }) => listLive2DOperations(documentId, signal),
    enabled: documentId.length > 0
  })
  const document = documentQuery.data ?? null

  React.useEffect(() => {
    const callbacks: PsdStoreCallbacks = {
      submitBatch: async (input: PsdBatchInput): Promise<PsdDocumentSnapshot> => {
        const dto = await patchLive2DDocument(
          input.documentId,
          input.state,
          input.rowVersion,
          input.operations
        )
        const snapshot = snapshotFromDocument(dto)
        if (snapshot === null) throw new Error('服务端返回的图层无法解析。')
        return snapshot
      },
      undo: async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> => {
        const dto = await undoLive2DDocument(input.documentId, input.rowVersion)
        const snapshot = snapshotFromDocument(dto)
        if (snapshot === null) throw new Error('服务端返回的图层无法解析。')
        return snapshot
      },
      redo: async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> => {
        const dto = await redoLive2DDocument(input.documentId, input.rowVersion)
        const snapshot = snapshotFromDocument(dto)
        if (snapshot === null) throw new Error('服务端返回的图层无法解析。')
        return snapshot
      }
    }
    usePsdStore.getState().setCallbacks(callbacks)
    return () => {
      usePsdStore.getState().setCallbacks(null)
    }
  }, [])

  React.useEffect(() => {
    if (document === null) return
    usePsdStore.getState().hydrate(snapshotFromDocument(document))
  }, [document])

  React.useEffect(() => {
    return () => {
      usePsdStore.getState().reset()
    }
  }, [])

  // 页面卸载后草稿随 store 重置消失，父级导航保护不能沿用已不存在页面的脏标记。
  React.useEffect(() => {
    onDirtyChange?.(store.dirty)
  }, [onDirtyChange, store.dirty])

  React.useEffect(() => {
    return () => onDirtyChange?.(false)
  }, [onDirtyChange])

  React.useEffect(() => {
    if (!store.dirty) return
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [store.dirty])

  React.useEffect(() => {
    if (activeCandidate === null) setViewMode('current')
  }, [activeCandidate])

  const handleActiveCandidateChange = React.useCallback((candidate: Live2DEditRunDto | null): void => {
    setActiveCandidate(candidate)
  }, [])

  const handlePreviewCandidate = React.useCallback((candidate: Live2DEditRunDto): void => {
    setActiveCandidate(candidate)
    setViewMode('candidate')
  }, [])

  const parsedState = React.useMemo(() => readLayerDocumentState(document?.state ?? null), [document])
  const state = store.draft !== null && store.documentId === document?.id ? store.draft : parsedState
  const selection = store.selection
  const selectionPreview = store.selectionPreview
  const activeLayerId = selectedLayerIds[selectedLayerIds.length - 1] ?? null
  const activeLayer = state?.items.find((item) => item.id === activeLayerId) ?? null
  const selectionLayer =
    selection === null ? null : (state?.items.find((item) => item.id === selection.layerId) ?? null)

  React.useEffect(() => {
    if (state === null) return
    setSelectedLayerIds((current) => current.filter((layerId) => state.items.some((item) => item.id === layerId)))
  }, [state])

  const operations: Live2DEditOperationDto[] = operationsQuery.data ?? []
  const lastOperation = operations.length > 0 ? operations[operations.length - 1]! : null
  const actionBusy = busy !== null || store.busy
  const canUndo = document !== null && lastOperation?.status === 'applied' && !store.dirty && !actionBusy

  const invalidateDocument = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: live2dKeys.document(documentId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.operations(documentId) })
    ])
  }

  const invalidateCandidates = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(documentId) })
  }

  const runAction = async (action: string, operation: () => Promise<void>): Promise<void> => {
    setBusy(action)
    try {
      await operation()
    } catch (error) {
      notify({
        tone: 'danger',
        title:
          action === 'commit'
            ? '提交图层修改失败'
            : action === 'accept'
              ? '采用 AI 改动失败'
              : action === 'reject'
                ? '拒绝 AI 改动失败'
                : '图层操作失败',
        message: failureText(error)
      })
    } finally {
      setBusy(null)
    }
  }

  /** 完成修层先提交未保存草稿，再推进版本阶段并打开绑定页。 */
  const complete = (): void => {
    void runAction('complete', async () => {
      if (store.dirty) {
        const committed = await store.commitBatch()
        if (!committed) return
      }
      await invalidateDocument()
      const version = await getLive2DVersion(versionId)
      await setLive2DStage(versionId, 'rig', version.rowVersion)
      navigate(live2dHref({ characterId, projectId, versionId, stage: 'rig' }))
    })
  }

  const undo = (): void => {
    void runAction('undo', async () => {
      const changed = await store.undo()
      if (changed) await invalidateDocument()
    })
  }

  const acceptCandidate = (candidateId: string): void => {
    if (document === null) return
    void runAction('accept', async () => {
      await acceptEditRun(document.id, candidateId, document.rowVersion)
      setViewMode('current')
      await Promise.all([invalidateDocument(), invalidateCandidates()])
    })
  }

  const rejectCandidate = (candidateId: string): void => {
    if (document === null) return
    void runAction('reject', async () => {
      await rejectEditRun(document.id, candidateId)
      await invalidateCandidates()
    })
  }

  const applySelection = (next: PsdSelection | null): void => {
    moveRef.current = { x: 0, y: 0 }
    try {
      store.setSelection(next)
    } catch (error) {
      notify({ tone: 'danger', title: '选区操作失败', message: failureText(error) })
    }
  }

  const mergeMask = (result: PsdSelection): void => {
    if (
      selection !== null &&
      selection.layerId === result.layerId &&
      selection.width === result.width &&
      selection.height === result.height &&
      booleanOp !== 'replace'
    ) {
      applySelection({ ...result, mask: applyMaskOp(selection.mask, result.mask, booleanOp) })
      return
    }
    applySelection(result)
  }

  const selectAll = (): void => {
    if (state === null || selectedLayerIds.length === 0) return
    const selected = new Set(selectedLayerIds)
    const mask = new Uint8Array(state.width * state.height)
    for (const item of state.items) {
      if (!selected.has(item.id)) continue
      const left = Math.max(0, item.bbox[0])
      const top = Math.max(0, item.bbox[1])
      const right = Math.min(state.width, item.bbox[2])
      const bottom = Math.min(state.height, item.bbox[3])
      for (let row = top; row < bottom; row += 1) {
        mask.fill(1, row * state.width + left, row * state.width + right)
      }
    }
    applySelection({ layerId: null, width: state.width, height: state.height, mask })
  }

  const invertSelection = (): void => {
    if (selection === null) return
    applySelection({ ...selection, mask: applyMaskOp(selection.mask, selection.mask, 'invert') })
  }

  const resizeSelection = (kind: 'expand' | 'contract', radius: number): void => {
    if (selection === null) return
    const mask =
      kind === 'expand'
        ? expandMask(selection.mask, selection.width, selection.height, radius)
        : contractMask(selection.mask, selection.width, selection.height, radius)
    applySelection({ ...selection, mask })
  }

  const nudgeSelection = (deltaX: number, deltaY: number): void => {
    if (selection === null) return
    moveRef.current = { x: moveRef.current.x + deltaX, y: moveRef.current.y + deltaY }
    store.moveSelection(moveRef.current.x, moveRef.current.y)
  }

  const commitSelectionMove = (): void => {
    store.finishSelectionMove()
    moveRef.current = { x: 0, y: 0 }
  }

  const cancelSelectionMove = (): void => {
    store.cancelSelectionMove()
    moveRef.current = { x: 0, y: 0 }
  }

  const layerAction = (operation: () => void): void => {
    try {
      operation()
    } catch (error) {
      notify({ tone: 'danger', title: '图层操作失败', message: failureText(error) })
    }
  }

  const toggleLayerSelection = (layerId: string): void => {
    setSelectedLayerIds((current) =>
      current.includes(layerId) ? current.filter((candidate) => candidate !== layerId) : [...current, layerId]
    )
  }

  const replacePixels = (layerId: string, file: File): void => {
    void runAction('replace-pixels', async () => {
      if (state === null) return
      const layer = state.items.find((item) => item.id === layerId)
      if (layer === undefined) return
      if (file.type !== 'image/png') throw new Error('像素替换只接受 PNG 文件。')
      const dimensions = pngDimensions(await readFileBytes(file))
      if (dimensions === null) throw new Error('无法读取 PNG 尺寸。')
      const size = layerSizeOf(layer)
      if (dimensions.width !== size.width || dimensions.height !== size.height) {
        throw new Error(
          `图片尺寸 ${String(dimensions.width)}×${String(dimensions.height)} 与图层 ${String(size.width)}×${String(size.height)} 不一致。`
        )
      }
      const asset = await uploadAsset(file)
      store.replaceLayerPixels(layerId, {
        assetId: asset.id,
        width: size.width,
        height: size.height
      })
    })
  }

  const importLayer = (file: File): void => {
    void runAction('import-layer', async () => {
      if (state === null) return
      if (file.type !== 'image/png') throw new Error('图层导入只接受 PNG 文件。')
      const dimensions = pngDimensions(await readFileBytes(file))
      if (dimensions === null) throw new Error('无法读取 PNG 尺寸。')
      if (dimensions.width > state.width || dimensions.height > state.height) {
        throw new Error(
          `图片尺寸 ${String(dimensions.width)}×${String(dimensions.height)} 超出画布 ${String(state.width)}×${String(state.height)}。`
        )
      }
      const asset = await uploadAsset(file)
      const layerName = file.name.replace(/\.[^.]+$/, '').trim() || '导入图层'
      store.addLayer({
        id: asset.id,
        name: layerName,
        role: 'other',
        bbox: [0, 0, dimensions.width, dimensions.height],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: asset.id,
        pixelAssetId: asset.id,
        locked: false
      })
      setSelectedLayerIds([asset.id])
    })
  }

  if (documentsQuery.isPending) return <StudioLoading label="正在加载图层…" />
  if (documentsQuery.isError) {
    return (
      <StudioError
        error={documentsQuery.error}
        onRetry={() => {
          void documentsQuery.refetch()
        }}
      />
    )
  }

  const layersHref = live2dHref({ characterId, projectId, versionId, stage: 'layers' })

  if (documentId.length === 0) {
    return <PsdUnavailableWorkbench kind="empty" layersHref={layersHref} />
  }

  if (documentQuery.isPending) return <StudioLoading label="正在打开图层…" />
  if (documentQuery.isError) {
    return (
      <PsdUnavailableWorkbench
        kind="invalid"
        layersHref={layersHref}
        message={`图层读取失败：${failureText(documentQuery.error)}`}
        onRetry={() => {
          void documentQuery.refetch()
        }}
      />
    )
  }

  if (document === null || state === null) {
    return <PsdUnavailableWorkbench kind="invalid" layersHref={layersHref} />
  }

  const selectionSummaryValue = selectionSummary(selection)
  const selectionDocBounds =
    selection === null || selectionSummaryValue.bounds === null
      ? null
      : selection.layerId === null
        ? selectionSummaryValue.bounds
        : selectionLayer === null
          ? null
          : {
              left: selectionLayer.bbox[0] + selectionSummaryValue.bounds.left,
              top: selectionLayer.bbox[1] + selectionSummaryValue.bounds.top,
              right: selectionLayer.bbox[0] + selectionSummaryValue.bounds.right,
              bottom: selectionLayer.bbox[1] + selectionSummaryValue.bounds.bottom
            }
  const candidateState =
    activeCandidate === null ? null : readLayerDocumentState(activeCandidate.candidateState)
  const candidateReview =
    activeCandidate === null ? null : layerCandidateReview(activeCandidate, document, state)
  const candidateChanges =
    activeCandidate === null ? 0 : layerCandidateDiff(state, candidateState).changes.length
  const acceptDisabled =
    actionBusy ||
    store.dirty ||
    candidateReview === null ||
    candidateReview.blocked ||
    candidateReview.stale ||
    activeCandidate?.status !== 'preview_ready'
  const actionStatus =
    activeCandidate !== null && candidateReview !== null
      ? candidateReview.stale
        ? '改动已过期 请重新生成'
        : candidateReview.blocked
          ? candidateReview.outOfTargetChanges.length > 0
            ? '改动未通过校验 越界改动未保存'
            : `改动未通过校验 ${candidateReview.blockReason ?? '原因未说明'}`
          : `改动待接受 ${String(candidateChanges)} 处 接受后可撤销`
      : `最近编辑 ${String(operations.length)} 步 ${store.dirty ? '图层有未保存修改' : '图层已保存'} 图层 ${String(
          state.items.length
        )}${selection === null ? '' : ` 选区 ${formatPixelCount(selectionSummaryValue.pixels)} px`}`
  const modeOptions = psdViewModes(activeCandidate !== null)
  const pageState = store.dirty ? 'dirty' : 'clean'

  return (
    <WorkbenchLayout
      layout="cards"
      contextSize={264}
      inspectorSize="344px"
      context={
        <LayerTree
          state={state}
          selectedLayerIds={selectedLayerIds}
          activeLayerId={activeLayerId}
          busy={actionBusy}
          onToggleSelect={toggleLayerSelection}
          onToggleVisibility={(layerId, visible) => layerAction(() => store.setVisibility(layerId, visible))}
          onToggleLock={(layerId, locked) => layerAction(() => store.setLocked(layerId, locked))}
          onReorder={(layerId, toIndex) => layerAction(() => store.reorderLayer(layerId, toIndex))}
          onImportLayer={importLayer}
          onReplacePixels={replacePixels}
        />
      }
      inspector={
        <LayerAssistant
          document={document}
          state={state}
          selectedLayerIds={selectedLayerIds}
          selection={selection}
          dirty={store.dirty}
          busy={actionBusy}
          onPreviewCandidate={handlePreviewCandidate}
          onAcceptCandidate={acceptCandidate}
          onRejectCandidate={rejectCandidate}
          onActiveCandidateChange={handleActiveCandidateChange}
          onClearSelection={() => applySelection(null)}
          onRemoveLayerSelection={toggleLayerSelection}
        />
      }
      actionBar={
        <ActionBar
          busy={actionBusy}
          status={
            <span data-testid="psd-action-status">
              <span data-testid="psd-candidate-status">{actionStatus}</span>
            </span>
          }
          testId="psd-action-bar"
        >
          <Button size="sm" variant="quiet" disabled title="当前阶段暂不支持导出 PSD">
            导出 PSD
          </Button>
          {activeCandidate === null ? (
            <>
              <Button variant="secondary" disabled={!canUndo || actionBusy} onClick={undo}>
                撤销一步
              </Button>
              <Button variant="primary" disabled={actionBusy} onClick={complete}>
                完成修层
              </Button>
            </>
          ) : (
            <>
              {viewMode !== 'current' ? (
                <Button variant="secondary" disabled={actionBusy} onClick={() => setViewMode('current')}>
                  返回当前
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  disabled={actionBusy}
                  onClick={() => rejectCandidate(activeCandidate.id)}
                >
                  丢弃
                </Button>
              )}
              <Button
                variant="primary"
                data-testid="psd-action-accept"
                disabled={acceptDisabled}
                onClick={() => acceptCandidate(activeCandidate.id)}
              >
                接受改动
              </Button>
            </>
          )}
        </ActionBar>
      }
    >
      <div className={styles.page} data-testid="psd-page" data-state={pageState}>
        <div className={styles.canvasCard}>
          <PsdViewToolbar
            tool={tool}
            onToolChange={setTool}
            booleanOp={booleanOp}
            onBooleanOpChange={setBooleanOp}
            tolerance={tolerance}
            onToleranceChange={setTolerance}
            contiguous={contiguous}
            onContiguousChange={setContiguous}
            hasSelection={selection !== null}
            canSelect={activeLayer !== null}
            moving={selectionPreview !== null}
            onSelectAll={selectAll}
            onClear={() => applySelection(null)}
            onInvert={invertSelection}
            onExpand={(radius) => resizeSelection('expand', radius)}
            onContract={(radius) => resizeSelection('contract', radius)}
            onNudge={nudgeSelection}
            onCommitMove={commitSelectionMove}
            onCancelMove={cancelSelectionMove}
            showStatus={false}
          />
          {viewMode === 'current' ? (
            <PsdCanvas
              state={state}
              activeLayerId={activeLayerId}
              selectedLayerIds={selectedLayerIds}
              selection={selection}
              selectionPreview={selectionPreview}
              tool={tool}
              tolerance={tolerance}
              contiguous={contiguous}
              onMaskResult={mergeMask}
              onNudgeSelection={nudgeSelection}
              onCommitSelectionMove={commitSelectionMove}
              onCancel={cancelSelectionMove}
            />
          ) : viewMode === 'candidate' && activeCandidate !== null && candidateState !== null ? (
            <PsdCanvas
              state={candidateState}
              activeLayerId={null}
              selection={null}
              selectionPreview={null}
              tool={tool}
              tolerance={tolerance}
              contiguous={contiguous}
              readOnly
              ariaLabel="AI 改动预览"
              testId="psd-candidate-canvas"
              onMaskResult={() => undefined}
              onNudgeSelection={() => undefined}
              onCommitSelectionMove={() => undefined}
              onCancel={() => undefined}
            />
          ) : (
            <InlineNotice tone="warning">改动内容无法读取，不能生成预览。</InlineNotice>
          )}
          <footer className={styles.selectionStatus} data-testid="psd-selection-status">
            <span className={styles.selectionStatusText}>
              {selection === null ? (
                <span className={styles.selectionBadge} data-testid="psd-selection-state" data-active="false">
                  未建立选区
                </span>
              ) : null}
              {selection !== null ? (
                <>
                  <span>选区 {formatPixelCount(selectionSummaryValue.pixels)} px</span>
                  {selectionDocBounds !== null ? (
                    <span>
                      (
                      {boundLabel(
                        selectionDocBounds.left,
                        selectionDocBounds.top,
                        selectionDocBounds.right,
                        selectionDocBounds.bottom
                      )}
                      )
                    </span>
                  ) : null}
                  <span>羽化 0</span>
                  <span>抗锯齿关</span>
                </>
              ) : null}
            </span>
            {viewMode !== 'current' ? (
              <span className={styles.selectionStatusText}>
                <span>{modeOptions.find((option) => option.id === viewMode)?.label}</span>
              </span>
            ) : null}
            {viewMode === 'current' ? (
              <span className={styles.selectionStatusActions}>
                <Button size="sm" variant="quiet" disabled={activeLayer === null} onClick={selectAll}>
                  全选
                </Button>
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={selection === null}
                  onClick={() => applySelection(null)}
                >
                  清除选区
                </Button>
              </span>
            ) : null}
          </footer>
        </div>
      </div>
    </WorkbenchLayout>
  )
}
