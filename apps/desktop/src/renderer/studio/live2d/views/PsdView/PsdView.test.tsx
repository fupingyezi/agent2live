// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import type { Live2DLayerDocumentItem } from '@agent2live/contracts'
import type { Live2DDocumentDto, Live2DEditOperationDto, Live2DEditRunDto } from '../../api/types'

const queryApi = vi.hoisted(() => ({
  listLive2DDocuments: vi.fn(),
  getLive2DDocument: vi.fn(),
  listLive2DOperations: vi.fn(),
  listLayerAgentRuns: vi.fn()
}))

vi.mock('../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  patchLive2DDocument: vi.fn(),
  undoLive2DDocument: vi.fn(),
  redoLive2DDocument: vi.fn(),
  acceptEditRun: vi.fn(),
  rejectEditRun: vi.fn(),
  startLayerAgentRun: vi.fn()
}))

vi.mock('../../api/mutations', () => mutationApi)

const studioApi = vi.hoisted(() => ({
  uploadAsset: vi.fn(),
  getAssetContent: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...studioApi
}))

vi.mock('@studio/hooks', () => ({
  useAssetUrl: (assetId: string | null) => ({
    url: assetId === null ? null : `blob:${assetId}`,
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
}))

vi.mock('../../components/assistant/AgentRunPanel', async () => {
  const react = await import('react')
  return {
    AgentRunPanel: ({ runId, title }: { runId: string; title?: string }) =>
      react.createElement('section', { 'data-testid': `agent-run-panel-${runId}` }, title ?? 'Agent 运行')
  }
})

import { PsdView } from './PsdView'
import { usePsdStore } from './psd-store'

function fakeCanvasContext(): CanvasRenderingContext2D {
  const context = {
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    putImageData: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })),
    createImageData: (width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height
    }),
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1
  }
  return context as unknown as CanvasRenderingContext2D
}

Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  value: () => fakeCanvasContext()
})

Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
  configurable: true,
  value(callback: BlobCallback) {
    callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
  }
})

interface LayerSeed {
  id: string
  role: Live2DLayerDocumentItem['role']
  name?: string
  bbox: [number, number, number, number]
  locked?: boolean
}

function layerItem(seed: LayerSeed): Live2DLayerDocumentItem {
  return {
    id: seed.id,
    name: seed.name ?? seed.id,
    role: seed.role,
    bbox: seed.bbox,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: `preview-${seed.id}`,
    locked: seed.locked ?? false
  }
}

let items: Live2DLayerDocumentItem[]

let currentRowVersion: number

let currentContentHash: string

let operationList: Live2DEditOperationDto[]

let layerCandidates: Live2DEditRunDto[]

let operationSequence: number

