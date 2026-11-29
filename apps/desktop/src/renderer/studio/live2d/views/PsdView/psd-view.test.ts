import { describe, expect, it, vi } from 'vitest'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../../api/types'
import type { PsdSelection } from './psd-store'
import {
  documentPointFromClient,
  documentPointToLayer,
  layerCandidateAcceptBlockReason,
  layerCandidateDiff,
  layerDrawOrigin,
  layerImageSourceRect,
  layerPointToDocument,
  layerSelectionOrigin,
  manualLayerId,
  maskPngBlob,
  maskRgba,
  paintDocumentLayers,
  pngDimensions,
  readLayerDocumentState,
  type LayerPaintSurface,
  type MaskPngSurface
} from './psd-view'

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
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

function selection(mask: number[], width: number, height: number): PsdSelection {
  return { layerId: 'face', width, height, mask: Uint8Array.from(mask) }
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
  it('draws canvas-sized previews at the document origin and pixel assets at their bbox', () => {
    const preview = item('face', [10, 20, 18, 24])
    expect(layerDrawOrigin(state(), preview)).toEqual({ left: 0, top: 0, width: 32, height: 32 })

    const pixels = item('face', [10, 20, 18, 24], 'pixels-face')
    expect(layerDrawOrigin(state(), pixels)).toEqual({ left: 10, top: 20, width: 8, height: 4 })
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

  it('generates a manual layer id that avoids existing ids', () => {
    const random = vi.fn().mockReturnValueOnce('taken').mockReturnValueOnce('fresh')
    expect(manualLayerId(['layer-taken'], random)).toBe('layer-fresh')
    expect(random).toHaveBeenCalledTimes(2)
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
    expect(layerCandidateAcceptBlockReason(candidate(), current)).toContain('旧的图层版本')
  })

  it('blocks acceptance when the document or candidate content is unavailable', () => {
    expect(layerCandidateAcceptBlockReason(candidate(), null)).toContain('尚未加载')
    expect(
      layerCandidateAcceptBlockReason(candidate({ candidateState: null }), documentOf(state()))
    ).toContain('无法读取')
  })

  it('blocks candidates that lost a required layer role', () => {
    const missingEyes = state(requiredItems().filter((entry) => entry.id !== 'eyes'))
    expect(
      layerCandidateAcceptBlockReason(candidate({ candidateState: missingEyes }), documentOf(state()))
    ).toContain('缺少必需角色')
  })

  it('blocks candidates whose validation did not pass', () => {
    const invalid = { ...state(), validation: { passed: false, blockers: ['broken'], warnings: [] } }
    expect(
      layerCandidateAcceptBlockReason(candidate({ candidateState: invalid }), documentOf(state()))
    ).toContain('未通过图层验证')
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

describe('layer document parsing', () => {
  it('returns null for records that are not layer documents', () => {
    expect(readLayerDocumentState({ layerReadyArtAssetId: 'asset-1' })).toBeNull()
    expect(readLayerDocumentState(null)).toBeNull()
  })
})
