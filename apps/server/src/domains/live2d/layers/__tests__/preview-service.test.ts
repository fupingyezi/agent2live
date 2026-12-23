import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import type { Live2DLayerDocumentItem, Live2DLayerDocumentState } from '@agent2live/contracts'
import { LayerPreviewService, type LayerPreviewServiceDeps } from '../preview-service'

interface FakeAssets {
  contents: Map<string, Buffer>
  captured: Buffer[]
}

function fakeAssets(contents: Map<string, Buffer>): {
  assets: LayerPreviewServiceDeps['assets']
  state: FakeAssets
} {
  const state: FakeAssets = { contents, captured: [] }
  const assets = {
    openContent(assetId: string) {
      const bytes = contents.get(assetId)
      if (bytes === undefined) throw new Error(`missing fake asset ${assetId}`)
      return { bytes }
    },
    async ingestGenerated(input: { bytes: Buffer }) {
      state.captured.push(input.bytes)
      return {
        created: true,
        asset: { id: `ast_preview_${String(state.captured.length)}` }
      }
    }
  } as unknown as LayerPreviewServiceDeps['assets']
  return { assets, state }
}

function layer(
  id: string,
  role: Live2DLayerDocumentItem['role'],
  pixelAssetId: string
): Live2DLayerDocumentItem {
  return {
    id,
    name: id,
    role,
    bbox: [0, 0, 4, 4],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `${pixelAssetId}_preview`,
    pixelAssetId,
    locked: false
  }
}

function stateOf(items: Live2DLayerDocumentItem[]): Live2DLayerDocumentState {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 4,
    height: 4,
    bindingReadyPsdAssetId: 'psd_source',
    previewSpace: 'document',
    items,
    layerStates: [],
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

async function solidPng(color: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({
    create: { width: 4, height: 4, channels: 4, background: { ...color, alpha: 1 } }
  })
    .png()
    .toBuffer()
}

async function centerPixel(bytes: Buffer): Promise<{ r: number; g: number; b: number }> {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const offset = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 4
  return { r: data[offset] ?? 0, g: data[offset + 1] ?? 0, b: data[offset + 2] ?? 0 }
}

describe('LayerPreviewService compositing', () => {
  it('paints array order bottom-to-top so the last opaque layer wins', async () => {
    const contents = new Map<string, Buffer>([
      ['ast_red', await solidPng({ r: 220, g: 20, b: 20 })],
      ['ast_blue', await solidPng({ r: 20, g: 20, b: 220 })]
    ])
    const fake = fakeAssets(contents)
    const service = new LayerPreviewService({ assets: fake.assets })
    const result = await service.render({
      documentId: 'l2ddoc_preview',
      state: stateOf([layer('bottom', 'body', 'ast_red'), layer('top', 'face', 'ast_blue')]),
      operations: null
    })
    expect(result).toMatchObject({ width: 4, height: 4 })
    expect(fake.state.captured).toHaveLength(2)
    expect(await centerPixel(fake.state.captured[1]!)).toEqual({ r: 20, g: 20, b: 220 })
  })

  it('keeps the first array item underneath when only it is opaque', async () => {
    const contents = new Map<string, Buffer>([
      ['ast_red', await solidPng({ r: 220, g: 20, b: 20 })],
      ['ast_clear', await solidPng({ r: 20, g: 20, b: 220 })]
    ])
    const transparent = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    })
      .png()
      .toBuffer()
    contents.set('ast_clear', transparent)
    const fake = fakeAssets(contents)
    const service = new LayerPreviewService({ assets: fake.assets })
    await service.render({
      documentId: 'l2ddoc_preview',
      state: stateOf([layer('bottom', 'body', 'ast_red'), layer('top', 'face', 'ast_clear')]),
      operations: null
    })
    expect(await centerPixel(fake.state.captured[1]!)).toEqual({ r: 220, g: 20, b: 20 })
  })
})

