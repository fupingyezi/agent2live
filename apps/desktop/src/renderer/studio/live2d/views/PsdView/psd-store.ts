import { create } from 'zustand'
import {
  applyLayerOperations,
  LAYER_OPERATION_BATCH_LIMIT,
  type LayerOperation,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'

/** 服务端文档快照；rowVersion 是条件写依据，state 已通过图层文档 schema 校验。 */
export interface PsdDocumentSnapshot {
  id: string
  rowVersion: number
  contentHash: string | null
  state: Live2DLayerDocumentState
}

export interface PsdBatchInput {
  documentId: string
  rowVersion: number
  /** 合并本地操作后的完整文档状态，服务端以整份状态条件写入。 */
  state: Live2DLayerDocumentState
  /** 合并后的操作序列，用于记录本次提交包含的声明式改动。 */
  operations: LayerOperation[]
}

export interface PsdHistoryInput {
  documentId: string
  rowVersion: number
}

export type PsdSubmitBatch = (input: PsdBatchInput) => Promise<PsdDocumentSnapshot>

export type PsdHistoryAction = (input: PsdHistoryInput) => Promise<PsdDocumentSnapshot>

export interface PsdStoreCallbacks {
  submitBatch: PsdSubmitBatch
  undo: PsdHistoryAction
  redo: PsdHistoryAction
}

/** 选区使用文档坐标；layerId 只保留给旧调用，新的画布选区以 null 表示跨图层文档空间。 */
export interface PsdSelection {
  layerId: string | null
  width: number
  height: number
  mask: Uint8Array
}

export interface ReplaceLayerPixelsInput {
  assetId: string
  width: number
  height: number
}

export interface PsdStoreState {
  documentId: string | null
  rowVersion: number | null
  contentHash: string | null
  /** 服务端已确认的图层文档，撤销/重做和提交都以它为基准。 */
  committed: Live2DLayerDocumentState | null
  /** 画布显示的本地文档，包含尚未提交的操作。 */
  draft: Live2DLayerDocumentState | null
  /** 按图层与操作类型合并后的待提交操作。 */
  pending: LayerOperation[]
  selection: PsdSelection | null
  /** 指针拖动中的选区平移，只影响显示。 */
  selectionPreview: PsdSelection | null
  dirty: boolean
  busy: boolean
  callbacks: PsdStoreCallbacks | null
  hydrate(snapshot: PsdDocumentSnapshot | null): void
  reset(): void
  setCallbacks(callbacks: PsdStoreCallbacks | null): void
  renameLayer(layerId: string, name: string): void
  setVisibility(layerId: string, visible: boolean): void
  setLocked(layerId: string, locked: boolean): void
  setOpacity(layerId: string, opacity: number): void
  reorderLayer(layerId: string, toIndex: number): void
  removeLayer(layerId: string): void
  addLayer(layer: Live2DLayerDocumentItem): void
  replaceLayerPixels(layerId: string, input: ReplaceLayerPixelsInput): void
  setSelection(selection: PsdSelection | null): void
  moveSelection(deltaX: number, deltaY: number): void
  finishSelectionMove(): void
  cancelSelectionMove(): void
  commitBatch(): Promise<boolean>
  undo(): Promise<boolean>
  redo(): Promise<boolean>
}

function layerSize(layer: Live2DLayerDocumentItem): { width: number; height: number } {
  return { width: layer.bbox[2] - layer.bbox[0], height: layer.bbox[3] - layer.bbox[1] }
}

function bboxEqual(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function itemEqual(left: Live2DLayerDocumentItem, right: Live2DLayerDocumentItem): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.role === right.role &&
    left.visible === right.visible &&
    left.opacity === right.opacity &&
    left.blendMode === right.blendMode &&
    left.previewAssetId === right.previewAssetId &&
    left.locked === right.locked &&
    left.pixelAssetId === right.pixelAssetId &&
    left.selectionMaskAssetId === right.selectionMaskAssetId &&
    bboxEqual(left.bbox, right.bbox)
  )
}

/** 操作应用后整体值相等即视为无实际变化，避免把重复点击写成历史。 */
function itemsEqual(
  left: readonly Live2DLayerDocumentItem[],
  right: readonly Live2DLayerDocumentItem[]
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const candidate = right[index]
      return candidate !== undefined && itemEqual(item, candidate)
    })
  )
}

function operationKey(operation: LayerOperation): string {
  if (operation.type === 'add_layer') return `add_layer:${operation.layer.id}`
  if (operation.type === 'add_layer_state') return `add_layer_state:${operation.state.id}`
  return `${operation.type}:${operation.layerId}`
}