function layerState(): Record<string, unknown> {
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

function layersDocument(): Live2DDocumentDto {
  return {
    id: 'doc-layers',
    live2dProjectVersionId: 'l2dv-1',
    kind: 'layers',
    state: layerState(),
    contentHash: currentContentHash,
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: currentRowVersion
  }
}

function operation(status: Live2DEditOperationDto['status']): Live2DEditOperationDto {
  operationSequence += 1
  return {
    id: `op-${String(operationSequence)}`,
    documentId: 'doc-layers',
    sequence: operationSequence,
    source: 'manual',
    status,
    resultRowVersion: 4,
    createdAt: '2026-11-29T01:00:00.000Z',
    undoneAt: status === 'undone' ? 1 : null
  }
}

function candidateState(overrides: { faceOpacity?: number } = {}): Record<string, unknown> {
  return {
    ...layerState(),
    items: items.map((item) =>
      item.id === 'face' && overrides.faceOpacity !== undefined
        ? { ...item, opacity: overrides.faceOpacity }
        : item
    )
  }
}

function candidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'cand-1',
    agentRunId: 'agent-run-1',
    documentId: 'doc-layers',
    intent: '让脸更柔和',
    operationSource: 'ai',
    status: 'preview_ready',
    proposalSchema: 'live2d-layer-agent-proposal/1',
    proposalHash: 'a'.repeat(64),
    baseRowVersion: currentRowVersion,
    baseContentHash: currentContentHash,
    context: { targetLayerIds: ['face'] },
    candidateState: candidateState(),
    beforeAssetIds: ['asset-before'],
    afterAssetIds: ['asset-after'],
    evidence: { summary: '降低脸部透明度饱和', operationCount: 1 },
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

function defaultItems(): Live2DLayerDocumentItem[] {
  return [
    layerItem({ id: 'body', role: 'body', name: '身体', bbox: [0, 0, 32, 32] }),
    layerItem({ id: 'face', role: 'face', name: '脸', bbox: [10, 20, 18, 24] }),
    layerItem({ id: 'eyes', role: 'eyes', name: '眼睛', bbox: [12, 21, 16, 23] }),
    layerItem({ id: 'mouth', role: 'mouth', name: '嘴', bbox: [13, 22, 15, 23] })
  ]
}

beforeEach(() => {
  usePsdStore.getState().reset()
  items = defaultItems()
  currentRowVersion = 4
  currentContentHash = 'hash-1'
  operationSequence = 0
  operationList = [operation('applied')]
  layerCandidates = []

  queryApi.listLive2DDocuments.mockReset().mockResolvedValue([layersDocument()])
  queryApi.getLive2DDocument.mockReset().mockImplementation(async () => layersDocument())
  queryApi.listLive2DOperations.mockReset().mockImplementation(async () => operationList)
  queryApi.listLayerAgentRuns.mockReset().mockImplementation(async () => layerCandidates)
  studioApi.uploadAsset.mockReset().mockResolvedValue({ id: 'mask-asset' })
  studioApi.getAssetContent.mockReset().mockRejectedValue(new Error('no canvas assets in this test'))

  mutationApi.patchLive2DDocument
    .mockReset()
    .mockImplementation(async (documentId: string, state: Record<string, unknown>, rowVersion: number) => {
      currentRowVersion = rowVersion + 1
      currentContentHash = `hash-${String(currentRowVersion)}`
      return {
        ...layersDocument(),
        id: documentId,
        state,
        rowVersion: currentRowVersion,
        contentHash: currentContentHash
      }
    })
  mutationApi.undoLive2DDocument.mockReset().mockImplementation(async () => {
    operationList = [operation('undone')]
    return layersDocument()
  })
  mutationApi.redoLive2DDocument.mockReset().mockImplementation(async () => {
    operationList = [operation('applied')]
    return layersDocument()
  })
  mutationApi.acceptEditRun.mockReset().mockImplementation(async () => {
    currentRowVersion += 1
    currentContentHash = `hash-${String(currentRowVersion)}`
    return layersDocument()
  })
  mutationApi.rejectEditRun.mockReset().mockImplementation(async () => candidate())
  mutationApi.startLayerAgentRun.mockReset().mockResolvedValue({ agentRunId: 'run-mask-1' })
})

afterEach(() => {
  cleanup()
})

function renderPage(props: Partial<React.ComponentProps<typeof PsdView>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/characters/chr_1/live2d?stage=psd']}>
        <PsdView characterId="chr_1" projectId="l2d_1" versionId="l2dv_1" versionNumber={1} {...props} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

/** 构造只含 PNG 签名与 IHDR 宽高的文件；服务端与客户端都只需读取这两个字段。 */
function pngFile(width: number, height: number, type = 'image/png'): File {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const header = new DataView(bytes.buffer)
  header.setUint32(16, width)
  header.setUint32(20, height)
  return new File([bytes], 'pixels.png', { type })
}

function selectFile(input: HTMLElement, file: File): void {
  fireEvent.change(input, { target: { files: [file] } })
}

async function waitForPage(): Promise<void> {
  await screen.findByTestId('psd-page')
  await waitFor(() => {
    expect(usePsdStore.getState().documentId).toBe('doc-layers')
  })
}

describe('PsdView', () => {
  it('enables undo and redo from the server operation history', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const undo = screen.getByRole('button', { name: '撤销' })
    const redo = screen.getByRole('button', { name: '重做' })
    expect(undo).toBeEnabled()
    expect(redo).toBeDisabled()

    await user.click(undo)

    await waitFor(() => {
      expect(mutationApi.undoLive2DDocument).toHaveBeenCalledWith('doc-layers', 4)
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '重做' })).toBeEnabled()
    })
    expect(screen.getByRole('button', { name: '撤销' })).toBeDisabled()
  })

  it('disables layer edits and AI targeting for a locked layer while keeping unlock available', async () => {
    items = defaultItems().map((item) => (item.id === 'face' ? { ...item, locked: true } : item))
    renderPage()
    await waitForPage()

    const row = screen.getByTestId('layer-row-face')
    expect(within(row).getByLabelText('重命名图层 脸')).toBeDisabled()
    expect(within(row).getByLabelText('不透明度 脸')).toBeDisabled()
    expect(within(row).getByRole('button', { name: '上移图层 脸' })).toBeDisabled()
    expect(within(row).getByRole('button', { name: '删除图层 脸' })).toBeDisabled()
    expect(within(row).getByRole('button', { name: '隐藏图层 脸' })).toBeDisabled()
    expect(within(row).getByTestId('layer-pixels-face')).toBeDisabled()
    expect(within(row).getByRole('button', { name: '解锁图层 脸' })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: '目标图层 脸' })).toBeDisabled()
  })

  it('refuses to accept a candidate whose base document version moved on', async () => {
    layerCandidates = [candidate({ baseRowVersion: 3 })]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(within(card).getByRole('button', { name: '接受候选' })).toBeDisabled()
    expect(within(card).getByText(/旧的图层版本/)).toBeInTheDocument()
  })

  it('renders intent, affected layers, changed pixels and the before/after comparison', async () => {
    layerCandidates = [
      candidate({
        candidateState: candidateState({ faceOpacity: 0.5 }),
        evidence: { summary: '柔化脸部叠层', operationCount: 1 }
      })
    ]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(within(card).getByText('让脸更柔和')).toBeInTheDocument()
    expect(within(card).getByText(/影响图层：脸/)).toBeInTheDocument()
    expect(within(card).getByText('变化像素（包围盒估算）：32')).toBeInTheDocument()
    expect(within(card).getByRole('img', { name: '修改前' })).toHaveAttribute('src', 'blob:asset-before')
    expect(within(card).getByRole('img', { name: '修改后' })).toHaveAttribute('src', 'blob:asset-after')
    expect(within(card).getByRole('button', { name: '接受候选' })).toBeEnabled()
  })

  it('uploads the current selection mask and starts a layer agent run for the chosen targets', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '全选' }))
    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: '目标图层 脸' })).toBeChecked()
    })

    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '让脸更柔和' } })
    await user.click(screen.getByRole('button', { name: '开始 AI 优化' }))

    await waitFor(() => {
      expect(studioApi.uploadAsset).toHaveBeenCalledTimes(1)
    })
    expect(studioApi.uploadAsset.mock.calls[0]![0]).toBeInstanceOf(File)
    await waitFor(() => {
      expect(mutationApi.startLayerAgentRun).toHaveBeenCalledWith('doc-layers', {
        intent: '让脸更柔和',
        selectionMaskAssetId: 'mask-asset',
        targetLayerIds: ['face'],
        expectedDocumentRowVersion: 4
      })
    })
    expect(await screen.findByTestId('agent-run-panel-run-mask-1')).toBeInTheDocument()
  })

  it('moves the selection preview with arrow keys and cancels it with Escape', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '全选' }))
    await user.click(screen.getByRole('button', { name: '收缩选区' }))
    const contracted = usePsdStore.getState().selection
    expect(contracted?.mask[0]).toBe(0)

    const canvas = screen.getByTestId('psd-canvas')
    canvas.focus()
    expect(document.activeElement).toBe(canvas)

    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    expect(usePsdStore.getState().selectionPreview?.mask[1 * 8 + 7]).toBe(1)
    expect(usePsdStore.getState().selection?.mask[1 * 8 + 7]).toBe(0)

    fireEvent.keyDown(canvas, { key: 'Escape' })
    expect(usePsdStore.getState().selectionPreview).toBeNull()
    expect(usePsdStore.getState().selection?.mask[1 * 8 + 7]).toBe(0)

    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    fireEvent.keyDown(canvas, { key: 'Enter' })
    expect(usePsdStore.getState().selectionPreview).toBeNull()
    expect(usePsdStore.getState().selection?.mask[1 * 8 + 7]).toBe(1)
  })

  it('submits one patch per committed drag', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const opacity = screen.getByLabelText('不透明度 脸')
    fireEvent.change(opacity, { target: { value: '20' } })
    fireEvent.change(opacity, { target: { value: '40' } })
    fireEvent.change(opacity, { target: { value: '30' } })
    expect(usePsdStore.getState().pending).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: '提交修改' }))

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    const [documentId, state, rowVersion, operations] = mutationApi.patchLive2DDocument.mock.calls[0]!
    expect(documentId).toBe('doc-layers')
    expect(rowVersion).toBe(4)
    expect(operations).toEqual([{ type: 'set_opacity', layerId: 'face', opacity: 0.3 }])
    const committedItems = (state as { items: Live2DLayerDocumentItem[] }).items
    expect(committedItems.find((item) => item.id === 'face')?.opacity).toBeCloseTo(0.3)
    expect(usePsdStore.getState().dirty).toBe(false)
  })

  it('moves layers toward the top by increasing their state index', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const row = screen.getByTestId('layer-row-face')
    await user.click(within(row).getByRole('button', { name: '上移图层 脸' }))

    expect(usePsdStore.getState().pending).toEqual([{ type: 'reorder_layer', layerId: 'face', toIndex: 2 }])
    expect(usePsdStore.getState().draft?.items.map((item) => item.id)).toEqual([
      'body',
      'eyes',
      'face',
      'mouth'
    ])

    fireEvent.keyDown(row, { key: 'ArrowUp', altKey: true })
    expect(usePsdStore.getState().pending).toEqual([{ type: 'reorder_layer', layerId: 'face', toIndex: 3 }])

    fireEvent.keyDown(row, { key: 'ArrowDown', altKey: true })
    expect(usePsdStore.getState().pending).toEqual([{ type: 'reorder_layer', layerId: 'face', toIndex: 2 }])
  })

  it('creates a transparent document-sized layer through asset upload', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '新增图层' }))

    await waitFor(() => {
      expect(studioApi.uploadAsset).toHaveBeenCalledTimes(1)
    })
    expect(studioApi.uploadAsset.mock.calls[0]![0]).toBeInstanceOf(File)
    const draft = usePsdStore.getState().draft
    const added = draft?.items.at(-1)
    expect(added).toMatchObject({
      name: '新增图层 5',
      role: 'other',
      bbox: [0, 0, 32, 32],
      visible: true,
      opacity: 1,
      locked: false,
      previewAssetId: 'mask-asset',
      pixelAssetId: 'mask-asset'
    })
    expect(usePsdStore.getState().pending).toEqual([{ type: 'add_layer', layer: added }])

    await user.click(screen.getByRole('button', { name: '提交修改' }))
    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.patchLive2DDocument.mock.calls[0]![3]).toEqual([{ type: 'add_layer', layer: added }])
  })

  it('replaces a layer with a PNG whose dimensions match the layer bbox', async () => {
    renderPage()
    await waitForPage()

    selectFile(screen.getByTestId('layer-pixels-face'), pngFile(8, 4))

    await waitFor(() => {
      expect(studioApi.uploadAsset).toHaveBeenCalledTimes(1)
    })
    expect(studioApi.uploadAsset.mock.calls[0]![0]).toBeInstanceOf(File)
    const face = usePsdStore.getState().draft?.items.find((item) => item.id === 'face')
    expect(face).toMatchObject({
      pixelAssetId: 'mask-asset',
      previewAssetId: 'mask-asset'
    })
    expect(usePsdStore.getState().pending).toEqual([
      {
        type: 'replace_layer_pixels',
        layerId: 'face',
        assetId: 'mask-asset',
        previewAssetId: 'mask-asset',
        width: 8,
        height: 4
      }
    ])
  })

  it('rejects a replacement PNG whose dimensions do not match the layer bbox', async () => {
    renderPage()
    await waitForPage()

    selectFile(screen.getByTestId('layer-pixels-face'), pngFile(7, 4))

    expect(await screen.findByRole('alert')).toHaveTextContent('不一致')
    expect(studioApi.uploadAsset).not.toHaveBeenCalled()
    expect(usePsdStore.getState().pending).toEqual([])
    expect(
      usePsdStore.getState().draft?.items.find((item) => item.id === 'face')?.pixelAssetId
    ).toBeUndefined()
  })

  it('rejects non-PNG replacement files before uploading', async () => {
    renderPage()
    await waitForPage()

    selectFile(
      screen.getByTestId('layer-pixels-face'),
      new File([new Uint8Array(24)], 'pixels.jpg', {
        type: 'image/jpeg'
      })
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('PNG')
    expect(studioApi.uploadAsset).not.toHaveBeenCalled()
  })

  it('reports dirty PSD drafts to the parent navigation guard', async () => {
    const onDirtyChange = vi.fn()
    renderPage({ onDirtyChange })
    await waitForPage()
    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenCalledWith(false)
    })

    fireEvent.change(screen.getByLabelText('不透明度 脸'), { target: { value: '40' } })

    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    })
  })

  it('adopts an accepted candidate and refreshes document, operations and candidate queries', async () => {
    const user = userEvent.setup()
    layerCandidates = [candidate()]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    await waitFor(() => {
      expect(queryApi.listLayerAgentRuns).toHaveBeenCalled()
    })
    const documentCalls = queryApi.getLive2DDocument.mock.calls.length
    const operationCalls = queryApi.listLive2DOperations.mock.calls.length
    const candidateCalls = queryApi.listLayerAgentRuns.mock.calls.length

    await user.click(within(card).getByRole('button', { name: '接受候选' }))

    await waitFor(() => {
      expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc-layers', 'cand-1', 4)
    })
    await waitFor(() => {
      expect(queryApi.getLive2DDocument.mock.calls.length).toBeGreaterThan(documentCalls)
      expect(queryApi.listLive2DOperations.mock.calls.length).toBeGreaterThan(operationCalls)
      expect(queryApi.listLayerAgentRuns.mock.calls.length).toBeGreaterThan(candidateCalls)
    })
  })
})