describe('LayerPreviewService preview coordinate spaces', () => {
  async function pixelOf(bytes: Buffer, x: number, y: number): Promise<[number, number, number, number]> {
    const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const offset = (y * info.width + x) * 4
    return [data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0, data[offset + 3] ?? 0]
  }

  it('keeps a whole-canvas preview at the document origin even for a non-zero layer origin', async () => {
    const dot = await sharp({
      create: { width: 1, height: 1, channels: 4, background: { r: 220, g: 20, b: 20, alpha: 1 } }
    })
      .png()
      .toBuffer()
    const documentPreview = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    })
      .composite([{ input: dot, left: 0, top: 0 }])
      .png()
      .toBuffer()
    const fake = fakeAssets(new Map([['ast_document_preview', documentPreview]]))
    const service = new LayerPreviewService({ assets: fake.assets })
    const item: Live2DLayerDocumentItem = {
      id: 'face',
      name: 'face',
      role: 'face',
      bbox: [2, 2, 4, 4],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: 'ast_document_preview',
      locked: false
    }
    await service.render({
      documentId: 'l2ddoc_preview',
      state: { ...stateOf([item]), previewSpace: 'document' },
      operations: null
    })
    const rendered = fake.state.captured[0]!
    expect(await pixelOf(rendered, 0, 0)).toEqual([220, 20, 20, 255])
    expect(await pixelOf(rendered, 2, 2)).toEqual([0, 0, 0, 0])
  })

  it('places a layer-space preview at the layer bbox origin', async () => {
    const layerPreview = await solidPng({ r: 20, g: 20, b: 220 })
    const fake = fakeAssets(new Map([['ast_layer_preview', layerPreview]]))
    const service = new LayerPreviewService({ assets: fake.assets })
    const item: Live2DLayerDocumentItem = {
      id: 'face',
      name: 'face',
      role: 'face',
      bbox: [2, 2, 4, 4],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: 'ast_layer_preview',
      locked: false
    }
    await service.render({
      documentId: 'l2ddoc_preview',
      state: { ...stateOf([item]), previewSpace: 'layer' },
      operations: null
    })
    const rendered = fake.state.captured[0]!
    expect(await pixelOf(rendered, 0, 0)).toEqual([0, 0, 0, 0])
    expect(await pixelOf(rendered, 2, 2)).toEqual([20, 20, 220, 255])
  })
})

describe('LayerPreviewService changed-layer previews', () => {
  it('renders isolated previews for replaced and added candidate layers', async () => {
    const contents = new Map<string, Buffer>([
      ['ast_red', await solidPng({ r: 220, g: 20, b: 20 })],
      ['ast_blue', await solidPng({ r: 20, g: 20, b: 220 })],
      ['ast_green', await solidPng({ r: 20, g: 220, b: 20 })]
    ])
    const fake = fakeAssets(contents)
    const service = new LayerPreviewService({ assets: fake.assets })
    const added: Live2DLayerDocumentItem = {
      ...layer('top', 'face', 'ast_green'),
      visible: true,
      opacity: 1,
      locked: false
    }
    const result = await service.render({
      documentId: 'l2ddoc_preview',
      state: stateOf([layer('bottom', 'body', 'ast_red')]),
      operations: [
        {
          type: 'replace_layer_pixels',
          layerId: 'bottom',
          assetId: 'ast_blue',
          previewAssetId: 'ast_blue',
          width: 4,
          height: 4
        },
        { type: 'add_layer', layer: added }
      ]
    })
    expect(result.layerPreviews).toEqual([
      { layerId: 'bottom', assetId: 'ast_preview_3' },
      { layerId: 'top', assetId: 'ast_preview_4' }
    ])
    expect(await centerPixel(fake.state.captured[1]!)).toEqual({ r: 20, g: 220, b: 20 })
    expect(await centerPixel(fake.state.captured[2]!)).toEqual({ r: 20, g: 20, b: 220 })
    expect(await centerPixel(fake.state.captured[3]!)).toEqual({ r: 20, g: 220, b: 20 })
  })
})

