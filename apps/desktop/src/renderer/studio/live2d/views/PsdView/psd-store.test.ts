import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyLayerOperations,
  LAYER_OPERATION_BATCH_LIMIT,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerRole
} from '@agent2live/contracts'
import {
  usePsdStore,
  type PsdBatchInput,
  type PsdDocumentSnapshot,
  type PsdHistoryInput,
  type PsdSelection
} from './psd-store'

function layerItem(
  id: string,
  role: Live2DLayerRole,
  bbox: [number, number, number, number]
): Live2DLayerDocumentItem {
  return {
    id,
    name: id,
    role,
    bbox,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `preview-${id}`,
    locked: false
  }
}

function layerState(): Live2DLayerDocumentState {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 32,
    height: 32,
    bindingReadyPsdAssetId: 'psd-asset',
    items: [
      layerItem('body', 'body', [0, 0, 32, 32]),
      layerItem('face', 'face', [10, 20, 18, 24]),
      layerItem('eyes', 'eyes', [12, 21, 16, 23]),
      layerItem('mouth', 'mouth', [13, 22, 15, 23])
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function renamedState(name: string): Live2DLayerDocumentState {
  const state = layerState()
  return {
    ...state,
    items: state.items.map((item) => (item.id === 'face' ? { ...item, name } : item))
  }
}

function snapshot(state = layerState(), rowVersion = 3): PsdDocumentSnapshot {
  return { id: 'doc-1', rowVersion, contentHash: `hash-${String(rowVersion)}`, state }
}

function hydrate(state = layerState()): void {
  usePsdStore.getState().hydrate(snapshot(state))
}

function installCallbacks(options: { undoState?: Live2DLayerDocumentState } = {}) {
  const submitBatch = vi.fn(
    async (input: PsdBatchInput): Promise<PsdDocumentSnapshot> => ({
      id: input.documentId,
      rowVersion: input.rowVersion + 1,
      contentHash: `hash-${String(input.rowVersion + 1)}`,
      state: input.state
    })
  )
  const undo = vi.fn(
    async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> => ({
      id: input.documentId,
      rowVersion: 7,
      contentHash: 'hash-undo',
      state: options.undoState ?? renamedState('face-undo')
    })
  )
  const redo = vi.fn(
    async (input: PsdHistoryInput): Promise<PsdDocumentSnapshot> => ({
      id: input.documentId,
      rowVersion: 8,
      contentHash: 'hash-redo',
      state: layerState()
    })
  )
  usePsdStore.getState().setCallbacks({ submitBatch, undo, redo })
  return { submitBatch, undo, redo }
}

function faceOpacity(state: Live2DLayerDocumentState | null): number | undefined {
  return state?.items.find((item) => item.id === 'face')?.opacity
}

function faceSelection(): PsdSelection {
  const mask = new Uint8Array(8 * 4)
  mask[0] = 1
  mask[1] = 1
  return { layerId: 'face', width: 8, height: 4, mask }
}

function extraLayer(index: number): Live2DLayerDocumentItem {
  return {
    id: `extra-${String(index)}`,
    name: `额外图层 ${String(index)}`,
    role: 'other',
    bbox: [0, 0, 1, 1],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `preview-extra-${String(index)}`,
    locked: false
  }
}

beforeEach(() => {
  usePsdStore.getState().reset()
})

describe('psd store commands', () => {
  it('keeps the committed document intact while a command edits the draft', () => {
    const { submitBatch } = installCallbacks()
    hydrate()

    usePsdStore.getState().setOpacity('face', 0.4)

    const state = usePsdStore.getState()
    expect(faceOpacity(state.committed)).toBe(1)
    expect(faceOpacity(state.draft)).toBe(0.4)
    expect(state.dirty).toBe(true)
    expect(state.pending).toEqual([{ type: 'set_opacity', layerId: 'face', opacity: 0.4 }])
    expect(state.rowVersion).toBe(3)
    expect(submitBatch).not.toHaveBeenCalled()
  })

  it('coalesces a drag into one operation and submits one batch on commit', async () => {
    const { submitBatch } = installCallbacks()
    hydrate()

    usePsdStore.getState().setOpacity('face', 0.8)
    usePsdStore.getState().setOpacity('face', 0.5)
    usePsdStore.getState().setOpacity('face', 0.25)
    expect(usePsdStore.getState().pending).toEqual([{ type: 'set_opacity', layerId: 'face', opacity: 0.25 }])

    const committed = await usePsdStore.getState().commitBatch()
    expect(committed).toBe(true)
    expect(submitBatch).toHaveBeenCalledTimes(1)

    const input = submitBatch.mock.calls[0]![0]
    expect(input.documentId).toBe('doc-1')
    expect(input.rowVersion).toBe(3)
    expect(input.operations).toEqual([{ type: 'set_opacity', layerId: 'face', opacity: 0.25 }])
    expect(faceOpacity(input.state)).toBe(0.25)

    const state = usePsdStore.getState()
    expect(state.rowVersion).toBe(4)
    expect(state.contentHash).toBe('hash-4')
    expect(state.dirty).toBe(false)
    expect(state.pending).toEqual([])
    expect(faceOpacity(state.committed)).toBe(0.25)
    expect(faceOpacity(state.draft)).toBe(0.25)
  })

  it('keeps pending edits and clears busy when a commit fails', async () => {
    const { submitBatch } = installCallbacks()
    submitBatch.mockRejectedValueOnce(new Error('conflict'))
    hydrate()
    usePsdStore.getState().setVisibility('face', false)

    await expect(usePsdStore.getState().commitBatch()).rejects.toThrow('conflict')

    const state = usePsdStore.getState()
    expect(state.busy).toBe(false)
    expect(state.dirty).toBe(true)
    expect(state.pending).toHaveLength(1)
    expect(state.rowVersion).toBe(3)
  })

  it('keeps reorder operations that follow other layer moves', () => {
    installCallbacks()
    hydrate()

    usePsdStore.getState().reorderLayer('body', 3)
    usePsdStore.getState().reorderLayer('face', 3)
    usePsdStore.getState().reorderLayer('body', 1)

    const state = usePsdStore.getState()
    expect(state.pending).toEqual([
      { type: 'reorder_layer', layerId: 'body', toIndex: 3 },
      { type: 'reorder_layer', layerId: 'face', toIndex: 3 },
      { type: 'reorder_layer', layerId: 'body', toIndex: 1 }
    ])
    expect(state.draft?.items.map((item) => item.id)).toEqual(['eyes', 'body', 'mouth', 'face'])
  })

  it('coalesces consecutive reorders of the same layer into the last target', () => {
    installCallbacks()
    hydrate()

    usePsdStore.getState().reorderLayer('body', 1)
    usePsdStore.getState().reorderLayer('body', 2)

    expect(usePsdStore.getState().pending).toEqual([
      { type: 'reorder_layer', layerId: 'body', toIndex: 2 }
    ])
    expect(usePsdStore.getState().draft?.items.map((item) => item.id)).toEqual([
      'face',
      'eyes',
      'body',
      'mouth'
    ])
  })

  it('applies the submitted operations to the committed state into the current draft', () => {
    installCallbacks()
    hydrate()

    const commands = usePsdStore.getState()
    commands.renameLayer('face', 'face-edited')
    commands.reorderLayer('body', 1)
    commands.setOpacity('eyes', 0.5)
    commands.reorderLayer('face', 1)
    commands.reorderLayer('body', 3)
    commands.removeLayer('mouth')
    commands.addLayer(extraLayer(1))

    const state = usePsdStore.getState()
    const derived = applyLayerOperations(state.committed!, state.pending, { actor: 'user' })
    expect(derived).toEqual(state.draft)
  })

  it('replaces both pixel and preview assets in one operation', () => {
    const { submitBatch } = installCallbacks()
    hydrate()

    usePsdStore.getState().replaceLayerPixels('face', {
      assetId: 'ast-new-pixels',
      width: 8,
      height: 4
    })

    const face = usePsdStore.getState().draft?.items.find((item) => item.id === 'face')
    expect(face).toMatchObject({
      pixelAssetId: 'ast-new-pixels',
      previewAssetId: 'ast-new-pixels'
    })
    expect(usePsdStore.getState().pending).toEqual([
      {
        type: 'replace_layer_pixels',
        layerId: 'face',
        assetId: 'ast-new-pixels',
        previewAssetId: 'ast-new-pixels',
        width: 8,
        height: 4
      }
    ])
    expect(submitBatch).not.toHaveBeenCalled()
  })

  it('moves the selection only in preview state without a history entry', () => {
    const { submitBatch, undo } = installCallbacks()
    hydrate()
    usePsdStore.getState().setSelection(faceSelection())

    usePsdStore.getState().moveSelection(2, 1)
    const preview = usePsdStore.getState().selectionPreview
    expect(preview?.mask[1 * 8 + 2]).toBe(1)
    expect(preview?.mask[0]).toBe(0)
    expect(usePsdStore.getState().selection?.mask[0]).toBe(1)

    usePsdStore.getState().moveSelection(0, 0)
    expect(usePsdStore.getState().selectionPreview?.mask[0]).toBe(1)

    usePsdStore.getState().moveSelection(2, 1)
    usePsdStore.getState().finishSelectionMove()

    const state = usePsdStore.getState()
    expect(state.selectionPreview).toBeNull()
    expect(state.selection?.mask[1 * 8 + 2]).toBe(1)
    expect(state.selection?.width).toBe(8)
    expect(state.selection?.height).toBe(4)
    expect(state.pending).toEqual([])
    expect(state.dirty).toBe(false)
    expect(submitBatch).not.toHaveBeenCalled()
    expect(undo).not.toHaveBeenCalled()
  })

  it('validates selection masks against the original layer size', () => {
    installCallbacks()
    hydrate()

    expect(() =>
      usePsdStore.getState().setSelection({ layerId: 'face', width: 7, height: 4, mask: new Uint8Array(28) })
    ).toThrow(/layer size/)
    expect(() =>
      usePsdStore.getState().setSelection({ layerId: 'face', width: 8, height: 4, mask: new Uint8Array(31) })
    ).toThrow(/dimensions/)
    expect(() =>
      usePsdStore
        .getState()
        .setSelection({ layerId: 'missing', width: 8, height: 4, mask: new Uint8Array(32) })
    ).toThrow(/not in the document/)

    usePsdStore.getState().setSelection(faceSelection())
    expect(usePsdStore.getState().selection?.layerId).toBe('face')
  })

  it('drops a selection when its layer is removed', () => {
    installCallbacks()
    hydrate()
    usePsdStore.getState().setSelection(faceSelection())

    usePsdStore.getState().removeLayer('face')

    expect(usePsdStore.getState().selection).toBeNull()
    expect(usePsdStore.getState().pending).toEqual([{ type: 'remove_layer', layerId: 'face' }])
  })

  it('preserves user semantics on locked layers', async () => {
    const { submitBatch } = installCallbacks()
    hydrate()

    usePsdStore.getState().setLocked('face', true)
    usePsdStore.getState().renameLayer('face', '遮罩层')
    usePsdStore.getState().setOpacity('face', 0.6)

    const draft = usePsdStore.getState().draft
    const face = draft?.items.find((item) => item.id === 'face')
    expect(face?.locked).toBe(true)
    expect(face?.name).toBe('遮罩层')
    expect(face?.opacity).toBe(0.6)
    expect(usePsdStore.getState().pending.map((operation) => operation.type)).toEqual([
      'set_locked',
      'rename_layer',
      'set_opacity'
    ])

    await usePsdStore.getState().commitBatch()
    expect(submitBatch).toHaveBeenCalledTimes(1)
    expect(submitBatch.mock.calls[0]![0].operations).toHaveLength(3)
  })

  it('does not submit empty or reverted batches', async () => {
    const { submitBatch } = installCallbacks()
    hydrate()

    expect(await usePsdStore.getState().commitBatch()).toBe(false)

    usePsdStore.getState().setOpacity('face', 1)
    expect(usePsdStore.getState().pending).toEqual([])
    expect(usePsdStore.getState().dirty).toBe(false)

    usePsdStore.getState().setVisibility('face', false)
    usePsdStore.getState().setVisibility('face', true)
    expect(usePsdStore.getState().pending).toEqual([])
    expect(usePsdStore.getState().dirty).toBe(false)

    expect(await usePsdStore.getState().commitBatch()).toBe(false)
    expect(submitBatch).not.toHaveBeenCalled()
  })

  it('adopts undo and redo responses from the server', async () => {
    const { undo, redo } = installCallbacks()
    hydrate()

    expect(await usePsdStore.getState().undo()).toBe(true)
    expect(undo).toHaveBeenCalledWith({ documentId: 'doc-1', rowVersion: 3 })
    let state = usePsdStore.getState()
    expect(state.rowVersion).toBe(7)
    expect(state.contentHash).toBe('hash-undo')
    expect(state.draft?.items.find((item) => item.id === 'face')?.name).toBe('face-undo')
    expect(state.committed?.items.find((item) => item.id === 'face')?.name).toBe('face-undo')
    expect(state.dirty).toBe(false)

    expect(await usePsdStore.getState().redo()).toBe(true)
    expect(redo).toHaveBeenCalledWith({ documentId: 'doc-1', rowVersion: 7 })
    state = usePsdStore.getState()
    expect(state.rowVersion).toBe(8)
    expect(state.draft?.items.find((item) => item.id === 'face')?.name).toBe('face')
  })

  it('refuses undo while local edits are uncommitted', async () => {
    const { undo } = installCallbacks()
    hydrate()
    usePsdStore.getState().setOpacity('face', 0.5)

    expect(await usePsdStore.getState().undo()).toBe(false)
    expect(undo).not.toHaveBeenCalled()
    expect(faceOpacity(usePsdStore.getState().draft)).toBe(0.5)
  })

  it('caps the pending batch at the contract limit without mutating the draft', () => {
    installCallbacks()
    hydrate()

    for (let index = 0; index < LAYER_OPERATION_BATCH_LIMIT; index += 1) {
      usePsdStore.getState().addLayer(extraLayer(index))
    }
    expect(usePsdStore.getState().pending).toHaveLength(LAYER_OPERATION_BATCH_LIMIT)
    const draftBefore = usePsdStore.getState().draft

    expect(() => usePsdStore.getState().addLayer(extraLayer(LAYER_OPERATION_BATCH_LIMIT))).toThrow(
      /batch limit/
    )

    expect(usePsdStore.getState().pending).toHaveLength(LAYER_OPERATION_BATCH_LIMIT)
    expect(usePsdStore.getState().draft).toBe(draftBefore)
  })

  it('does not overwrite dirty edits when the same document is refetched', () => {
    installCallbacks()
    hydrate()
    usePsdStore.getState().setOpacity('face', 0.3)

    hydrate(renamedState('server-refetch'))

    const state = usePsdStore.getState()
    expect(faceOpacity(state.draft)).toBe(0.3)
    expect(state.dirty).toBe(true)
  })

  it('adopts a different document and clears local selection', () => {
    installCallbacks()
    hydrate()
    usePsdStore.getState().setSelection(faceSelection())

    usePsdStore
      .getState()
      .hydrate({ id: 'doc-2', rowVersion: 1, contentHash: 'hash-other', state: layerState() })

    const state = usePsdStore.getState()
    expect(state.documentId).toBe('doc-2')
    expect(state.selection).toBeNull()
    expect(state.dirty).toBe(false)
    expect(state.pending).toEqual([])
  })
})
