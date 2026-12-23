import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { FileImage, FileX } from 'lucide-react'
import { ActionBar, Button, InlineNotice, useNotification } from '@agent2live/ui-kit'
import type {
  Live2DLayerDocumentItem,
  Live2DLayerDocumentState,
  Live2DLayerStateDefinition
} from '@agent2live/contracts'
import { uploadAsset } from '@studio/api'
import { failureText, StudioError, StudioLoading, WorkbenchLayout } from '@studio/components'
import { Live2DStageState } from '../../components'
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
  listLayerAgentRuns,
  listLive2DDocuments,
  listLive2DOperations
} from '../../api/queries'
import type { Live2DDocumentDto, Live2DEditOperationDto, Live2DEditRunDto } from '../../api/types'
import { readLayerDocumentStatus } from '../../layer-document-status'
import { live2dHref } from '../../view-state'
import {
  candidateOperationsPreview,
  formatPixelCount,
  layerCandidateReview,
  layerSizeOf,
  layerStateCandidateInfo,
  pngDimensions,
  psdViewModes,
  readLayerDocumentState,
  selectionDocumentBounds,
  selectionSummary,
  type LayerStateCandidateInfo,
  type PsdViewMode
} from './psd-view'
import { usePsdCutPath } from './usePsdCutPath'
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

function actionFailureTitle(action: string): string {
  if (action === 'save') return '保存图层修改失败'
  if (action === 'complete') return '完成修层失败'
  if (action === 'undo') return '撤销失败'
  if (action === 'redo') return '重做失败'
  if (action === 'commit') return '提交图层修改失败'
  if (action === 'accept') return '采用 AI 改动失败'
  if (action === 'reject') return '拒绝 AI 改动失败'
  return '图层操作失败'
}

/** 写回查询缓存并返回 store 快照，让助手与候选校验立即读到最新 rowVersion。 */
function publishDocument(queryClient: QueryClient, dto: Live2DDocumentDto): PsdDocumentSnapshot {
  const snapshot = snapshotFromDocument(dto)
  if (snapshot === null) throw new Error('服务端返回的图层无法解析。')
  queryClient.setQueryData(live2dKeys.document(dto.id), dto)
  return snapshot
}

/** 手工修改即时落库；失败时草稿保留，可再次操作或由完成修层重试。 */
async function commitLayerDraft(refresh: () => Promise<void>): Promise<void> {
  const committed = await usePsdStore.getState().commitBatch()
  if (!committed) return
  await refresh()
}

interface PreviewVisibilityState {
  visibility: ReadonlyMap<string, boolean>
  toggle(layerId: string, visible: boolean): void
  replace(next: ReadonlyMap<string, boolean>): void
}

function pruneSelectedLayerIds(current: readonly string[], state: Live2DLayerDocumentState): string[] {
  return current.filter((layerId) => state.items.some((item) => item.id === layerId))
}

/** 图层显隐是页面内预览状态：只影响画布与图层树显示，不写入文档。 */
function usePreviewVisibility(state: Live2DLayerDocumentState | null): PreviewVisibilityState {
  const [visibility, setVisibility] = React.useState<ReadonlyMap<string, boolean>>(() => new Map())
  React.useEffect(() => {
    if (state === null) return
    const known = new Set(state.items.map((item) => item.id))
    setVisibility((current) => {
      if ([...current.keys()].every((layerId) => known.has(layerId))) return current
      return new Map([...current].filter(([layerId]) => known.has(layerId)))
    })
  }, [state])
  const toggle = React.useCallback((layerId: string, visible: boolean): void => {
    setVisibility((current) => new Map(current).set(layerId, visible))
  }, [])
  const replace = React.useCallback((next: ReadonlyMap<string, boolean>): void => {
    setVisibility(next)
  }, [])
  return { visibility, toggle, replace }
}

async function refreshDocumentQueries(queryClient: QueryClient, documentId: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: live2dKeys.document(documentId) }),
    queryClient.invalidateQueries({ queryKey: live2dKeys.operations(documentId) })
  ])
}