describe('LayerPreviewService layer states', () => {
  it('composites neutral before and the active state after without changing the document', async () => {
    const contents = new Map<string, Buffer>([
      ['ast_base', await solidPng({ r: 220, g: 20, b: 20 })],
      ['ast_open', await solidPng({ r: 20, g: 20, b: 220 })],
      ['ast_closed', await solidPng({ r: 20, g: 220, b: 20 })]
    ])
    const fake = fakeAssets(contents)
    const service = new LayerPreviewService({ assets: fake.assets })
    const base = layer('base', 'face', 'ast_base')
    const openEyes = layer('eyes_open', 'eyes', 'ast_open')
    const closedEyes: Live2DLayerDocumentItem = {
      ...layer('eyes_closed', 'eyes', 'ast_closed'),
      visible: false,
      source: { kind: 'layer_state' }
    }
    const document: Live2DLayerDocumentState = {
      ...stateOf([base, openEyes, closedEyes]),
      layerStates: [
        {
          id: 'eyes.closed',
          label: '闭眼',
          showLayerIds: ['eyes_closed'],
          hideLayerIds: ['eyes_open'],
          source: 'auto',
          editRunId: 'l2drun_1'
        }
      ]
    }
    await service.render({
      documentId: 'l2ddoc_state_preview',
      state: document,
      operations: null,
      activeLayerStateId: 'eyes.closed'
    })
    expect(fake.state.captured).toHaveLength(2)
    expect(await centerPixel(fake.state.captured[0]!)).toEqual({ r: 20, g: 20, b: 220 })
    expect(await centerPixel(fake.state.captured[1]!)).toEqual({ r: 20, g: 220, b: 20 })
    expect(document.items.find((entry) => entry.id === 'eyes_closed')?.visible).toBe(false)
    expect(document.items.find((entry) => entry.id === 'eyes_open')?.visible).toBe(true)
  })
})

describe('LayerPreviewService facial frames', () => {
  it('reports protected-region changes when a state layer is stacked above an occluder', async () => {
    const contents = new Map<string, Buffer>([
      ['ast_face', await solidPng({ r: 240, g: 205, b: 180 })],
      ['ast_eyes', await solidPng({ r: 40, g: 110, b: 200 })],
      ['ast_glasses', await solidPng({ r: 36, g: 44, b: 60 })],
      ['ast_new', await solidPng({ r: 200, g: 20, b: 20 })]
    ])
    const fake = fakeAssets(contents)
    const service = new LayerPreviewService({ assets: fake.assets })
    const state = stateOf([
      layer('face', 'face', 'ast_face'),
      layer('eyes', 'eyes', 'ast_eyes'),
      layer('glasses', 'other', 'ast_glasses')
    ])
    const rendered = await service.renderFacial({
      documentId: 'l2ddoc_face',
      state,
      operations: [
        {
          type: 'add_layer',
          layer: {
            id: 'closed_lines',
            name: '闭眼·眼线',
            role: 'eyes',
            bbox: [0, 0, 4, 4],
            visible: false,
            opacity: 1,
            blendMode: 'normal',
            previewAssetId: 'ast_new',
            pixelAssetId: 'ast_new',
            locked: false,
            source: { kind: 'layer_state' }
          },
          afterLayerId: 'glasses'
        },
        {
          type: 'add_layer_state',
          state: {
            id: 'eyes.closed',
            label: '闭眼',
            showLayerIds: ['closed_lines'],
            hideLayerIds: ['eyes']
          }
        }
      ],
      activeLayerStateId: 'eyes.closed',
      hideLayerIds: ['eyes'],
      groupBbox: [0, 0, 4, 4],
      newLayerBboxes: [[0, 0, 4, 4]],
      occluderLayerIds: ['glasses']
    })
    expect(rendered.metrics.protectedChanged).toBeGreaterThan(0)
    expect(rendered.metrics.holes).toBe(0)
    expect(rendered.defaultAssetId).not.toBe(rendered.finalAssetId)
    expect(rendered.hiddenAssetId).not.toBe(rendered.finalAssetId)
  })
})