/**
 * 同一图层同一属性的连续修改保留最后一个值，一次拖动只留下一个操作。
 * 重排的 toIndex 指向提交该操作时的图层顺序，只有位于队尾时才能被后续重排替换；
 * 一旦中间插入其它图层改动，提前折叠会把旧索引套到不同顺序上，必须保留原序列。
 */
function withCoalescedOperation(
  pending: readonly LayerOperation[],
  operation: LayerOperation
): LayerOperation[] {
  const key = operationKey(operation)
  const index = pending.findIndex((candidate) => operationKey(candidate) === key)
  if (index === -1) return [...pending, operation]
  if (operation.type === 'reorder_layer' && index !== pending.length - 1) {
    return [...pending, operation]
  }
  const next = [...pending]
  next[index] = operation
  return next
}

function reconcileSelection(
  selection: PsdSelection | null,
  state: Live2DLayerDocumentState | null
): PsdSelection | null {
  if (selection === null || state === null) return null
  if (selection.layerId === null) {
    if (selection.width !== state.width || selection.height !== state.height) return null
    if (selection.mask.length !== state.width * state.height) return null
    return selection
  }
  const layer = state.items.find((item) => item.id === selection.layerId)
  if (layer === undefined) return null
  const { width, height } = layerSize(layer)
  if (selection.width !== width || selection.height !== height) return null
  if (selection.mask.length !== width * height) return null
  return selection
}

function translateSelection(selection: PsdSelection, deltaX: number, deltaY: number): PsdSelection {
  const shiftX = Number.isFinite(deltaX) ? Math.round(deltaX) : 0
  const shiftY = Number.isFinite(deltaY) ? Math.round(deltaY) : 0
  const mask = new Uint8Array(selection.mask.length)
  for (let row = 0; row < selection.height; row += 1) {
    const targetRow = row + shiftY
    if (targetRow < 0 || targetRow >= selection.height) continue
    for (let column = 0; column < selection.width; column += 1) {
      if ((selection.mask[row * selection.width + column] ?? 0) === 0) continue
      const targetColumn = column + shiftX
      if (targetColumn < 0 || targetColumn >= selection.width) continue
      mask[targetRow * selection.width + targetColumn] = 1
    }
  }
  return { layerId: selection.layerId, width: selection.width, height: selection.height, mask }
}

function assertSelection(state: Live2DLayerDocumentState, selection: PsdSelection): void {
  if (selection.mask.length !== selection.width * selection.height) {
    throw new Error('selection mask length does not match its dimensions')
  }
  if (selection.layerId === null) {
    if (selection.width !== state.width || selection.height !== state.height) {
      throw new Error('document selection mask must match the canvas size')
    }
    return
  }
  const layer = state.items.find((item) => item.id === selection.layerId)
  if (layer === undefined) {
    throw new Error(`selection layer is not in the document: ${selection.layerId}`)
  }
  const { width, height } = layerSize(layer)
  if (selection.width !== width || selection.height !== height) {
    throw new Error('selection mask must match the layer size')
  }
}

