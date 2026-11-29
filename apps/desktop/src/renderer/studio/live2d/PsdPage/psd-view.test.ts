import { describe, expect, it } from 'vitest'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditRunDto } from '../api/types'
import type { PsdSelection } from './psd-store'
import {
  documentPointFromClient,
  documentPointToLayer,
  layerCandidateAcceptBlockReason,
  layerCandidateDiff,
  layerDrawOrigin,
  layerPointToDocument,
  layerSelectionOrigin,
  maskPngBlob,
  maskRgba,
  readLayerDocumentState,
  type MaskPngSurface
} from './psd-view'

function item(
  id: string,
  bbox: [number, number, number, number],
  pixelAssetId?: string
): Live2DLayerDocumentItem {
  return {
    id,
    name: id,
    role: 'other',
    bbox,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `preview-${id}`,
    locked: false,
    ...(pixelAssetId === undefined ? {} : { pixelAssetId })
  }
}

function state(items: Live2DLayerDocumentItem[] = [item('body', [0, 0, 32, 32])]): Live2DLayerDocumentState {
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
