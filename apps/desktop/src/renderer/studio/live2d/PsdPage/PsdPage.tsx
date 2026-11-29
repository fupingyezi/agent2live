import React from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  EmptyState,
  InlineNotice,
  PageHeader,
  WorkbenchLayout
} from '@agent2live/design-system'
import { uploadAsset } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { LayerAssistant } from '../components/LayerAssistant'
import { LayerTree } from '../components/LayerTree'
import { PsdCanvas, type SelectionTool } from '../components/PsdCanvas'
import { SelectionTools } from '../components/SelectionTools'
import { live2dKeys } from '../api/keys'
import { patchLive2DDocument, redoLive2DDocument, undoLive2DDocument } from '../api/mutations'
import { getLive2DDocument, listLive2DDocuments, listLive2DOperations } from '../api/queries'
import type { Live2DDocumentDto, Live2DEditOperationDto } from '../api/types'
import { live2dHref } from '../view-state'
import {
  layerSelectionOrigin,
  layerSizeOf,
  manualLayerId,
  pngDimensions,
  readLayerDocumentState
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
import styles from './PsdPage.module.scss'

export interface PsdPageProps {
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

/** 新增图层只需要一张透明底图；画布编码器负责写出合规 PNG，尺寸由后续服务端再次核对。 */
function transparentPngBlob(width: number, height: number): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new Error('透明图层 PNG 编码失败'))
      else resolve(blob)
    }, 'image/png')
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