async function replacePixelsFromFile(
  layerId: string,
  file: File,
  state: Live2DLayerDocumentState,
  apply: (layerId: string, input: { assetId: string; width: number; height: number }) => void
): Promise<void> {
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
  apply(layerId, { assetId: asset.id, width: size.width, height: size.height })
}

async function importLayerFromFile(
  file: File,
  state: Live2DLayerDocumentState,
  apply: (layer: Live2DLayerDocumentItem) => void
): Promise<string | null> {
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
  const layer: Live2DLayerDocumentItem = {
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
  }
  apply(layer)
  return asset.id
}

interface PendingStateEntry {
  candidate: Live2DEditRunDto
  info: LayerStateCandidateInfo
}

interface LayerStateSwitchProps {
  confirmedStates: readonly Live2DLayerStateDefinition[]
  pendingStateEntries: readonly PendingStateEntry[]
  selectedStateId: string | null
  onSelect(stateId: string | null, pending?: PendingStateEntry): void
}

/** 画布左上角的图层状态浮层：中性、已确认状态与待确认状态候选。 */
const LayerStateSwitch: React.FC<LayerStateSwitchProps> = ({
  confirmedStates,
  pendingStateEntries,
  selectedStateId,
  onSelect
}) => (
  <div className={styles.layerStateSwitch} data-testid="layer-state-switch" aria-label="图层状态">
    <Button
      size="sm"
      variant="quiet"
      block
      className={styles.layerStateButton!}
      aria-pressed={selectedStateId === null}
      data-active={selectedStateId === null ? 'true' : 'false'}
      onClick={() => onSelect(null)}
    >
      中性
    </Button>
    {confirmedStates.map((definition) => (
      <Button
        key={definition.id}
        size="sm"
        variant="quiet"
        block
        className={styles.layerStateButton!}
        aria-pressed={selectedStateId === definition.id}
        data-active={selectedStateId === definition.id ? 'true' : 'false'}
        data-testid={`layer-state-option-${definition.id}`}
        onClick={() => onSelect(definition.id)}
      >
        {definition.label}
      </Button>
    ))}
    {pendingStateEntries.map((entry) => {
      const { candidate, info } = entry
      const failed = info.status !== 'preview_ready'
      return (
        <Button
          key={candidate.id}
          size="sm"
          variant="quiet"
          block
          className={styles.layerStateButton!}
          aria-pressed={selectedStateId === info.resultId}
          data-active={selectedStateId === info.resultId ? 'true' : 'false'}
          data-pending="true"
          data-failed={failed ? 'true' : 'false'}
          data-testid={`layer-state-pending-${info.resultId}`}
          disabled={failed}
          title={info.failureReason ?? (info.status === 'stale' ? '该状态候选已过期' : undefined)}
          onClick={() => onSelect(info.resultId, entry)}
        >
          <span className={styles.pendingStateDot} aria-hidden="true" />
          {info.label}
        </Button>
      )
    })}
  </div>
)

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
  const [previewCandidate, setPreviewCandidate] = React.useState<Live2DEditRunDto | null>(null)
  const [selectedStateId, setSelectedStateId] = React.useState<string | null>(null)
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
  const layerCandidatesQuery = useQuery({
    queryKey: live2dKeys.layerAgentRuns(documentId),
    queryFn: ({ signal }) => listLayerAgentRuns(documentId, signal),
    enabled: documentId.length > 0
  })
  const document = documentQuery.data ?? null
  const layerDocument = React.useMemo(() => readLayerDocumentStatus(document), [document])

  React.useEffect(() => {
    const callbacks: PsdStoreCallbacks = {
      submitBatch: async (input: PsdBatchInput): Promise<PsdDocumentSnapshot> =>
        publishDocument(
          queryClient,
          await patchLive2DDocument(input.documentId, input.state, input.rowVersion, input.operations)
        ),
      undo: async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> =>
        publishDocument(queryClient, await undoLive2DDocument(input.documentId, input.rowVersion)),
      redo: async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> =>
        publishDocument(queryClient, await redoLive2DDocument(input.documentId, input.rowVersion))
    }
    usePsdStore.getState().setCallbacks(callbacks)
    return () => {
      usePsdStore.getState().setCallbacks(null)
    }
  }, [queryClient])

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

  const effectiveCandidate = previewCandidate ?? activeCandidate

  React.useEffect(() => {
    if (activeCandidate === null && previewCandidate === null) setViewMode('current')
  }, [activeCandidate, previewCandidate])

  const handleActiveCandidateChange = React.useCallback((candidate: Live2DEditRunDto | null): void => {
    setActiveCandidate(candidate)
    if (candidate !== null) setPreviewCandidate(null)
  }, [])

  const parsedState = layerDocument.status === 'ready' ? layerDocument.state : null
  const state = store.draft !== null && store.documentId === document?.id ? store.draft : parsedState
  const {
    visibility: previewVisibility,
    toggle: togglePreviewVisibility,
    replace: replacePreviewVisibility
  } = usePreviewVisibility(state)
  const previewVisibilityRef = React.useRef(previewVisibility)
  previewVisibilityRef.current = previewVisibility
  const previewVisibilitySnapshotRef = React.useRef<ReadonlyMap<string, boolean> | null>(null)
  const applyPreviewLayerGroup = React.useCallback(
    (layerIds: readonly string[] | null): void => {
      if (layerIds === null) {
        if (previewVisibilitySnapshotRef.current !== null) {
          replacePreviewVisibility(previewVisibilitySnapshotRef.current)
          previewVisibilitySnapshotRef.current = null
        }
        return
      }
      if (previewVisibilitySnapshotRef.current === null) {
        previewVisibilitySnapshotRef.current = previewVisibilityRef.current
      }
      replacePreviewVisibility(new Map(layerIds.map((layerId) => [layerId, false])))
    },
    [replacePreviewVisibility]
  )
  const selection = store.selection
  const selectionPreview = store.selectionPreview
  const activeLayerId = selectedLayerIds[selectedLayerIds.length - 1] ?? null
  const activeLayer = state?.items.find((item) => item.id === activeLayerId) ?? null
  const selectionLayer =
    selection === null ? null : (state?.items.find((item) => item.id === selection.layerId) ?? null)
  const {
    cutPath,
    cutPathBounds,
    cutPathOverlayMask,
    clearCutPath,
    handleCutPathPoints,
    handleCutPathFrontPick
  } = usePsdCutPath({
    documentId,
    state,
    activeLayer,
    notifyWarning: (title) => notify({ tone: 'warning', title })
  })

  React.useEffect(() => {
    if (state === null) return
    setSelectedLayerIds((current) => pruneSelectedLayerIds(current, state))
  }, [state])

  const operations: Live2DEditOperationDto[] = operationsQuery.data ?? []
  const actionBusy = busy !== null || store.busy
  const historyReady = document !== null && !store.dirty && !actionBusy
  const canUndo = historyReady && operations.some((operation) => operation.status === 'applied')
  const canRedo = historyReady && operations.some((operation) => operation.status === 'undone')

  const invalidateDocument = (): Promise<void> => refreshDocumentQueries(queryClient, documentId)

  const invalidateCandidates = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(documentId) }),
      queryClient.invalidateQueries({ queryKey: live2dKeys.facialExpressionResults(documentId) })
    ])
  }

  const runAction = async (action: string, operation: () => Promise<void>): Promise<void> => {
    setBusy(action)
    try {
      await operation()
    } catch (error) {
      notify({
        tone: 'danger',
        title: actionFailureTitle(action),
        message: failureText(error)
      })
    } finally {
      setBusy(null)
    }
  }

  const commitDraft = (): Promise<void> => commitLayerDraft(invalidateDocument)

  const persistDraft = (): void => {
    if (!usePsdStore.getState().dirty) return
    void runAction('save', commitDraft)
  }

  /** 完成修层只负责阶段交接：兜底提交遗留草稿，再推进版本阶段并打开绑定页。 */
  const complete = (): void => {
    void runAction('complete', async () => {
      if (usePsdStore.getState().dirty && !(await usePsdStore.getState().commitBatch())) return
      await invalidateDocument()
      const version = await getLive2DVersion(versionId)
      await setLive2DStage(versionId, 'rig', version.rowVersion)
      navigate(live2dHref({ characterId, projectId, versionId, stage: 'rig' }))
    })
  }

  const historyAction = (direction: 'undo' | 'redo'): void => {
    void runAction(direction, async () => {
      const changed = await usePsdStore.getState()[direction]()
      if (changed) await invalidateDocument()
    })
  }

  const candidateById = (candidateId: string): Live2DEditRunDto | null =>
    layerCandidatesQuery.data?.find((candidate) => candidate.id === candidateId) ??
    (activeCandidate?.id === candidateId ? activeCandidate : null) ??
    (previewCandidate?.id === candidateId ? previewCandidate : null)

  const acceptCandidate = (candidateId: string): void => {
    if (document === null) return
    const targetCandidate = candidateById(candidateId)
    const acceptedInfo = targetCandidate === null ? null : layerStateCandidateInfo(targetCandidate)
    void runAction('accept', async () => {
      await acceptEditRun(document.id, candidateId, document.rowVersion)
      applyPreviewLayerGroup(null)
      setViewMode('current')
      setActiveCandidate(null)
      setPreviewCandidate(null)
      if (acceptedInfo?.kind === 'add_layer_state') setSelectedStateId(acceptedInfo.resultId)
      await Promise.all([invalidateDocument(), invalidateCandidates()])
    })
  }

  const rejectCandidate = (candidateId: string): void => {
    if (document === null) return
    const targetCandidate = candidateById(candidateId)
    const rejectedInfo = targetCandidate === null ? null : layerStateCandidateInfo(targetCandidate)
    void runAction('reject', async () => {
      await rejectEditRun(document.id, candidateId)
      applyPreviewLayerGroup(null)
      setActiveCandidate(null)
      setPreviewCandidate(null)
      setViewMode('current')
      if (rejectedInfo?.kind === 'add_layer_state' && selectedStateId === rejectedInfo.resultId) {
        setSelectedStateId(null)
      }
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
      return
    }
    persistDraft()
  }

  const toggleLayerSelection = (layerId: string): void => {
    setSelectedLayerIds((current) =>
      current.includes(layerId) ? current.filter((candidate) => candidate !== layerId) : [...current, layerId]
    )
  }

  const replacePixels = (layerId: string, file: File): void => {
    void runAction('replace-pixels', async () => {
      if (state === null) return
      await replacePixelsFromFile(layerId, file, state, (id, input) => store.replaceLayerPixels(id, input))
      await commitDraft()
    })
  }

  const importLayer = (file: File): void => {
    void runAction('import-layer', async () => {
      if (state === null) return
      const layerId = await importLayerFromFile(file, state, (layer) => store.addLayer(layer))
      if (layerId === null) return
      setSelectedLayerIds([layerId])
      await commitDraft()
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
  const emptyStageState = (
    <Live2DStageState
      state="empty"
      icon={<FileImage />}
      title="载入图层文档"
      description="仅接受已保存的图层文档"
      action={
        <Button asChild variant="primary">
          <Link to={layersHref}>选择图层文档</Link>
        </Button>
      }
      testId="psd-page"
    />
  )
  const invalidStageState = (
    <Live2DStageState
      state="invalid"
      icon={<FileX />}
      title="重新载入图层"
      description="文档校验未通过，原图层未改动"
      action={
        <Button
          variant="primary"
          onClick={() => {
            void documentQuery.refetch()
          }}
        >
          重新载入
        </Button>
      }
      testId="psd-page"
    />
  )

  if (documentId.length === 0) {
    return emptyStageState
  }

  if (documentQuery.isPending) return <StudioLoading label="正在打开图层…" />
  if (documentQuery.isError) return invalidStageState

  if (layerDocument.status === 'empty' || layerDocument.status === 'missing') {
    return emptyStageState
  }

  if (layerDocument.status === 'invalid' || state === null) return invalidStageState

  const readyDocument = layerDocument.document
  const selectionSummaryValue = selectionSummary(selection)
  const selectionDocBounds = selectionDocumentBounds(selection, selectionSummaryValue.bounds, selectionLayer)
  const candidateOperations =
    effectiveCandidate === null ? null : candidateOperationsPreview(state, effectiveCandidate)
  const candidateState =
    effectiveCandidate === null
      ? null
      : candidateOperations !== null
        ? candidateOperations.state
        : readLayerDocumentState(effectiveCandidate.candidateState)
  const candidateActiveLayerStateId = candidateOperations?.activeLayerStateId ?? null
  const candidateReview =
    effectiveCandidate === null ? null : layerCandidateReview(effectiveCandidate, readyDocument)
  const acceptDisabled =
    actionBusy ||
    store.dirty ||
    candidateReview === null ||
    candidateReview.blocked ||
    candidateReview.stale ||
    effectiveCandidate?.status !== 'preview_ready'
  const modeOptions = psdViewModes(effectiveCandidate !== null)
  const pageState = store.dirty ? 'dirty' : 'clean'
  const confirmedStates = state.layerStates ?? []
  const candidateEntries = (layerCandidatesQuery.data ?? []).flatMap((candidate) => {
    const info = layerStateCandidateInfo(candidate)
    if (info === null) return []
    if (info.status === 'accepted' || info.status === 'rejected' || info.status === 'failed') return []
    return [{ candidate, info }]
  })
  const pendingStateEntries = candidateEntries.filter(
    ({ info }) =>
      info.kind === 'add_layer_state' &&
      !confirmedStates.some((definition) => definition.id === info.resultId)
  )
  const pendingLayerEntries = candidateEntries.filter(({ info }) => info.kind === 'add_layer')
  const selectStateOption = (stateId: string | null, pending?: PendingStateEntry): void => {
    if (pending !== undefined) {
      if (pending.info.status !== 'preview_ready') return
      setSelectedStateId(pending.info.resultId)
      setPreviewCandidate(pending.candidate)
      setActiveCandidate(null)
      setViewMode('candidate')
      return
    }
    setSelectedStateId(stateId)
    setPreviewCandidate(null)
    setActiveCandidate(null)
    setViewMode('current')
  }
  const selectPendingLayer = (candidate: Live2DEditRunDto): void => {
    setPreviewCandidate(candidate)
    setActiveCandidate(null)
    setViewMode('candidate')
  }
  const stateButtonActive = (stateId: string | null): boolean =>
    viewMode === 'current' ? selectedStateId === stateId : selectedStateId === stateId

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
          activeLayerStateId={selectedStateId}
          visibilityOverrides={previewVisibility}
          busy={actionBusy}
          onToggleSelect={toggleLayerSelection}
          onToggleVisibility={togglePreviewVisibility}
          onToggleLock={(layerId, locked) => layerAction(() => store.setLocked(layerId, locked))}
          onReorder={(layerId, toIndex) => layerAction(() => store.reorderLayer(layerId, toIndex))}
          onRemoveLayer={(layerId) => layerAction(() => store.removeLayer(layerId))}
          onImportLayer={importLayer}
          onReplacePixels={replacePixels}
        />
      }
      inspector={
        <LayerAssistant
          document={readyDocument}
          state={state}
          selectedLayerIds={selectedLayerIds}
          selection={selection}
          cutPath={cutPath}
          dirty={store.dirty}
          busy={actionBusy}
          onAcceptCandidate={acceptCandidate}
          onRejectCandidate={rejectCandidate}
          onActiveCandidateChange={handleActiveCandidateChange}
          onClearSelection={() => applySelection(null)}
          onRemoveLayerSelection={toggleLayerSelection}
          onClearCutPath={clearCutPath}
          onPreviewLayers={applyPreviewLayerGroup}
        />
      }
      actionBar={
        <ActionBar busy={actionBusy} testId="psd-action-bar">
          {effectiveCandidate === null ? (
            <>
              <Button
                variant="secondary"
                disabled={!canUndo || actionBusy}
                onClick={() => historyAction('undo')}
              >
                撤销一步
              </Button>
              <Button
                variant="secondary"
                disabled={!canRedo || actionBusy}
                onClick={() => historyAction('redo')}
              >
                重做一步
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
                  disabled={actionBusy || effectiveCandidate.status === 'failed'}
                  onClick={() => rejectCandidate(effectiveCandidate.id)}
                >
                  丢弃
                </Button>
              )}
              <Button
                variant="primary"
                data-testid="psd-action-accept"
                disabled={acceptDisabled}
                onClick={() => acceptCandidate(effectiveCandidate.id)}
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
            canCutLine={cutPathBounds !== null}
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
          {pendingLayerEntries.length === 0 ? null : (
            <div className={styles.pendingLayerBar} data-testid="pending-layer-candidates">
              {pendingLayerEntries.map(({ candidate, info }) => {
                const failed = info.status !== 'preview_ready'
                const review = layerCandidateReview(candidate, readyDocument)
                return (
                  <div
                    key={candidate.id}
                    className={styles.pendingLayerItem}
                    data-failed={failed ? 'true' : 'false'}
                  >
                    <Button
                      size="sm"
                      variant="quiet"
                      className={styles.layerStateButton!}
                      disabled={failed}
                      title={info.failureReason ?? undefined}
                      onClick={() => selectPendingLayer(candidate)}
                    >
                      <span className={styles.pendingStateDot} aria-hidden="true" />
                      补层：{info.label}
                    </Button>
                    {failed ? (
                      <span className={styles.muted}>{info.failureReason ?? '不可用'}</span>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={
                            actionBusy ||
                            store.dirty ||
                            candidate.status !== 'preview_ready' ||
                            review.blocked ||
                            review.stale
                          }
                          onClick={() => acceptCandidate(candidate.id)}
                        >
                          接受
                        </Button>
                        <Button
                          size="sm"
                          variant="quiet"
                          disabled={actionBusy}
                          onClick={() => rejectCandidate(candidate.id)}
                        >
                          拒绝
                        </Button>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          <div className={styles.canvasFrame} data-testid="psd-canvas-frame">
            {viewMode === 'current' ? (
              <PsdCanvas
                state={state}
                activeLayerId={activeLayerId}
                activeLayerStateId={selectedStateId}
                visibilityOverrides={previewVisibility}
                selectedLayerIds={selectedLayerIds}
                selection={selection}
                selectionPreview={selectionPreview}
                tool={tool}
                tolerance={tolerance}
                contiguous={contiguous}
                cutPath={cutPath}
                cutPathFrontMask={cutPathOverlayMask}
                cutPathBounds={tool === 'line' ? cutPathBounds : null}
                awaitingCutPathFront={cutPath !== null && cutPath.frontPoint === null}
                onCutPathPoints={handleCutPathPoints}
                onCutPathFrontPick={handleCutPathFrontPick}
                onMaskResult={mergeMask}
                onNudgeSelection={nudgeSelection}
                onCommitSelectionMove={commitSelectionMove}
                onCancel={cancelSelectionMove}
              />
            ) : viewMode === 'candidate' && effectiveCandidate !== null && candidateState !== null ? (
              <PsdCanvas
                state={candidateState}
                activeLayerId={null}
                activeLayerStateId={candidateActiveLayerStateId}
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
            <LayerStateSwitch
              confirmedStates={confirmedStates}
              pendingStateEntries={pendingStateEntries}
              selectedStateId={selectedStateId}
              onSelect={selectStateOption}
            />
          </div>
          <footer className={styles.selectionStatus} data-testid="psd-selection-status">
            <span className={styles.selectionStatusText}>
              {selection === null ? (
                <span className={styles.selectionBadge} data-testid="psd-selection-state" data-active="false">
                  未建立选区
                </span>
              ) : null}
              {cutPath !== null ? (
                <span data-testid="psd-cut-path-status">
                  切分线 {cutPath.frontPoint === null ? '待选前片' : '前片已选'}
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
                {cutPath !== null ? (
                  <Button size="sm" variant="quiet" onClick={clearCutPath}>
                    清除切分线
                  </Button>
                ) : null}
              </span>
            ) : null}
          </footer>
        </div>
      </div>
    </WorkbenchLayout>
  )
}
