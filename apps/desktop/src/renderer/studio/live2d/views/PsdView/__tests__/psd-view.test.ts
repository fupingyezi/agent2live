import { describe, expect, it, vi } from 'vitest'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../../api/types'
import type { PsdSelection } from '../psd-store'
import {
  clampCutPathPoint,
  cutPathFailureMessage,
  cutPathRequestOf,
  simplifyCutPathPoints,
  documentPointFromClient,
  documentPointToLayer,
  candidateOperationsPreview,
  formatPixelCount,
  layerCandidateAcceptBlockReason,
  layerStateCandidateInfo,
  layerCandidateComparison,
  layerCandidateDiff,
  layerCandidateDiffCounts,
  layerCandidateReview,
  layerDrawOrigin,
  layerImageSourceRect,
  layerPointToDocument,
  layerSelectionIntersectionCount,
  layerSelectionOrigin,
  maskPngBlob,
  maskRgba,
  paintDocumentLayers,
  pngDimensions,
  psdGateItems,
  psdGateSummaryLabel,
  psdViewModes,
  readLayerDocumentState,
  resolvePreviewVisibility,
  selectionSummary,
  type LayerPaintSurface,
  type MaskPngSurface
} from '../psd-view'

function item(
  id: string,
  bbox: [number, number, number, number],
  pixelAssetId?: string,
  role: Live2DLayerDocumentItem['role'] = 'other'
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
    locked: false,
    ...(pixelAssetId === undefined ? {} : { pixelAssetId })
  }
}

function requiredItems(): Live2DLayerDocumentItem[] {
  return [
    item('body', [0, 0, 32, 32], undefined, 'body'),
    item('face', [0, 0, 32, 32], undefined, 'face'),
    item('eyes', [0, 0, 32, 32], undefined, 'eyes'),
    item('mouth', [0, 0, 32, 32], undefined, 'mouth')
  ]
}