export const usePsdStore = create<PsdStoreState>((set, get) => {
  const adoptSnapshot = (snapshot: PsdDocumentSnapshot): void => {
    set((current) => ({
      documentId: snapshot.id,
      rowVersion: snapshot.rowVersion,
      contentHash: snapshot.contentHash,
      committed: snapshot.state,
      draft: snapshot.state,
      pending: [],
      selection: reconcileSelection(current.selection, snapshot.state),
      selectionPreview: null,
      dirty: false,
      busy: false
    }))
  }

  /** 用户编辑走 'user' 语义，锁定只约束 AI；对象不可变，未变化的图层保持引用。 */
  const mutate = (operation: LayerOperation): void => {
    const current = get()
    if (current.busy) throw new Error('layer document is busy')
    if (current.draft === null || current.committed === null) {
      throw new Error('layer document is not loaded')
    }
    const nextState = applyLayerOperations(current.draft, [operation], { actor: 'user' })
    if (itemsEqual(current.draft.items, nextState.items)) return

    const nextPending = withCoalescedOperation(current.pending, operation)
    if (nextPending.length > LAYER_OPERATION_BATCH_LIMIT) {
      throw new Error(
        `pending layer operations exceed the ${String(LAYER_OPERATION_BATCH_LIMIT)}-operation batch limit`
      )
    }
    const reverted = itemsEqual(current.committed.items, nextState.items)
    const pending = reverted ? [] : nextPending
    set({
      draft: nextState,
      pending,
      dirty: pending.length > 0,
      selection: reconcileSelection(current.selection, nextState),
      selectionPreview: null
    })
  }

  const runHistory = async (action: 'undo' | 'redo'): Promise<boolean> => {
    const current = get()
    if (current.busy || current.documentId === null || current.rowVersion === null) return false
    if (current.dirty) return false
    const callbacks = current.callbacks
    if (callbacks === null) throw new Error('psd store callbacks are not configured')
    set({ busy: true })
    try {
      const snapshot = await callbacks[action]({
        documentId: current.documentId,
        rowVersion: current.rowVersion
      })
      adoptSnapshot(snapshot)
      return true
    } catch (error) {
      set({ busy: false })
      throw error
    }
  }

  return {
    documentId: null,
    rowVersion: null,
    contentHash: null,
    committed: null,
    draft: null,
    pending: [],
    selection: null,
    selectionPreview: null,
    dirty: false,
    busy: false,
    callbacks: null,

    hydrate(snapshot) {
      const current = get()
      if (current.busy) return
      if (snapshot === null) {
        set({
          documentId: null,
          rowVersion: null,
          contentHash: null,
          committed: null,
          draft: null,
          pending: [],
          selection: null,
          selectionPreview: null,
          dirty: false
        })
        return
      }
      if (current.dirty && snapshot.id === current.documentId) return
      const documentChanged = snapshot.id !== current.documentId
      set({
        documentId: snapshot.id,
        rowVersion: snapshot.rowVersion,
        contentHash: snapshot.contentHash,
        committed: snapshot.state,
        draft: snapshot.state,
        pending: [],
        selection: documentChanged ? null : reconcileSelection(current.selection, snapshot.state),
        selectionPreview: null,
        dirty: false,
        busy: false
      })
    },

    reset() {
      set({
        documentId: null,
        rowVersion: null,
        contentHash: null,
        committed: null,
        draft: null,
        pending: [],
        selection: null,
        selectionPreview: null,
        dirty: false,
        busy: false,
        callbacks: null
      })
    },

    setCallbacks(callbacks) {
      set({ callbacks })
    },

    renameLayer(layerId, name) {
      mutate({ type: 'rename_layer', layerId, name })
    },

    setVisibility(layerId, visible) {
      mutate({ type: 'set_visibility', layerId, visible })
    },

    setLocked(layerId, locked) {
      mutate({ type: 'set_locked', layerId, locked })
    },

    setOpacity(layerId, opacity) {
      mutate({ type: 'set_opacity', layerId, opacity })
    },

    reorderLayer(layerId, toIndex) {
      mutate({ type: 'reorder_layer', layerId, toIndex })
    },

    removeLayer(layerId) {
      mutate({ type: 'remove_layer', layerId })
    },

    addLayer(layer) {
      mutate({ type: 'add_layer', layer })
    },

    replaceLayerPixels(layerId, input) {
      // 像素与缩略图共用同一个新资产：画布与图层列表都立刻反映替换结果。
      mutate({
        type: 'replace_layer_pixels',
        layerId,
        assetId: input.assetId,
        previewAssetId: input.assetId,
        width: input.width,
        height: input.height
      })
    },

    setSelection(selection) {
      if (selection === null) {
        set({ selection: null, selectionPreview: null })
        return
      }
      const draft = get().draft
      if (draft === null) throw new Error('layer document is not loaded')
      assertSelection(draft, selection)
      set({
        selection: {
          layerId: selection.layerId,
          width: selection.width,
          height: selection.height,
          mask: new Uint8Array(selection.mask)
        },
        selectionPreview: null
      })
    },

    moveSelection(deltaX, deltaY) {
      const selection = get().selection
      if (selection === null) return
      set({ selectionPreview: translateSelection(selection, deltaX, deltaY) })
    },

    finishSelectionMove() {
      const preview = get().selectionPreview
      if (preview === null) return
      set({ selection: preview, selectionPreview: null })
    },

    cancelSelectionMove() {
      set({ selectionPreview: null })
    },

    async commitBatch() {
      const current = get()
      if (current.busy || current.documentId === null || current.rowVersion === null) return false
      if (current.draft === null || current.pending.length === 0) return false
      const callbacks = current.callbacks
      if (callbacks === null) throw new Error('psd store callbacks are not configured')
      set({ busy: true })
      try {
        const snapshot = await callbacks.submitBatch({
          documentId: current.documentId,
          rowVersion: current.rowVersion,
          state: current.draft,
          operations: [...current.pending]
        })
        adoptSnapshot(snapshot)
        return true
      } catch (error) {
        set({ busy: false })
        throw error
      }
    },

    undo() {
      return runHistory('undo')
    },

    redo() {
      return runHistory('redo')
    }
  }
})
