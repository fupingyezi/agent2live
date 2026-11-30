import React from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ActionBar,
  Button,
  ImageFrame,
  InlineNotice,
  StatusPill,
  Thumbnail,
  WorkbenchLayout,
  useNotification,
  type StatusTone
} from '@agent2live/design-system'
import type { Live2DLayerDocumentState } from '@agent2live/contracts'
import { uploadAsset } from '@studio/api'
import { StudioError, StudioLoading } from '@studio/components'
import { useAssetUrl } from '@studio/hooks'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Redo2, Undo2 } from 'lucide-react'
import { StageGateStrip, StageInfoBar } from '../../components'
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
  undoLive2DDocument
} from '../../api/mutations'
import { getLive2DDocument, listLive2DDocuments, listLive2DOperations } from '../../api/queries'
import type { Live2DDocumentDto, Live2DEditOperationDto, Live2DEditRunDto } from '../../api/types'
import { live2dHref } from '../../view-state'
import {
  formatPixelCount,
  layerCandidateDiff,
  layerCandidateDiffCounts,
  layerCandidateReview,
  layerSelectionOrigin,
  layerSizeOf,
  manualLayerId,
  pngDimensions,
  psdGateItems,
  psdGateSummaryLabel,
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

interface DiffImageProps {
  assetId: string | null
  label: string
}

interface PsdDiffViewProps {
  candidate: Live2DEditRunDto
  base: Live2DLayerDocumentState
}

const CHANGE_LABELS = {
  added: '新增',
  removed: '删除',
  modified: '修改'
} as const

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

function boundLabel(left: number, top: number, right: number, bottom: number): string {
  return `${String(left)},${String(top)}–${String(right)},${String(bottom)}`
}

const DiffImage: React.FC<DiffImageProps> = ({ assetId, label }) => {
  const { url } = useAssetUrl(assetId)
  return (
    <figure className={styles.preview}>
      <ImageFrame className={styles.diffFrame}>
        {url !== null ? <Thumbnail src={url} alt={label} /> : <span className={styles.muted}>无预览</span>}
      </ImageFrame>
      <figcaption className={styles.caption}>{label}</figcaption>
    </figure>
  )
}

/** 差异视图用候选冻结的前后证据做双栏对照；统计按图层包围盒估算，不伪造像素噪声。 */
const PsdDiffView: React.FC<PsdDiffViewProps> = ({ candidate, base }) => {
  const candidateState = readLayerDocumentState(candidate.candidateState)
  const changes = layerCandidateDiff(base, candidateState).changes
  const counts = layerCandidateDiffCounts(base, candidateState)
  const bbox =
    counts.bbox === null
      ? '变化 bbox —'
      : `变化 bbox ${boundLabel(counts.bbox.left, counts.bbox.top, counts.bbox.right, counts.bbox.bottom)}`

  return (
    <section className={styles.diffView} aria-label="差异预览" data-testid="psd-diff-view">
      <div className={styles.diffStage}>
        <span className={styles.selectionChip}>{bbox}</span>
        <div className={styles.comparison}>
          <DiffImage assetId={candidate.beforeAssetIds[0] ?? null} label="修改前" />
          <DiffImage assetId={candidate.afterAssetIds[0] ?? null} label="修改后" />
        </div>
      </div>
      <p className={styles.diffSummary} data-testid="psd-diff-summary">
        差异 新增 {String(counts.addedPixels)} px 删除 {String(counts.removedPixels)} px 修改{' '}
        {String(counts.modifiedPixels)} px
      </p>
      {changes.length > 0 ? (
        <ul className={styles.diffChangeList} aria-label="图层差异">
          {changes.map((change) => (
            <li key={`${change.kind}:${change.layerId}`}>
              {change.name}（{CHANGE_LABELS[change.kind]}）
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted}>没有可展示的图层差异。</p>
      )}
      <p className={styles.muted}>统计按图层包围盒估算。</p>
    </section>
  )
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
  const title = empty ? '图层文档为空' : '图层文档不可用'
  const description = empty
    ? '当前版本还没有可编辑的图层文档，回到图层工作台重新采用候选。'
    : '图层文档内容无法读取，回到图层工作台重新采用候选。'
  const statusLabel = empty ? '图层文档为空' : '图层文档不可用'
  const modes = psdViewModes(false)
  const gates = [
    {
      id: 'layer-document',
      label: '图层文档',
      status: empty ? ('pending' as const) : ('blocked' as const)
    }
  ]
  const gateSummary = empty ? '本页验收 0 通过 0 提示' : '本页验收 0 通过 1 阻塞'

  return (
    <WorkbenchLayout
      layout="cards"
      contextSize={240}
      inspectorSize="var(--live2d-inspector-size, 384px)"
      topbar={
        <div className={styles.stageChrome}>
          <StageInfoBar
            as="div"
            variant="facts"
            title="图层文档"
            metadata={[
              { label: '最近编辑', value: '0 步' },
              { label: '画布', value: '—' },
              { label: '缩放', value: '100%' }
            ]}
            actions={
              <>
                <Button size="icon" variant="quiet" aria-label="撤销" data-testid="document-undo" disabled>
                  <Undo2 size={16} aria-hidden="true" />
                </Button>
                <Button size="icon" variant="quiet" aria-label="重做" data-testid="document-redo" disabled>
                  <Redo2 size={16} aria-hidden="true" />
                </Button>
                <StatusPill label={statusLabel} tone={empty ? 'warning' : 'danger'} />
                <div className={styles.modeSwitch} role="group" aria-label="画布视图">
                  {modes.map((option) => (
                    <Button
                      key={option.id}
                      size="sm"
                      variant="quiet"
                      aria-pressed={option.id === 'current'}
                      data-testid={`psd-mode-${option.id}`}
                      disabled
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
                <Button size="sm" variant="quiet" disabled title="当前阶段暂不支持导出 PSD">
                  导出 PSD
                </Button>
              </>
            }
          />
          <StageGateStrip items={gates} summary={gateSummary} compact />
        </div>
      }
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
          <p className={styles.muted}>{empty ? '还没有图层文档。' : '图层文档不可读，无法加载图层。'}</p>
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
            <span className={styles.badge}>上下文 0 项</span>
          </header>
          <InlineNotice tone="warning">先恢复图层文档，图层助手暂不可用。</InlineNotice>
        </section>
      }
      actionBar={
        <ActionBar
          status={<span data-testid="psd-action-status">{statusLabel}</span>}
          testId="psd-action-bar"
        >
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
  const queryClient = useQueryClient()
  const store = usePsdStore()
  const { notify } = useNotification()
  const [tool, setTool] = React.useState<SelectionTool>('wand')
  const [booleanOp, setBooleanOp] = React.useState<MaskBooleanOperation>('replace')
  const [tolerance, setTolerance] = React.useState(24)
  const [contiguous, setContiguous] = React.useState(true)
  const [activeLayerId, setActiveLayerId] = React.useState<string | null>(null)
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
  const activeLayer = state?.items.find((item) => item.id === activeLayerId) ?? null

  React.useEffect(() => {
    if (state === null) return
    setActiveLayerId((current) => {
      if (current !== null && state.items.some((item) => item.id === current)) return current
      return state.items[state.items.length - 1]?.id ?? null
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
              ? '采用 AI 候选失败'
              : action === 'reject'
                ? '拒绝 AI 候选失败'
                : '图层操作失败',
        message: failureText(error)
      })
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
      notify({ tone: 'danger', title: '图层操作失败', message: failureText(error) })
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
    return <PsdUnavailableWorkbench kind="empty" layersHref={layersHref} />
  }

  if (documentQuery.isPending) return <StudioLoading label="正在打开图层文档…" />
  if (documentQuery.isError) {
    return (
      <PsdUnavailableWorkbench
        kind="invalid"
        layersHref={layersHref}
        message={`图层文档读取失败：${failureText(documentQuery.error)}`}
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
    selectionSummaryValue.bounds === null || activeLayer === null
      ? null
      : {
          left: activeLayer.bbox[0] + selectionSummaryValue.bounds.left,
          top: activeLayer.bbox[1] + selectionSummaryValue.bounds.top,
          right: activeLayer.bbox[0] + selectionSummaryValue.bounds.right,
          bottom: activeLayer.bbox[1] + selectionSummaryValue.bounds.bottom
        }
  const candidateState =
    activeCandidate === null ? null : readLayerDocumentState(activeCandidate.candidateState)
  const candidateReview =
    activeCandidate === null ? null : layerCandidateReview(activeCandidate, document, state)
  const candidateChanges =
    activeCandidate === null ? 0 : layerCandidateDiff(state, candidateState).changes.length
  const candidateCounts = activeCandidate === null ? null : layerCandidateDiffCounts(state, candidateState)
  const gateItems = psdGateItems(state, selection, store.dirty, activeCandidate)
  const gateLabel = psdGateSummaryLabel(gateItems)
  const documentPill: { label: string; tone: StatusTone } = store.dirty
    ? { label: '图层文档有未保存修改', tone: 'warning' }
    : { label: '图层文档已保存', tone: 'success' }
  const candidatePill =
    activeCandidate === null
      ? null
      : activeCandidate.status === 'stale'
        ? { label: 'AI 候选已过期', tone: 'warning' as StatusTone }
        : candidateReview?.blocked === true
          ? { label: 'AI 候选被校验阻断', tone: 'danger' as StatusTone }
          : activeCandidate.status === 'preview_ready'
            ? { label: 'AI 候选待接受', tone: 'accent' as StatusTone }
            : activeCandidate.status === 'accepted'
              ? { label: 'AI 候选已采用', tone: 'success' as StatusTone }
              : activeCandidate.status === 'rejected'
                ? { label: 'AI 候选已拒绝', tone: 'neutral' as StatusTone }
                : { label: 'AI 候选生成失败', tone: 'danger' as StatusTone }
  const acceptDisabled =
    actionBusy ||
    store.dirty ||
    candidateReview === null ||
    candidateReview.blocked ||
    candidateReview.stale ||
    activeCandidate?.status !== 'preview_ready'
  const actionStatus =
    viewMode === 'diff' && activeCandidate !== null && candidateCounts !== null
      ? `差异视图 新增 ${String(candidateCounts.addedPixels)} px 删除 ${String(
          candidateCounts.removedPixels
        )} px 修改 ${String(candidateCounts.modifiedPixels)} px`
      : activeCandidate !== null && candidateReview !== null
        ? candidateReview.stale
          ? 'AI 候选已过期 重新生成候选后才能接受'
          : candidateReview.blocked
            ? candidateReview.outOfTargetChanges.length > 0
              ? 'AI 候选被校验阻断 越界改动没有写入图层文档'
              : `AI 候选被校验阻断 ${candidateReview.blockReason ?? '候选未通过校验'}`
            : `AI 候选待接受 改动 ${String(candidateChanges)} 处 接受后写进同一条撤销链`
        : `最近编辑 ${String(operations.length)} 步 ${store.dirty ? '图层文档有未保存修改' : '图层文档已保存'} 图层 ${String(
            state.items.length
          )}${selection === null ? '' : ` 选区 ${formatPixelCount(selectionSummaryValue.pixels)} px`}`
  const modeOptions = psdViewModes(activeCandidate !== null)
  const pageState = store.dirty ? 'dirty' : 'clean'

  return (
    <WorkbenchLayout
      layout="cards"
      contextSize={240}
      inspectorSize="var(--live2d-inspector-size, 384px)"
      topbar={
        <div className={styles.stageChrome}>
          <StageInfoBar
            as="div"
            variant="facts"
            title="图层文档"
            metadata={[
              { label: '最近编辑', value: `${String(operations.length)} 步` },
              { label: '画布', value: `${String(state.width)} × ${String(state.height)}` },
              { label: '缩放', value: '100%' }
            ]}
            actions={
              <>
                <Button
                  size="icon"
                  variant="quiet"
                  aria-label="撤销"
                  data-testid="document-undo"
                  disabled={!canUndo}
                  onClick={undo}
                >
                  <Undo2 size={16} aria-hidden="true" />
                </Button>
                <Button
                  size="icon"
                  variant="quiet"
                  aria-label="重做"
                  data-testid="document-redo"
                  disabled={!canRedo}
                  onClick={redo}
                >
                  <Redo2 size={16} aria-hidden="true" />
                </Button>
                <span data-testid="psd-candidate-status">
                  <StatusPill
                    label={candidatePill?.label ?? documentPill.label}
                    tone={candidatePill?.tone ?? documentPill.tone}
                  />
                </span>
                <div className={styles.modeSwitch} role="group" aria-label="画布视图">
                  {modeOptions.map((option) => (
                    <Button
                      key={option.id}
                      size="sm"
                      variant={viewMode === option.id ? 'secondary' : 'quiet'}
                      aria-pressed={viewMode === option.id}
                      data-testid={`psd-mode-${option.id}`}
                      disabled={option.disabled}
                      onClick={() => setViewMode(option.id)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
                <Button size="sm" variant="quiet" disabled title="当前阶段暂不支持导出 PSD">
                  导出 PSD
                </Button>
              </>
            }
          />
          <StageGateStrip items={gateItems} summary={gateLabel} compact />
        </div>
      }
      context={
        <LayerTree
          state={state}
          activeLayerId={activeLayerId}
          busy={actionBusy}
          onSelect={setActiveLayerId}
          onRename={(layerId, name) => layerAction(() => store.renameLayer(layerId, name))}
          onToggleVisibility={(layerId, visible) => layerAction(() => store.setVisibility(layerId, visible))}
          onToggleLock={(layerId, locked) => layerAction(() => store.setLocked(layerId, locked))}
          onOpacityChange={(layerId, opacity) => layerAction(() => store.setOpacity(layerId, opacity))}
          onReorder={(layerId, toIndex) => layerAction(() => store.reorderLayer(layerId, toIndex))}
          onRemove={(layerId) => layerAction(() => store.removeLayer(layerId))}
          onAddLayer={addLayer}
          onReplacePixels={replacePixels}
        />
      }
      inspector={
        <LayerAssistant
          document={document}
          state={state}
          activeLayerId={activeLayerId}
          selection={selection}
          dirty={store.dirty}
          busy={actionBusy}
          onPreviewCandidate={handlePreviewCandidate}
          onAcceptCandidate={acceptCandidate}
          onRejectCandidate={rejectCandidate}
          onActiveCandidateChange={handleActiveCandidateChange}
          onClearSelection={() => applySelection(null)}
        />
      }
      actionBar={
        <ActionBar
          busy={actionBusy}
          status={<span data-testid="psd-action-status">{actionStatus}</span>}
          testId="psd-action-bar"
        >
          {activeCandidate === null ? (
            <>
              <Button asChild variant="quiet">
                <Link to={layersHref}>返回图层</Link>
              </Button>
              <Button variant="secondary" disabled={!canUndo || actionBusy} onClick={undo}>
                撤销一步
              </Button>
              <Button variant="primary" disabled={!store.dirty || actionBusy} onClick={commit}>
                提交修改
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
                  丢弃候选
                </Button>
              )}
              {store.dirty ? (
                <Button variant="secondary" disabled={actionBusy} onClick={commit}>
                  提交修改
                </Button>
              ) : null}
              <Button
                variant="primary"
                data-testid="psd-action-accept"
                disabled={acceptDisabled}
                onClick={() => acceptCandidate(activeCandidate.id)}
              >
                接受候选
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
              ariaLabel="AI 候选预览"
              testId="psd-candidate-canvas"
              onMaskResult={() => undefined}
              onNudgeSelection={() => undefined}
              onCommitSelectionMove={() => undefined}
              onCancel={() => undefined}
            />
          ) : viewMode === 'diff' && activeCandidate !== null ? (
            <PsdDiffView candidate={activeCandidate} base={state} />
          ) : (
            <InlineNotice tone="warning">候选内容无法读取，无法生成预览。</InlineNotice>
          )}
          <footer className={styles.selectionStatus} data-testid="psd-selection-status">
            <span className={styles.selectionStatusText}>
              {viewMode === 'diff' && candidateCounts !== null ? (
                <>
                  <span>差异 新增 {String(candidateCounts.addedPixels)} px</span>
                  <span>删除 {String(candidateCounts.removedPixels)} px</span>
                  <span>修改 {String(candidateCounts.modifiedPixels)} px</span>
                  <span>按包围盒估算</span>
                </>
              ) : (
                <>
                  <span
                    className={styles.selectionBadge}
                    data-testid="psd-selection-state"
                    data-active={selection !== null ? 'true' : 'false'}
                  >
                    {selection !== null ? '已建立选区' : '未建立选区'}
                  </span>
                  {selection !== null ? (
                    <>
                      <span>选区 {formatPixelCount(selectionSummaryValue.pixels)} px</span>
                      {selectionDocBounds !== null ? (
                        <span>
                          bbox{' '}
                          {boundLabel(
                            selectionDocBounds.left,
                            selectionDocBounds.top,
                            selectionDocBounds.right,
                            selectionDocBounds.bottom
                          )}
                        </span>
                      ) : null}
                      <span>羽化 0</span>
                      <span>抗锯齿关</span>
                    </>
                  ) : null}
                </>
              )}
            </span>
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
                {selection !== null ? (
                  <>
                    <Button
                      size="icon"
                      variant="quiet"
                      aria-label="选区左移"
                      onClick={() => nudgeSelection(-1, 0)}
                    >
                      <ArrowLeft size={16} aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon"
                      variant="quiet"
                      aria-label="选区右移"
                      onClick={() => nudgeSelection(1, 0)}
                    >
                      <ArrowRight size={16} aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon"
                      variant="quiet"
                      aria-label="选区上移"
                      onClick={() => nudgeSelection(0, -1)}
                    >
                      <ArrowUp size={16} aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon"
                      variant="quiet"
                      aria-label="选区下移"
                      onClick={() => nudgeSelection(0, 1)}
                    >
                      <ArrowDown size={16} aria-hidden="true" />
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={selectionPreview === null}
                      onClick={commitSelectionMove}
                    >
                      应用选区移动
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={selectionPreview === null}
                      onClick={cancelSelectionMove}
                    >
                      取消选区移动
                    </Button>
                  </>
                ) : null}
              </span>
            ) : null}
            <span className={styles.selectionStatusText}>
              <span>当前层 {activeLayer?.name ?? '—'}</span>
              {viewMode !== 'current' ? (
                <span>{modeOptions.find((option) => option.id === viewMode)?.label}</span>
              ) : null}
            </span>
          </footer>
        </div>
      </div>
    </WorkbenchLayout>
  )
}