export const PsdPage: React.FC<PsdPageProps> = ({
  characterId,
  projectId,
  versionId,
  versionNumber,
  onDirtyChange
}) => {
  const queryClient = useQueryClient()
  const store = usePsdStore()
  const [tool, setTool] = React.useState<SelectionTool>('wand')
  const [booleanOp, setBooleanOp] = React.useState<MaskBooleanOperation>('replace')
  const [tolerance, setTolerance] = React.useState(24)
  const [contiguous, setContiguous] = React.useState(true)
  const [activeLayerId, setActiveLayerId] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [pageError, setPageError] = React.useState<string | null>(null)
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
        if (snapshot === null) throw new Error('服务端返回的图层文档无法解析。')
        return snapshot
      },
      undo: async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> => {
        const dto = await undoLive2DDocument(input.documentId, input.rowVersion)
        const snapshot = snapshotFromDocument(dto)
        if (snapshot === null) throw new Error('服务端返回的图层文档无法解析。')
        return snapshot
      },
      redo: async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> => {
        const dto = await redoLive2DDocument(input.documentId, input.rowVersion)
        const snapshot = snapshotFromDocument(dto)
        if (snapshot === null) throw new Error('服务端返回的图层文档无法解析。')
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

  const parsedState = React.useMemo(() => readLayerDocumentState(document?.state ?? null), [document])
  const state = store.draft !== null && store.documentId === document?.id ? store.draft : parsedState
  const selection = store.selection
  const selectionPreview = store.selectionPreview
  const activeLayer = state?.items.find((item) => item.id === activeLayerId) ?? null

  React.useEffect(() => {
    if (state === null) return
    setActiveLayerId((current) => {
      if (current !== null && state.items.some((item) => item.id === current)) return current
      return state.items[0]?.id ?? null
    })
  }, [state])

  const operations: Live2DEditOperationDto[] = operationsQuery.data ?? []
  const lastOperation = operations.length > 0 ? operations[operations.length - 1]! : null
  const actionBusy = busy !== null || store.busy
  const canUndo = document !== null && lastOperation?.status === 'applied' && !store.dirty && !actionBusy
  const canRedo = document !== null && lastOperation?.status === 'undone' && !store.dirty && !actionBusy

  const invalidateDocument = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: live2dKeys.document(documentId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.operations(documentId) })
    ])
  }

  const runAction = async (action: string, operation: () => Promise<void>): Promise<void> => {
    setBusy(action)
    setPageError(null)
    try {
      await operation()
    } catch (error) {
      setPageError(failureText(error))
    } finally {
      setBusy(null)
    }
  }

  const commit = (): void => {
    void runAction('commit', async () => {
      const committed = await store.commitBatch()
      if (committed) await invalidateDocument()
    })
  }

  const undo = (): void => {
    void runAction('undo', async () => {
      const changed = await store.undo()
      if (changed) await invalidateDocument()
    })
  }

  const redo = (): void => {
    void runAction('redo', async () => {
      const changed = await store.redo()
      if (changed) await invalidateDocument()
    })
  }

  const applySelection = (next: PsdSelection | null): void => {
    moveRef.current = { x: 0, y: 0 }
    try {
      store.setSelection(next)
    } catch (error) {
      setPageError(failureText(error))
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
    if (activeLayer === null) return
    const origin = layerSelectionOrigin(activeLayer)
    const mask = new Uint8Array(origin.width * origin.height)
    mask.fill(1)
    applySelection({ layerId: activeLayer.id, width: origin.width, height: origin.height, mask })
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
      setPageError(failureText(error))
    }
  }

  const addLayer = (): void => {
    void runAction('add-layer', async () => {
      if (state === null) return
      const blob = await transparentPngBlob(state.width, state.height)
      const asset = await uploadAsset(
        new File([blob], `manual-layer-${String(Date.now())}.png`, { type: 'image/png' })
      )
      const id = manualLayerId(state.items.map((item) => item.id))
      store.addLayer({
        id,
        name: `新增图层 ${String(state.items.length + 1)}`,
        role: 'other',
        bbox: [0, 0, state.width, state.height],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: asset.id,
        pixelAssetId: asset.id,
        locked: false
      })
      setActiveLayerId(id)
    })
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

  if (documentsQuery.isPending) return <StudioLoading label="正在加载图层文档…" />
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
    return (
      <div className={styles.page} data-testid="psd-page" data-state="empty">
        <PageHeader
          eyebrow="Live2D PSD"
          title="PSD 图层"
          description={`当前版本 第 ${versionNumber ?? '—'} 版`}
        />
        <EmptyState
          icon="L2D"
          title="还没有图层文档"
          description="先在图层页采用一套图层候选，再回到这里进行手工修层与局部替换。"
          action={
            <Button asChild>
              <Link to={layersHref}>前往图层页</Link>
            </Button>
          }
        />
      </div>
    )
  }

  if (documentQuery.isPending) return <StudioLoading label="正在打开图层文档…" />
  if (documentQuery.isError) {
    return (
      <StudioError
        error={documentQuery.error}
        onRetry={() => {
          void documentQuery.refetch()
        }}
      />
    )
  }

  if (document === null || state === null) {
    return (
      <div className={styles.page} data-testid="psd-page" data-state="invalid">
        <PageHeader
          eyebrow="Live2D PSD"
          title="PSD 图层"
          description={`当前版本 第 ${versionNumber ?? '—'} 版`}
        />
        <InlineNotice tone="warning">图层文档内容无法读取，请回到图层页重新采用候选。</InlineNotice>
      </div>
    )
  }

  const actionStatus = busy !== null ? '正在处理…' : store.dirty ? '有未保存的修改' : '图层操作已同步'

  return (
    <WorkbenchLayout
      context={
        <div className={styles.column}>
          <LayerTree
            state={state}
            activeLayerId={activeLayerId}
            busy={actionBusy}
            onSelect={setActiveLayerId}
            onRename={(layerId, name) => layerAction(() => store.renameLayer(layerId, name))}
            onToggleVisibility={(layerId, visible) =>
              layerAction(() => store.setVisibility(layerId, visible))
            }
            onToggleLock={(layerId, locked) => layerAction(() => store.setLocked(layerId, locked))}
            onOpacityChange={(layerId, opacity) => layerAction(() => store.setOpacity(layerId, opacity))}
            onReorder={(layerId, toIndex) => layerAction(() => store.reorderLayer(layerId, toIndex))}
            onRemove={(layerId) => layerAction(() => store.removeLayer(layerId))}
            onAddLayer={addLayer}
            onReplacePixels={replacePixels}
          />
          <SelectionTools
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
          />
        </div>
      }
      inspector={
        <div className={styles.column}>
          <LayerAssistant
            document={document}
            state={state}
            activeLayerId={activeLayerId}
            selection={selection}
            dirty={store.dirty}
            busy={actionBusy}
          />
        </div>
      }
      actionBar={
        <ActionBar busy={actionBusy} status={actionStatus}>
          <Button variant="quiet" data-testid="document-undo" disabled={!canUndo} onClick={undo}>
            撤销
          </Button>
          <Button variant="quiet" data-testid="document-redo" disabled={!canRedo} onClick={redo}>
            重做
          </Button>
          <Button variant="primary" disabled={!store.dirty || actionBusy} onClick={commit}>
            提交修改
          </Button>
          <Button asChild variant="secondary">
            <Link to={layersHref}>返回图层</Link>
          </Button>
        </ActionBar>
      }
    >
      <div className={styles.page} data-testid="psd-page" data-state={store.dirty ? 'dirty' : 'clean'}>
        <PageHeader
          eyebrow="Live2D PSD"
          title="PSD 图层"
          description={`当前版本 第 ${versionNumber ?? '—'} 版 · ${state.items.length} 层 · ${
            state.width
          }×${state.height}`}
        />
        {pageError ? (
          <p className={styles.error} role="alert">
            {pageError}
          </p>
        ) : null}
        <PsdCanvas
          state={state}
          activeLayerId={activeLayerId}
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
        <p className={styles.muted}>
          画布自下而上绘制图层的可见内容；选区坐标始终对应当前图层的原始包围盒。锁定图层保留给 AI
          的只读约束。预览按普通 alpha 叠加合成，非 normal 混合模式只作近似展示。
        </p>
      </div>
    </WorkbenchLayout>
  )
}