function state(items: Live2DLayerDocumentItem[] = requiredItems()): Live2DLayerDocumentState {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 32,
    height: 32,
    bindingReadyPsdAssetId: 'psd-asset',
    previewSpace: 'document',
    layerStates: [],
    items,
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function documentOf(
  stateValue: Live2DLayerDocumentState,
  rowVersion = 4,
  contentHash = 'hash-1'
): Live2DDocumentDto {
  return {
    id: 'doc-layers',
    live2dProjectVersionId: 'l2dv-1',
    kind: 'layers',
    state: stateValue,
    contentHash,
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion
  }
}

function candidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'run-candidate',
    agentRunId: 'agent-run-1',
    resultId: 'default',
    documentId: 'doc-layers',
    intent: 'soften the face',
    operationSource: 'ai',
    status: 'preview_ready',
    proposalSchema: 'live2d-layer-agent-proposal/1',
    proposalHash: 'a'.repeat(64),
    baseRowVersion: 4,
    baseContentHash: 'hash-1',
    context: {},
    candidateState: state(),
    candidateOperations: null,
    beforeAssetIds: [],
    afterAssetIds: ['asset-after'],
    evidence: {},
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

function selection(mask: number[], width: number, height: number): PsdSelection {
  return { width, height, mask: Uint8Array.from(mask) }
}

describe('canvas coordinate mapping', () => {
  it('maps a client point through the displayed rect into document space', () => {
    const point = documentPointFromClient({ left: 10, top: 20, width: 200, height: 100 }, 100, 50, 110, 70)
    expect(point).toEqual({ x: 50, y: 25 })
  })

  it('returns no point when the canvas has no displayed area', () => {
    expect(documentPointFromClient({ left: 0, top: 0, width: 0, height: 100 }, 100, 50, 5, 5)).toBeNull()
    expect(documentPointFromClient({ left: 0, top: 0, width: 100, height: 0 }, 100, 50, 5, 5)).toBeNull()
  })

  it('maps document points into the original layer bbox and back', () => {
    const face = item('face', [10, 20, 18, 24])
    const layerPoint = documentPointToLayer({ x: 15, y: 25 }, face)
    expect(layerPoint).toEqual({ x: 5, y: 5 })
    expect(layerPointToDocument(layerPoint, face)).toEqual({ x: 15, y: 25 })
  })
})

describe('layer origins', () => {
  it('draws document-space previews at the document origin and layer-space assets at their bbox', () => {
    const preview = item('face', [10, 20, 18, 24])
    expect(layerDrawOrigin(state(), preview)).toEqual({ left: 0, top: 0, width: 32, height: 32 })

    const pixels = item('face', [10, 20, 18, 24], 'pixels-face')
    expect(layerDrawOrigin(state(), pixels)).toEqual({ left: 10, top: 20, width: 8, height: 4 })

    const layerPreview = item('face', [10, 20, 18, 24])
    const layerState = { ...state(), previewSpace: 'layer' as const }
    expect(layerDrawOrigin(layerState, layerPreview)).toEqual({ left: 10, top: 20, width: 8, height: 4 })
  })

  it('keeps selection masks in the original layer bbox even for canvas-sized previews', () => {
    expect(layerSelectionOrigin(item('face', [10, 20, 18, 24]))).toEqual({
      left: 10,
      top: 20,
      width: 8,
      height: 4
    })
  })
})

describe('canvas compositing', () => {
  it('paints overlapping opaque layers in bottom-to-top array order', () => {
    const calls: Array<{ image: string; left: number; top: number; width: number; height: number }> = []
    const surface: LayerPaintSurface = {
      globalAlpha: 1,
      drawImage(image, left, top, width, height) {
        calls.push({
          image: (image as unknown as { id: string }).id,
          left,
          top,
          width,
          height
        })
        expect(this.globalAlpha).toBe(1)
      }
    }
    const bottom = item('body', [0, 0, 32, 32], 'pixels-bottom', 'body')
    const top = item('face', [0, 0, 32, 32], 'pixels-top', 'face')
    const images = new Map<string, CanvasImageSource>([
      ['pixels-bottom', { id: 'pixels-bottom' } as unknown as CanvasImageSource],
      ['pixels-top', { id: 'pixels-top' } as unknown as CanvasImageSource]
    ])

    paintDocumentLayers(surface, state([bottom, top]), (assetId) => images.get(assetId))

    expect(calls.map((call) => call.image)).toEqual(['pixels-bottom', 'pixels-top'])
    expect(calls.every((call) => call.left === 0 && call.top === 0 && call.width === 32)).toBe(true)
  })

  it('skips hidden and fully transparent layers without breaking the remaining order', () => {
    const calls: string[] = []
    const surface: LayerPaintSurface = {
      globalAlpha: 1,
      drawImage(image) {
        calls.push((image as unknown as { id: string }).id)
      }
    }
    const hidden = { ...item('face', [0, 0, 32, 32], 'pixels-hidden', 'face'), visible: false }
    const transparent = { ...item('eyes', [0, 0, 32, 32], 'pixels-clear', 'eyes'), opacity: 0 }
    const visible = item('body', [0, 0, 32, 32], 'pixels-visible', 'body')
    const images = new Map<string, CanvasImageSource>(
      ['pixels-hidden', 'pixels-clear', 'pixels-visible'].map((id) => [
        id,
        { id } as unknown as CanvasImageSource
      ])
    )

    paintDocumentLayers(surface, state([hidden, transparent, visible]), (assetId) => images.get(assetId))

    expect(calls).toEqual(['pixels-visible'])
  })
})

describe('layer image source rect', () => {
  it('scales a document-space bbox into the preview asset pixel grid', () => {
    const documentState: Live2DLayerDocumentState = {
      ...state(),
      width: 320,
      height: 480
    }
    const face = item('face', [80, 60, 280, 420], undefined, 'face')
    const rect = layerImageSourceRect(documentState, face, 171, 256)
    expect(rect.left).toBeCloseTo(80 * (171 / 320), 5)
    expect(rect.top).toBeCloseTo(60 * (256 / 480), 5)
    expect(rect.width).toBeCloseTo(200 * (171 / 320), 5)
    expect(rect.height).toBeCloseTo(360 * (256 / 480), 5)
  })

  it('uses the whole pixel asset for layers with replacement pixels', () => {
    const face = item('face', [80, 60, 280, 420], 'pixels-face', 'face')
    expect(layerImageSourceRect(state(), face, 200, 360)).toEqual({
      left: 0,
      top: 0,
      width: 200,
      height: 360
    })
  })

  it('uses the whole layer-space preview instead of cropping the document grid', () => {
    const face = item('face', [80, 60, 280, 420], undefined, 'face')
    const layerState = { ...state(), width: 320, height: 480, previewSpace: 'layer' as const }
    expect(layerImageSourceRect(layerState, face, 171, 256)).toEqual({
      left: 0,
      top: 0,
      width: 171,
      height: 256
    })
  })
})

describe('manual layer helpers', () => {
  it('reads PNG dimensions and rejects non-PNG buffers', () => {
    const bytes = new ArrayBuffer(24)
    const view = new Uint8Array(bytes)
    view.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    const header = new DataView(bytes)
    header.setUint32(16, 320)
    header.setUint32(20, 480)
    expect(pngDimensions(bytes)).toEqual({ width: 320, height: 480 })
    expect(pngDimensions(new ArrayBuffer(10))).toBeNull()
    const jpeg = bytes.slice(0)
    new Uint8Array(jpeg)[0] = 0xff
    expect(pngDimensions(jpeg)).toBeNull()
  })
})

describe('selection mask png', () => {
  it('serializes selected pixels as opaque white and others as transparent', () => {
    const rgba = maskRgba(selection([1, 0], 2, 1))
    expect(Array.from(rgba)).toEqual([255, 255, 255, 255, 0, 0, 0, 0])
  })

  it('writes the rgba buffer through an injected surface and returns its png blob', async () => {
    const writes: Array<{ width: number; height: number; data: Uint8ClampedArray }> = []
    const surface: MaskPngSurface = {
      putImageData(data, width, height) {
        writes.push({ width, height, data })
      },
      async toBlob() {
        return new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
      }
    }

    const blob = await maskPngBlob(selection([1, 0], 2, 1), () => surface)

    expect(writes).toHaveLength(1)
    expect(writes[0]!.width).toBe(2)
    expect(writes[0]!.height).toBe(1)
    expect(Array.from(writes[0]!.data)).toEqual([255, 255, 255, 255, 0, 0, 0, 0])
    expect(blob.type).toBe('image/png')
  })
})

describe('layer candidate acceptance', () => {
  it('accepts a preview candidate that matches the current document base', () => {
    const current = documentOf(state())
    expect(layerCandidateAcceptBlockReason(candidate(), current)).toBeNull()
  })

  it('treats a stale candidate as blocked even when its base matches', () => {
    const current = documentOf(state())
    expect(layerCandidateAcceptBlockReason(candidate({ status: 'stale' }), current)).toContain('旧的图层')
  })

  it('blocks a candidate whose base content hash no longer matches', () => {
    const current = documentOf(state(), 4, 'hash-2')
    expect(layerCandidateAcceptBlockReason(candidate(), current)).toContain('旧的图层内容')
  })

  it('blocks a candidate whose base row version no longer matches', () => {
    const current = documentOf(state(), 5)
    expect(layerCandidateAcceptBlockReason(candidate(), current)).toContain('旧的图层内容')
  })

  it('blocks acceptance when the document or candidate content is unavailable', () => {
    expect(layerCandidateAcceptBlockReason(candidate(), null)).toContain('尚未加载')
    expect(
      layerCandidateAcceptBlockReason(candidate({ candidateState: null }), documentOf(state()))
    ).toContain('无法读取')
  })

  it('allows candidates with missing roles or validation warnings to reach the user', () => {
    const missingEyes = state(requiredItems().filter((entry) => entry.id !== 'eyes'))
    expect(
      layerCandidateAcceptBlockReason(candidate({ candidateState: missingEyes }), documentOf(state()))
    ).toBeNull()
    const invalid = { ...state(), validation: { passed: false, blockers: ['broken'], warnings: [] } }
    expect(
      layerCandidateAcceptBlockReason(candidate({ candidateState: invalid }), documentOf(state()))
    ).toBeNull()
  })
})

describe('layer candidate diff', () => {
  it('reports added, modified and removed layers with their pixel area', () => {
    const base = state([
      item('body', [0, 0, 32, 32]),
      item('face', [10, 20, 18, 24]),
      item('mouth', [13, 22, 15, 23])
    ])
    const next = state([
      item('body', [0, 0, 32, 32]),
      { ...item('face', [10, 20, 18, 24]), opacity: 0.5 },
      item('hair', [0, 0, 4, 8])
    ])

    const diff = layerCandidateDiff(base, next)
    expect(diff.changes).toEqual([
      { layerId: 'face', name: 'face', kind: 'modified' },
      { layerId: 'hair', name: 'hair', kind: 'added' },
      { layerId: 'mouth', name: 'mouth', kind: 'removed' }
    ])
    expect(diff.changedPixels).toBe(8 * 4 + 4 * 8 + 2 * 1)
  })

  it('does not mark existing layers modified when a layer is inserted', () => {
    const base = state([
      item('body', [0, 0, 32, 32]),
      item('face', [10, 20, 18, 24]),
      item('mouth', [13, 22, 15, 23])
    ])
    const withInserted = state([
      item('hair', [0, 0, 4, 8]),
      item('body', [0, 0, 32, 32]),
      item('face', [10, 20, 18, 24]),
      item('mouth', [13, 22, 15, 23])
    ])

    const diff = layerCandidateDiff(base, withInserted)
    expect(diff.changes).toEqual([{ layerId: 'hair', name: 'hair', kind: 'added' }])
    expect(diff.changedPixels).toBe(4 * 8)
  })

  it('reports order-only changes as affected layers with their bounding area', () => {
    const bottom = item('body', [0, 0, 32, 32], undefined, 'body')
    const middle = item('face', [10, 20, 18, 24], undefined, 'face')
    const top = item('eyes', [13, 22, 15, 23], undefined, 'eyes')
    const base = state([bottom, middle, top])
    const swapped = state([bottom, top, middle])

    const diff = layerCandidateDiff(base, swapped)
    expect(diff.changes).toEqual([
      { layerId: 'eyes', name: 'eyes', kind: 'modified' },
      { layerId: 'face', name: 'face', kind: 'modified' }
    ])
    expect(diff.changedPixels).toBe(8 * 4 + 2 * 1)
  })

  it('reports opacity-only changes without touching unaffected layers', () => {
    const base = state()
    const faded = state(
      requiredItems().map((entry) => (entry.id === 'face' ? { ...entry, opacity: 0.4 } : entry))
    )
    const diff = layerCandidateDiff(base, faded)
    expect(diff.changes).toEqual([{ layerId: 'face', name: 'face', kind: 'modified' }])
    expect(diff.changedPixels).toBe(32 * 32)
  })

  it('returns an empty diff when the candidate content cannot be read', () => {
    expect(layerCandidateDiff(state(), null)).toEqual({ changes: [], changedPixels: 0 })
  })
})

describe('selection summary', () => {
  it('counts selected pixels and reports an inclusive layer-local bbox', () => {
    const mask = Uint8Array.from([0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0])
    expect(selectionSummary(selection(Array.from(mask), 4, 3))).toEqual({
      pixels: 3,
      bounds: { left: 1, top: 0, right: 3, bottom: 1 }
    })
  })

  it('reports no bounds for missing or empty selections', () => {
    expect(selectionSummary(null)).toEqual({ pixels: 0, bounds: null })
    expect(selectionSummary(selection([0, 0, 0, 0], 2, 2))).toEqual({ pixels: 0, bounds: null })
  })

  it('groups pixel counts for the status strip and canvas chip', () => {
    expect(formatPixelCount(12480)).toBe('12,480')
    expect(formatPixelCount(0)).toBe('0')
  })
})

describe('psd view modes', () => {
  it('enables the candidate view only when a candidate exists', () => {
    expect(psdViewModes(false).map((mode) => [mode.label, mode.disabled])).toEqual([
      ['当前', false],
      ['AI 改动', true]
    ])
    expect(psdViewModes(true).every((mode) => !mode.disabled)).toBe(true)
  })
})

describe('layer candidate review', () => {
  const targets = { targetLayerIds: ['face'] }

  it('reports a ready candidate as unblocked', () => {
    const review = layerCandidateReview(
      candidate({ context: targets, afterAssetIds: ['asset-after'] }),
      documentOf(state())
    )
    expect(review.blocked).toBe(false)
    expect(review.stale).toBe(false)
    expect(review.blockReason).toBeNull()
  })

  it('does not block a candidate for out-of-target changes or other internal checks', () => {
    const changed = state(
      requiredItems().map((entry) => (entry.id === 'body' ? { ...entry, opacity: 0.5 } : entry))
    )
    const review = layerCandidateReview(
      candidate({ context: targets, candidateState: changed }),
      documentOf(state())
    )
    expect(review.blocked).toBe(false)
    expect(review.blockReason).toBeNull()
  })

  it('blocks candidates without generated preview assets as not ready', () => {
    const review = layerCandidateReview(
      candidate({ context: targets, afterAssetIds: [] }),
      documentOf(state())
    )
    expect(review.blockReason).toContain('预览尚未生成')
    expect(review.blocked).toBe(true)
  })

  it('marks stale candidates separately from blocked candidates', () => {
    const review = layerCandidateReview(candidate({ status: 'stale', context: targets }), documentOf(state()))
    expect(review.stale).toBe(true)
    expect(review.blocked).toBe(false)
    expect(review.blockReason).toContain('旧的图层')
  })
})

describe('layer candidate diff counts', () => {
  it('splits changed areas into added, removed and modified pixel estimates with a document bbox', () => {
    const base = state([
      item('body', [0, 0, 32, 32]),
      item('face', [10, 20, 18, 24]),
      item('mouth', [13, 22, 15, 23])
    ])
    const next = state([
      item('body', [0, 0, 32, 32]),
      { ...item('face', [10, 20, 18, 24]), opacity: 0.5 },
      item('hair', [0, 0, 4, 8])
    ])
    const counts = layerCandidateDiffCounts(base, next)
    expect(counts).toEqual({
      addedPixels: 32,
      removedPixels: 2,
      modifiedPixels: 32,
      bbox: { left: 0, top: 0, right: 17, bottom: 23 }
    })
  })

  it('returns empty counts when the candidate cannot be read', () => {
    expect(layerCandidateDiffCounts(state(), null)).toEqual({
      addedPixels: 0,
      removedPixels: 0,
      modifiedPixels: 0,
      bbox: null
    })
  })
})

describe('selection intersections', () => {
  it('counts other layers whose document bbox overlaps the selection bbox', () => {
    const selectionMask = new Uint8Array(8 * 4).fill(1)
    expect(layerSelectionIntersectionCount(state(), selection(Array.from(selectionMask), 8, 4))).toBe(4)
  })
})

describe('psd gate items', () => {
  it('summarises saved, selection, validation and candidate gates', () => {
    const items = psdGateItems(state(), null, true, null)
    expect(items.map((entry) => [entry.id, entry.status])).toEqual([
      ['layer-document', 'pass'],
      ['required-roles', 'pass'],
      ['selection', 'warning'],
      ['saved', 'warning'],
      ['ai-candidate', 'pending']
    ])
    expect(psdGateSummaryLabel(items)).toBe('本页验收 2 通过 2 提示')
  })

  it('counts blocked roles and blocked candidates as blockers', () => {
    const invalid = {
      ...state(),
      validation: { passed: false, blockers: ['broken'], warnings: [] }
    }
    const items = psdGateItems(invalid, selection([1, 0, 0, 0], 2, 2), false, candidate({ status: 'stale' }))
    expect(psdGateSummaryLabel(items)).toBe('本页验收 2 通过 1 提示 2 阻塞')
  })
})

describe('layer document parsing', () => {
  it('returns null for records that are not layer documents', () => {
    expect(readLayerDocumentState({ legacyLayerState: true })).toBeNull()
    expect(readLayerDocumentState(null)).toBeNull()
  })
})

describe('layerCandidateComparison', () => {
  it('shows one original layer and the split product layers', () => {
    const base = state([...requiredItems(), item('skirt', [8, 26, 24, 32], undefined, 'clothes')])
    const splitCandidateState = state([
      ...requiredItems(),
      {
        ...item('front', [8, 26, 16, 32], undefined, 'clothes'),
        name: '前裙',
        previewAssetId: 'preview-front'
      },
      { ...item('back', [8, 26, 16, 32], undefined, 'clothes'), name: '后裙', previewAssetId: 'preview-back' }
    ])

    const comparison = layerCandidateComparison(
      candidate({ context: { targetLayerIds: ['skirt'] }, candidateState: splitCandidateState }),
      base
    )

    expect(comparison?.originals.map((thumb) => [thumb.assetId, thumb.label])).toEqual([
      ['preview-skirt', '原图层 · skirt']
    ])
    expect(comparison?.products.map((thumb) => [thumb.assetId, thumb.label])).toEqual([
      ['preview-front', '新增图层 · 前裙'],
      ['preview-back', '新增图层 · 后裙']
    ])
    expect(comparison?.removed).toEqual(['skirt'])
  })

  it('returns null when the candidate state is unreadable', () => {
    expect(layerCandidateComparison(candidate({ candidateState: null }), state())).toBeNull()
  })
})

describe('cut path draft helpers', () => {
  it('clamps points to the target bbox and samples beyond the point cap keeping endpoints', () => {
    expect(clampCutPathPoint({ x: -5, y: 40 }, [0, 0, 32, 32])).toEqual({ x: 0, y: 32 })
    const points = Array.from({ length: 300 }, (_, index) => ({ x: index, y: index % 2 }))
    const sampled = simplifyCutPathPoints(points)
    expect(sampled).toHaveLength(256)
    expect(sampled[0]).toEqual({ x: 0, y: 0 })
    expect(sampled.at(-1)).toEqual({ x: 299, y: 1 })
  })

  it('only forms a request after the front side is picked', () => {
    const draft = {
      targetLayerId: 'l5',
      points: [
        { x: 0, y: 2 },
        { x: 4, y: 2 }
      ],
      frontPoint: null
    }
    expect(cutPathRequestOf(draft)).toBeNull()
    expect(cutPathRequestOf({ ...draft, frontPoint: { x: 2, y: 1 } })).toEqual({
      targetLayerId: 'l5',
      points: [
        { x: 0, y: 2 },
        { x: 4, y: 2 }
      ],
      frontPoint: { x: 2, y: 1 }
    })
  })

  it('maps cut path failure details to actionable messages', () => {
    expect(cutPathFailureMessage('front point must not lie on the cut path')).toBe('请点击切分线一侧')
    expect(cutPathFailureMessage('cut path intersects itself')).toBe('切分线不能折返或自交')
    expect(cutPathFailureMessage('cut path touches the layer boundary inside the line')).toBe(
      '切分线中间不能碰到图层边缘'
    )
    expect(cutPathFailureMessage('something else')).toBe('切分线无效，请重新绘制')
  })
})

describe('layer states in psd view helpers', () => {
  function stateLayerDocument(): Live2DLayerDocumentState {
    const base = state()
    return {
      ...base,
      items: [
        ...base.items,
        {
          id: 'eyes_closed',
          name: '闭眼',
          role: 'eyes',
          bbox: [0, 0, 32, 32],
          visible: false,
          opacity: 1,
          blendMode: 'normal',
          previewAssetId: 'preview-eyes-closed',
          locked: false,
          source: { kind: 'layer_state' }
        }
      ],
      layerStates: [
        {
          id: 'eyes.closed',
          label: '闭眼',
          showLayerIds: ['eyes_closed'],
          hideLayerIds: ['eyes'],
          source: 'auto',
          editRunId: 'edit-run-1'
        }
      ]
    }
  }

  it('paints neutral and active state visibility from layerStates', () => {
    const drawn: string[] = []
    const surface: LayerPaintSurface = {
      globalAlpha: 1,
      drawImage(image) {
        drawn.push((image as unknown as { id: string }).id)
      }
    }
    const document = stateLayerDocument()
    const images = new Map<string, { id: string }>([
      ['preview-body', { id: 'body' }],
      ['preview-face', { id: 'face' }],
      ['preview-eyes', { id: 'eyes' }],
      ['preview-mouth', { id: 'mouth' }],
      ['preview-eyes-closed', { id: 'eyes_closed' }]
    ])
    paintDocumentLayers(surface, document, (assetId) => images.get(assetId) as unknown as CanvasImageSource)
    expect(drawn).toEqual(['body', 'face', 'eyes', 'mouth'])
    drawn.length = 0
    paintDocumentLayers(
      surface,
      document,
      (assetId) => images.get(assetId) as unknown as CanvasImageSource,
      'eyes.closed'
    )
    expect(drawn).toEqual(['body', 'face', 'mouth', 'eyes_closed'])
  })

  it('applies candidate operations to the current state and identifies state candidates', () => {
    const base = state()
    const stateCandidate = candidate({
      candidateState: null,
      proposalSchema: 'live2d-layer-state/1',
      context: { resultId: 'eyes.closed', kind: 'add_layer_state', label: '闭眼', source: 'auto' },
      candidateOperations: [
        {
          type: 'add_layer',
          layer: {
            id: 'layer_closed',
            name: '闭眼',
            role: 'eyes',
            bbox: [0, 0, 32, 32],
            visible: false,
            opacity: 1,
            blendMode: 'normal',
            previewAssetId: 'asset-preview-closed',
            pixelAssetId: 'asset-pixel-closed',
            locked: false,
            source: { kind: 'layer_state' }
          }
        },
        {
          type: 'add_layer_state',
          state: {
            id: 'eyes.closed',
            label: '闭眼',
            showLayerIds: ['layer_closed'],
            hideLayerIds: ['eyes'],
            source: 'auto'
          }
        }
      ],
      beforeAssetIds: ['asset-before'],
      afterAssetIds: ['asset-after']
    })
    const preview = candidateOperationsPreview(base, stateCandidate)
    expect(preview?.activeLayerStateId).toBe('eyes.closed')
    expect(preview?.state.items.some((item) => item.id === 'layer_closed')).toBe(true)
    expect(preview?.state.layerStates?.[0]).toMatchObject({ id: 'eyes.closed', label: '闭眼' })
    expect(layerStateCandidateInfo(stateCandidate)).toMatchObject({
      resultId: 'eyes.closed',
      label: '闭眼',
      kind: 'add_layer_state'
    })
  })

  it('does not block operation candidates whose frozen base row moved while operations still apply', () => {
    const base = state()
    const operationsCandidate = candidate({
      candidateState: null,
      proposalSchema: 'live2d-layer-state/1',
      baseRowVersion: 1,
      baseContentHash: 'old-hash',
      candidateOperations: [
        {
          type: 'add_layer',
          layer: {
            id: 'layer_missing',
            name: '后发',
            role: 'hair_back',
            bbox: [0, 0, 32, 32],
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            previewAssetId: 'asset-preview',
            locked: false,
            source: { kind: 'missing_layer' }
          },
          afterLayerId: 'face'
        }
      ],
      beforeAssetIds: ['asset-before'],
      afterAssetIds: ['asset-after']
    })
    expect(layerCandidateAcceptBlockReason(operationsCandidate, documentOf(base))).toBeNull()
    const broken = candidate({
      ...operationsCandidate,
      candidateOperations: [
        {
          type: 'add_layer_state',
          state: {
            id: 'broken',
            label: '坏',
            showLayerIds: ['missing_layer'],
            hideLayerIds: [],
            source: 'auto'
          }
        }
      ]
    })
    expect(layerCandidateAcceptBlockReason(broken, documentOf(base))).toContain('无法应用')
  })
})

describe('local visibility preview', () => {
  it('applies overrides on top of document visibility for painting', () => {
    const document = state(
      requiredItems().map((layer) => (layer.id === 'face' ? { ...layer, visible: false } : layer))
    )
    const drawn: string[] = []
    const surface: LayerPaintSurface = {
      globalAlpha: 1,
      drawImage(image) {
        drawn.push((image as unknown as { id: string }).id)
      }
    }
    const images = new Map<string, { id: string }>([
      ['preview-body', { id: 'body' }],
      ['preview-face', { id: 'face' }],
      ['preview-eyes', { id: 'eyes' }],
      ['preview-mouth', { id: 'mouth' }]
    ])
    const overrides = new Map<string, boolean>([
      ['face', true],
      ['eyes', false]
    ])
    expect(resolvePreviewVisibility(document, null, overrides).has('face')).toBe(true)
    expect(resolvePreviewVisibility(document, null, overrides).has('eyes')).toBe(false)
    paintDocumentLayers(
      surface,
      document,
      (assetId) => images.get(assetId) as unknown as CanvasImageSource,
      null,
      overrides
    )
    expect(drawn).toEqual(['body', 'face', 'mouth'])
  })
})
