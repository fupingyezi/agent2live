// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import {
  FACIAL_PART_GROUP_IDS,
  type AgentSessionMessage,
  type AgentRunStatus,
  type LayerOperation,
  type Live2DLayerDocumentItem
} from '@agent2live/contracts'
import { NotificationProvider } from '@agent2live/ui-kit'
import type {
  FacialPartsView,
  Live2DDocumentDto,
  Live2DEditOperationDto,
  Live2DEditRunDto,
  Live2DFacialExpressionResultDto
} from '../../../api/types'

const queryApi = vi.hoisted(() => ({
  listLive2DDocuments: vi.fn(),
  getLive2DDocument: vi.fn(),
  getLive2DVersion: vi.fn(),
  listLive2DOperations: vi.fn(),
  listLayerAgentRuns: vi.fn(),
  listFacialExpressionResults: vi.fn(),
  getFacialParts: vi.fn()
}))

vi.mock('../../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  patchLive2DDocument: vi.fn(),
  undoLive2DDocument: vi.fn(),
  redoLive2DDocument: vi.fn(),
  acceptEditRun: vi.fn(),
  rejectEditRun: vi.fn(),
  setLive2DStage: vi.fn(),
  startLayerAgentRun: vi.fn(),
  startLayerStateRun: vi.fn(),
  saveFacialParts: vi.fn()
}))

vi.mock('../../../api/mutations', () => mutationApi)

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

const chatApi = vi.hoisted(() => ({
  sessionId: 'ases_test' as string | null,
  runIds: ['agent-run-1'] as string[],
  messages: [] as AgentSessionMessage[],
  runStatus: null as AgentRunStatus | null,
  latestRunId: null as string | null
}))

vi.mock('@renderer/shared', async (importOriginal) => {
  const original = await importOriginal<typeof import('@renderer/shared')>()
  const react = await import('react')
  return {
    ...original,
    useAgentSessions: () => {
      const [sessionId, setSessionId] = react.useState<string | null>(chatApi.sessionId)
      const [draft, setDraft] = react.useState('')
      const [submitted, setSubmitted] = react.useState<AgentSessionMessage[]>([])
      return {
        sessions: [],
        currentSessionId: sessionId,
        latestRunId: chatApi.latestRunId,
        currentSession:
          sessionId === null ? undefined : { id: sessionId, runs: chatApi.runIds.map((id) => ({ id })) },
        messages: sessionId === null ? [] : [...chatApi.messages, ...submitted],
        draft,
        setDraft,
        model: null,
        setModel: () => undefined,
        providers: [],
        providersLoading: false,
        selectSession: (id: string) => setSessionId(id),
        startNewSession: () => {
          setSubmitted([])
          setSessionId(null)
        },
        commitSend: (id: string, input?: { runId: string; text: string }) => {
          if (input)
            setSubmitted((current) => [
              ...current,
              {
                id: `local-input:${input.runId}`,
                role: 'user',
                source: 'input',
                runId: input.runId,
                text: input.text,
                at: Date.now()
              }
            ])
          setSessionId(id)
          setDraft('')
        },
        refresh: async () => undefined,
        renameSession: async () => undefined,
        archiveSession: async () => undefined,
        flushDraft: async () => undefined
      } as unknown as ReturnType<typeof original.useAgentSessions>
    }
  }
})

vi.mock('../../../components/assistant/AgentRunPanel', async () => {
  const react = await import('react')
  return {
    AgentRunPanel: ({
      runId,
      title,
      answer,
      answerContent,
      onRunStatusChange
    }: {
      runId: string
      title?: string
      answer?: string | null
      answerContent?: React.ReactNode
      onRunStatusChange?: (status: AgentRunStatus) => void
    }) => {
      react.useEffect(() => {
        if (chatApi.runStatus !== null) onRunStatusChange?.(chatApi.runStatus)
      }, [runId, chatApi.runStatus])
      return react.createElement(
        'section',
        { 'data-testid': `agent-run-panel-${runId}` },
        title ?? 'Agent 运行',
        answer ?? null,
        answerContent ?? null
      )
    }
  }
})

import { PsdView } from '../PsdView'
import { usePsdStore } from '../psd-store'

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
    strokeRect: vi.fn(),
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

/** jsdom 的 Event 构造器不保留 pointer 字段；用 MouseEvent 派生一个可派发的 PointerEvent。 */
class FakePointerEvent extends MouseEvent {
  readonly pointerId: number

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
  }
}

Object.defineProperty(window, 'PointerEvent', {
  configurable: true,
  value: FakePointerEvent
})

/** jsdom 的 Event 构造器不保留鼠标与 dataTransfer 字段；用 MouseEvent 派生可派发的拖拽事件。 */
class FakeDragEvent extends MouseEvent {
  readonly dataTransfer: DataTransfer | null

  constructor(type: string, init: DragEventInit = {}) {
    super(type, init)
    this.dataTransfer = init.dataTransfer ?? null
  }
}

Object.defineProperty(window, 'DragEvent', {
  configurable: true,
  value: FakeDragEvent
})

Object.defineProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect', {
  configurable: true,
  value: () => ({
    left: 0,
    top: 0,
    width: 32,
    height: 32,
    right: 32,
    bottom: 32,
    x: 0,
    y: 0,
    toJSON: () => ({})
  })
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

let layerStates: Record<string, unknown>[]

function layerState(): Record<string, unknown> {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 32,
    height: 32,
    bindingReadyPsdAssetId: 'psd-asset',
    items,
    ...(layerStates.length === 0 ? {} : { layerStates }),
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
    undoneAt: status === 'undone' ? '2026-11-29T01:00:00.000Z' : null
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
    resultId: 'default',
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
    candidateOperations: null,
    beforeAssetIds: ['asset-before'],
    afterAssetIds: ['asset-after'],
    evidence: { summary: '降低脸部透明度饱和', operationCount: 1 },
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

function stateCandidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  const operations: LayerOperation[] = [
    {
      type: 'add_layer',
      layer: {
        id: 'layer_closed',
        name: '闭眼',
        role: 'eyes',
        bbox: [12, 21, 16, 23],
        visible: false,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'asset-after',
        pixelAssetId: 'asset-after',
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
  ]
  return candidate({
    id: 'cand-state',
    resultId: 'eyes.closed',
    proposalSchema: 'live2d-layer-state/1',
    candidateState: null,
    candidateOperations: operations,
    context: { resultId: 'eyes.closed', kind: 'add_layer_state', label: '闭眼', source: 'auto' },
    evidence: { label: '闭眼', summary: '生成闭眼层' },
    beforeAssetIds: ['asset-before'],
    afterAssetIds: ['asset-after'],
    ...overrides
  })
}

function facialResult(
  overrides: Partial<Live2DFacialExpressionResultDto> = {}
): Live2DFacialExpressionResultDto {
  return {
    id: 'fr-1',
    agentRunId: 'agent-run-1',
    documentId: 'doc-layers',
    actionKey: 'eyes.closed',
    label: '闭眼',
    scope: 'eyes',
    required: true,
    order: 1,
    planVersion: 'facial-expression-plan/1:deadbeef',
    source: 'default',
    status: 'needs_confirmation',
    stage: 'completed',
    reason: null,
    retryable: false,
    candidateId: 'cand-state',
    materialSource: 'generated',
    evidence: {},
    dependencyFingerprint: 'd'.repeat(64),
    createdAt: '2026-11-29T02:00:00.000Z',
    updatedAt: '2026-11-29T02:00:00.000Z',
    ...overrides
  }
}

function facialPartsView(): FacialPartsView {
  return {
    parts: {
      schemaVersion: 'live2d-facial-parts/1',
      baseFingerprint: 'f'.repeat(64),
      groups: FACIAL_PART_GROUP_IDS.map((id) => ({
        id,
        replaceIds: id === 'eyes.left' ? ['eyes'] : id === 'mouth' ? ['mouth'] : [],
        protectedIds: [],
        unresolvedIds: [],
        evidence: [],
        confirmedSource: 'auto' as const,
        fingerprint: 'e'.repeat(64),
        bbox: null
      })),
      protectedIds: [],
      unresolvedIds: [],
      blockers: []
    },
    saved: false,
    rowVersion: null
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
  layerStates = []
  chatApi.sessionId = 'ases_test'
  chatApi.runIds = ['agent-run-1']
  Object.assign(chatApi, { messages: [], runStatus: null, latestRunId: null })

  queryApi.listLive2DDocuments.mockReset().mockResolvedValue([layersDocument()])
  queryApi.getLive2DDocument.mockReset().mockImplementation(async () => layersDocument())
  queryApi.getLive2DVersion.mockReset().mockResolvedValue({
    id: 'l2dv_1',
    live2dProjectId: 'l2d_1',
    parentVersionId: null,
    sourceArtVersionId: 'artv_1',
    sourceArtVersionNumber: 1,
    versionNumber: 1,
    stage: 'psd',
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: 3
  })
  queryApi.listLive2DOperations.mockReset().mockImplementation(async () => operationList)
  queryApi.listLayerAgentRuns.mockReset().mockImplementation(async () => layerCandidates)
  queryApi.listFacialExpressionResults.mockReset().mockResolvedValue([])
  queryApi.getFacialParts.mockReset().mockResolvedValue(facialPartsView())
  studioApi.uploadAsset.mockReset().mockResolvedValue({ id: 'mask-asset' })
  studioApi.getAssetContent.mockReset().mockRejectedValue(new Error('no canvas assets in this test'))

  mutationApi.patchLive2DDocument
    .mockReset()
    .mockImplementation(async (documentId: string, state: Record<string, unknown>, rowVersion: number) => {
      currentRowVersion = rowVersion + 1
      currentContentHash = `hash-${String(currentRowVersion)}`
      const submittedItems = state['items']
      if (Array.isArray(submittedItems)) items = submittedItems as Live2DLayerDocumentItem[]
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
  mutationApi.setLive2DStage.mockReset().mockImplementation(async () => ({
    id: 'l2dv_1',
    live2dProjectId: 'l2d_1',
    parentVersionId: null,
    sourceArtVersionId: 'artv_1',
    sourceArtVersionNumber: 1,
    versionNumber: 1,
    stage: 'rig',
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: 4
  }))
  mutationApi.startLayerAgentRun
    .mockReset()
    .mockResolvedValue({ agentRunId: 'run-mask-1', sessionId: 'ases-mask-1' })
  mutationApi.startLayerStateRun
    .mockReset()
    .mockResolvedValue({ agentRunId: 'run-state-1', sessionId: 'ases-state-1' })
  mutationApi.saveFacialParts.mockReset().mockResolvedValue(facialPartsView())
})

afterEach(() => {
  focusManager.setFocused(undefined)
  cleanup()
})

const LocationView: React.FC = () => {
  const location = useLocation()
  return <div data-testid="location-display">{`${location.pathname}${location.search}`}</div>
}

function renderPage(props: Partial<React.ComponentProps<typeof PsdView>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/characters/chr_1/live2d?stage=psd']}>
          <LocationView />
          <PsdView characterId="chr_1" projectId="l2d_1" versionId="l2dv_1" versionNumber={1} {...props} />
        </MemoryRouter>
      </QueryClientProvider>
    </NotificationProvider>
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

function selectLayer(name = '脸'): void {
  fireEvent.click(screen.getByRole('button', { name: `选择图层 ${name}` }))
}

function mockRowRect(row: HTMLElement): void {
  vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    bottom: 25,
    right: 120,
    width: 120,
    height: 25,
    toJSON: () => ({})
  })
}

function dragRow(source: HTMLElement, target: HTMLElement, position: 'before' | 'after'): void {
  mockRowRect(target)
  const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' }
  const clientY = position === 'before' ? 4 : 20
  fireEvent.dragStart(source, { dataTransfer })
  fireEvent.dragOver(target, { clientY, dataTransfer })
  fireEvent.drop(target, { clientY, dataTransfer })
}

async function waitForPage(): Promise<void> {
  await screen.findByTestId('psd-page')
  await waitFor(() => {
    expect(usePsdStore.getState().documentId).toBe('doc-layers')
  })
}

describe('PsdView', () => {
  it('reports a candidate read failure through a notification instead of the chat dock', async () => {
    queryApi.listLayerAgentRuns.mockRejectedValue(new Error('读取失败'))
    renderPage()
    await waitForPage()

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('改动读取失败')
    expect(screen.getByTestId('psd-page').querySelector('[role="alert"]')).toBeNull()
  })

  it('enables undo from the server operation history', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const undo = screen.getByRole('button', { name: '撤销一步' })
    expect(undo).toBeEnabled()

    await user.click(undo)

    await waitFor(() => {
      expect(mutationApi.undoLive2DDocument).toHaveBeenCalledWith('doc-layers', 4)
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '撤销一步' })).toBeDisabled()
    })
  })

  it('disables document edits and AI targeting for a locked layer while keeping preview and unlock available', async () => {
    items = defaultItems().map((item) => (item.id === 'face' ? { ...item, locked: true } : item))
    renderPage()
    await waitForPage()

    selectLayer()
    const row = screen.getByTestId('layer-row-face')
    expect(within(row).getByRole('button', { name: '隐藏图层 脸' })).toBeEnabled()
    expect(within(row).getByRole('button', { name: '解锁图层 脸' })).toBeEnabled()
    expect(screen.getByLabelText('替换当前图层像素')).toBeDisabled()
    expect(screen.getByLabelText('导入图层图片')).toBeEnabled()
  })

  it('blocks a candidate whose base document version moved on and explains why', async () => {
    layerCandidates = [candidate({ baseRowVersion: 3 })]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(within(card).queryByRole('button', { name: '接受改动' })).not.toBeInTheDocument()
    expect(within(card).getByText(/旧的图层内容/)).toBeInTheDocument()
    expect(within(card).queryByText('校验未通过')).not.toBeInTheDocument()
  })

  it('hides internal degraded task notices from the candidate card', async () => {
    layerCandidates = [
      candidate({
        context: { targetLayerIds: ['face'], degradedBy: ['arun_child_failed'] },
        candidateState: candidateState({ faceOpacity: 0.5 })
      })
    ]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(within(card).queryByText('部分子任务未完成，证据可能不完整。')).not.toBeInTheDocument()
  })

  it('renders intent, before/after evidence and the candidate actions without validation checks', async () => {
    const user = userEvent.setup()
    layerCandidates = [
      candidate({
        candidateState: candidateState({ faceOpacity: 0.5 }),
        candidateOperations: null,
        evidence: { summary: '柔化脸部叠层', operationCount: 1 }
      })
    ]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(screen.getByText('让脸更柔和')).toBeInTheDocument()
    expect(within(card).getByText('柔化脸部叠层')).toBeInTheDocument()
    expect(within(card).queryByTestId('layer-comparison')).not.toBeInTheDocument()
    expect(within(card).queryByRole('img', { name: '修改前' })).not.toBeInTheDocument()
    expect(within(card).queryByText('整体效果')).not.toBeInTheDocument()
    expect(within(card).queryByText('校验通过')).not.toBeInTheDocument()
    expect(within(card).queryByText('校验未通过')).not.toBeInTheDocument()
    expect(within(card).queryByLabelText('改动校验')).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '预览' })).toBeEnabled()
    expect(within(card).getByRole('button', { name: '接受改动' })).toBeEnabled()
    expect(within(card).queryByRole('button', { name: '微调' })).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '拒绝改动' })).toBeEnabled()

    await user.click(within(card).getByRole('button', { name: '预览' }))
    const previewDialog = await screen.findByRole('dialog', { name: '改动预览' })
    expect(within(previewDialog).getByRole('img', { name: '修改前' })).toHaveAttribute(
      'src',
      'blob:asset-before'
    )
    expect(within(previewDialog).getByRole('img', { name: '修改后' })).toHaveAttribute(
      'src',
      'blob:asset-after'
    )
    expect(within(previewDialog).getByTestId('layer-comparison')).toBeInTheDocument()

    const actionBar = screen.getByTestId('workbench-actions')
    expect(within(actionBar).getByRole('button', { name: '丢弃' })).toBeEnabled()
    expect(within(actionBar).getByRole('button', { name: '接受改动' })).toBeEnabled()
    expect(within(actionBar).queryByRole('button', { name: '返回图层' })).not.toBeInTheDocument()
    expect(within(actionBar).queryByRole('button', { name: '提交修改' })).not.toBeInTheDocument()
  })

  it('hides result cards that belong to another conversation', async () => {
    chatApi.runIds = ['other-run']
    layerCandidates = [
      candidate({ candidateState: candidateState({ faceOpacity: 0.5 }) }),
      stateCandidate({ id: 'cand-state-other' })
    ]
    renderPage()
    await waitForPage()

    expect(screen.queryByTestId('layer-candidate-cand-1')).not.toBeInTheDocument()
    expect(screen.queryByTestId('layer-candidate-cand-state-other')).not.toBeInTheDocument()
  })

  it('renders a result card inside its assistant message before the message actions', async () => {
    chatApi.messages = [
      {
        id: 'msg-user',
        role: 'user',
        source: 'input',
        text: 'intent=让脸更柔和',
        at: 1,
        runId: 'agent-run-1'
      },
      {
        id: 'msg-assistant',
        role: 'assistant',
        text: JSON.stringify({
          intent: '让脸更柔和',
          operations: [],
          evidence: { summary: '柔化脸部叠层' }
        }),
        at: 2,
        runId: 'agent-run-1'
      }
    ]
    layerCandidates = [candidate({ candidateState: candidateState({ faceOpacity: 0.5 }) })]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    const message = screen.getByText('柔化脸部叠层').closest('article')
    expect(message).not.toBeNull()
    expect(message).toContainElement(card)
    const toolbar = within(message!).getByRole('toolbar', { name: '消息操作' })
    expect(card.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('hides result cards in a new conversation', async () => {
    chatApi.sessionId = null
    layerCandidates = [candidate({ candidateState: candidateState({ faceOpacity: 0.5 }) })]
    renderPage()
    await waitForPage()

    expect(screen.queryByTestId('layer-candidate-cand-1')).not.toBeInTheDocument()
  })

  it('removes a rejected result card from the conversation', async () => {
    const user = userEvent.setup()
    layerCandidates = [candidate({ candidateState: candidateState({ faceOpacity: 0.5 }) })]
    mutationApi.rejectEditRun.mockImplementation(async (_documentId: string, editRunId: string) => {
      layerCandidates = layerCandidates.map((entry) =>
        entry.id === editRunId ? { ...entry, status: 'rejected' as const } : entry
      )
      return candidate({ status: 'rejected' })
    })
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    await user.click(within(card).getByRole('button', { name: '拒绝改动' }))

    await waitFor(() => {
      expect(screen.queryByTestId('layer-candidate-cand-1')).not.toBeInTheDocument()
    })
  })

  it('compares the original layer with the split product layers in the preview dialog', async () => {
    const user = userEvent.setup()
    const skirt: Live2DLayerDocumentItem = {
      ...layerItem({ id: 'skirt', role: 'clothes', name: '裙', bbox: [8, 26, 24, 32] }),
      previewAssetId: 'preview-skirt'
    }
    items = [...defaultItems(), skirt]
    layerCandidates = [
      candidate({
        context: { targetLayerIds: ['skirt'] },
        candidateState: {
          ...layerState(),
          items: [
            ...defaultItems(),
            {
              ...layerItem({ id: 'front', role: 'clothes', name: '前裙', bbox: [8, 26, 16, 32] }),
              previewAssetId: 'preview-front'
            },
            {
              ...layerItem({ id: 'back', role: 'clothes', name: '后裙', bbox: [8, 26, 16, 32] }),
              previewAssetId: 'preview-back'
            }
          ]
        }
      })
    ]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(within(card).queryByTestId('layer-comparison')).not.toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: '预览' }))
    const dialog = await screen.findByRole('dialog', { name: '改动预览' })
    const comparison = within(dialog).getByTestId('layer-comparison')
    expect(within(comparison).getByRole('img', { name: '原图层 · 裙' })).toHaveAttribute(
      'src',
      'blob:preview-skirt'
    )
    expect(within(comparison).getByRole('img', { name: '新增图层 · 前裙' })).toHaveAttribute(
      'src',
      'blob:preview-front'
    )
    expect(within(comparison).getByRole('img', { name: '新增图层 · 后裙' })).toHaveAttribute(
      'src',
      'blob:preview-back'
    )
  })

  it('omits the layer preview when a candidate has no product layers', async () => {
    const user = userEvent.setup()
    const skirt: Live2DLayerDocumentItem = {
      ...layerItem({ id: 'skirt', role: 'clothes', name: '裙', bbox: [8, 26, 24, 32] }),
      previewAssetId: 'preview-skirt'
    }
    items = [...defaultItems(), skirt]
    layerCandidates = [
      candidate({
        context: { targetLayerIds: ['skirt'] },
        candidateState: { ...layerState(), items: defaultItems() }
      })
    ]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(within(card).queryByTestId('layer-comparison')).not.toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: '预览' }))
    const dialog = await screen.findByRole('dialog', { name: '改动预览' })
    expect(within(dialog).queryByTestId('layer-comparison')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('没有产物图层')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('产物图层')).not.toBeInTheDocument()
    expect(within(dialog).getByText('暂无可预览的改动。')).toBeInTheDocument()
  })

  it('uploads the current selection mask and starts a layer agent run for the chosen targets', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '全选' }))
    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '让脸更柔和' } })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '开始 AI 优化' })).toBeEnabled()
    })
    await user.click(screen.getByRole('button', { name: '开始 AI 优化' }))

    await waitFor(() => {
      expect(studioApi.uploadAsset).toHaveBeenCalledTimes(1)
    })
    const maskFile = studioApi.uploadAsset.mock.calls[0]![0] as File
    expect(maskFile).toBeInstanceOf(File)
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

  it('sends a layer agent request without any layer or selection references', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    mutationApi.startLayerAgentRun.mockResolvedValueOnce({
      agentRunId: 'run-document-wide',
      sessionId: 'session-document-wide'
    })
    renderPage()
    await waitForPage()

    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '整理整张图的图层' } })
    const submit = screen.getByRole('button', { name: '开始 AI 优化' })
    expect(submit).toBeEnabled()
    await user.click(submit)

    await waitFor(() => {
      expect(mutationApi.startLayerAgentRun).toHaveBeenCalledWith('doc-layers', {
        intent: '整理整张图的图层',
        selectionMaskAssetId: null,
        targetLayerIds: [],
        expectedDocumentRowVersion: 4
      })
    })
  })

  it('starts a layer agent run without a pixel mask and treats selected layers as full targets', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    mutationApi.startLayerAgentRun.mockResolvedValueOnce({
      agentRunId: 'run-full-layer',
      sessionId: 'session-full-layer'
    })
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '选择图层 身体' }))
    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '调整整层明暗' } })

    const submit = screen.getByRole('button', { name: '开始 AI 优化' })
    expect(submit).toBeEnabled()
    await user.click(submit)

    await waitFor(() => {
      expect(mutationApi.startLayerAgentRun).toHaveBeenCalledWith('doc-layers', {
        intent: '调整整层明暗',
        selectionMaskAssetId: null,
        targetLayerIds: ['face', 'body'],
        expectedDocumentRowVersion: 4
      })
    })
    expect(studioApi.uploadAsset).not.toHaveBeenCalled()
  })

  it('sends a document-space selection across multiple selected layers', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '选择图层 身体' }))
    await user.click(screen.getByRole('button', { name: '矩形' }))
    const canvas = screen.getByTestId('psd-canvas')
    fireEvent.pointerDown(canvas, { button: 0, clientX: 0, clientY: 0, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 30, clientY: 30, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })
    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '跨层调整' } })
    await user.click(screen.getByRole('button', { name: '开始 AI 优化' }))

    await waitFor(() => {
      expect(mutationApi.startLayerAgentRun).toHaveBeenCalledWith('doc-layers', {
        intent: '跨层调整',
        selectionMaskAssetId: 'mask-asset',
        targetLayerIds: ['face', 'body'],
        expectedDocumentRowVersion: 4
      })
    })
  })

  it('shows a failed layer assistant start in the global notification region', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    mutationApi.startLayerAgentRun.mockRejectedValueOnce(new Error('图层助手启动失败'))
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '全选' }))
    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '让脸更柔和' } })
    await user.click(screen.getByRole('button', { name: '开始 AI 优化' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('图层助手启动失败')
    expect(screen.getByLabelText('AI 图层助手').querySelector('[role="alert"]')).toBeNull()
  })

  it('draws a rectangle selection and moves its preview with arrow keys', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '矩形' }))

    const canvas = screen.getByTestId('psd-canvas')
    fireEvent.pointerDown(canvas, { button: 0, clientX: 12, clientY: 21, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 16, clientY: 23, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })

    const selection = usePsdStore.getState().selection
    expect(selection).toMatchObject({ width: 32, height: 32 })
    expect(selection?.mask[21 * 32 + 12]).toBe(1)
    expect(selection?.mask[20 * 32 + 10]).toBe(0)
    const selectionStatus = screen.getByTestId('psd-selection-status')
    expect(selectionStatus).toHaveTextContent('(12,21–15,22)')
    expect(selectionStatus).not.toHaveTextContent('bbox')
    expect(selectionStatus).not.toHaveTextContent('当前层')

    canvas.focus()
    expect(document.activeElement).toBe(canvas)

    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    expect(usePsdStore.getState().selectionPreview?.mask[21 * 32 + 16]).toBe(1)
    expect(usePsdStore.getState().selection?.mask[21 * 32 + 16]).toBe(0)

    fireEvent.keyDown(canvas, { key: 'Escape' })
    expect(usePsdStore.getState().selectionPreview).toBeNull()
    expect(usePsdStore.getState().selection?.mask[21 * 32 + 16]).toBe(0)

    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    fireEvent.keyDown(canvas, { key: 'Enter' })
    expect(usePsdStore.getState().selectionPreview).toBeNull()
    expect(usePsdStore.getState().selection?.mask[21 * 32 + 16]).toBe(1)
  })

  it('does not expose blank layer creation but keeps image import available', async () => {
    renderPage()
    await waitForPage()

    expect(screen.queryByRole('button', { name: '新建' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '新增图层' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导入' })).toBeEnabled()
    expect(studioApi.uploadAsset).not.toHaveBeenCalled()
  })

  it('rejects a replacement PNG whose dimensions do not match the layer bbox', async () => {
    renderPage()
    await waitForPage()
    selectLayer()

    selectFile(screen.getByLabelText('替换当前图层像素'), pngFile(7, 4))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('不一致')
    expect(studioApi.uploadAsset).not.toHaveBeenCalled()
    expect(usePsdStore.getState().pending).toEqual([])
    expect(
      usePsdStore.getState().draft?.items.find((item) => item.id === 'face')?.pixelAssetId
    ).toBeUndefined()
  })

  it('rejects non-PNG replacement files before uploading', async () => {
    renderPage()
    await waitForPage()
    selectLayer()

    selectFile(
      screen.getByLabelText('替换当前图层像素'),
      new File([new Uint8Array(24)], 'pixels.jpg', {
        type: 'image/jpeg'
      })
    )

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('PNG')
    expect(studioApi.uploadAsset).not.toHaveBeenCalled()
  })

  it('recomposes the page into a layer tree, compact toolbar, canvas and assistant inspector', async () => {
    renderPage()
    await waitForPage()

    expect(screen.getByTestId('workbench-layout')).toHaveAttribute('data-context', 'open')
    expect(screen.getByTestId('workbench-layout')).toHaveAttribute('data-inspector', 'open')
    expect(screen.queryByTestId('stage-info-bar')).not.toBeInTheDocument()

    const context = screen.getByRole('complementary', { name: '页面上下文' })
    expect(within(context).getByTestId('layer-row-face')).toBeInTheDocument()

    const canvasCenter = screen.getByRole('main')
    expect(within(canvasCenter).getByTestId('psd-view-toolbar')).toBeInTheDocument()
    expect(within(canvasCenter).getByTestId('psd-canvas')).toBeInTheDocument()
    expect(within(canvasCenter).getByTestId('psd-selection-status')).toHaveTextContent('未建立选区')

    const inspector = screen.getByRole('complementary', { name: 'Inspector' })
    expect(within(inspector).getByRole('region', { name: 'AI 图层助手' })).toBeInTheDocument()
    const layerAssistantLine = screen.getByTestId('layer-assistant-line')
    expect(layerAssistantLine).toHaveTextContent('描述需要修改的内容。')
    expect(layerAssistantLine).not.toHaveTextContent(/[你我]|？|先|然后|并且|再/)

    const actionBar = screen.getByTestId('workbench-actions')
    expect(within(actionBar).queryByRole('button', { name: '导出 PSD' })).not.toBeInTheDocument()
  })

  it('starts with no selected layers and toggles multi-selection from layer clicks', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const face = screen.getByRole('button', { name: '选择图层 脸' })
    const body = screen.getByRole('button', { name: '选择图层 身体' })
    expect(face).toHaveAttribute('aria-pressed', 'false')
    expect(body).toHaveAttribute('aria-pressed', 'false')

    await user.click(face)
    await user.click(body)
    expect(face).toHaveAttribute('aria-pressed', 'true')
    expect(body).toHaveAttribute('aria-pressed', 'true')

    await user.click(face)
    expect(face).toHaveAttribute('aria-pressed', 'false')
    expect(body).toHaveAttribute('aria-pressed', 'true')
  })

  it('draws a lasso selection without selecting a layer first', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '套索' }))
    const canvas = screen.getByTestId('psd-canvas')
    fireEvent.pointerDown(canvas, { button: 0, clientX: 2, clientY: 2, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 20, clientY: 2, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 20, clientY: 20, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })

    expect(usePsdStore.getState().selection).toMatchObject({ width: 32, height: 32 })
  })

  it('keeps the layer assistant input free of redundant placeholder and hint text', async () => {
    renderPage()
    await waitForPage()

    const input = screen.getByLabelText('优化意图')
    expect(input).toHaveAttribute('placeholder', '描述修改内容')
    const composer = input.closest('[data-chat-composer-box]')
    expect(composer).not.toBeNull()
    expect(within(composer as HTMLElement).queryByText('先在图层面板选择目标图层')).not.toBeInTheDocument()
  })

  it('renders one removable reference chip per selected layer', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 脸' }))
    await user.click(screen.getByRole('button', { name: '选择图层 身体' }))

    const assistant = screen.getByRole('region', { name: 'AI 图层助手' })
    expect(within(assistant).getByText('图层 脸')).toBeInTheDocument()
    expect(within(assistant).getByText('图层 身体')).toBeInTheDocument()
    expect(within(assistant).queryByText('图层 脸 / 身体')).not.toBeInTheDocument()

    await user.click(within(assistant).getByRole('button', { name: '取消选择图层 脸' }))
    expect(screen.getByRole('button', { name: '选择图层 脸' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: '选择图层 身体' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('renders the design empty state when no layer document exists', async () => {
    queryApi.listLive2DDocuments.mockReset().mockResolvedValue([])
    renderPage()

    const page = await screen.findByTestId('psd-page')
    expect(page).toHaveAttribute('data-state', 'empty')
    expect(screen.queryByTestId('workbench-layout')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '载入图层文档' })).toBeInTheDocument()
    expect(screen.getByText('仅接受已保存的图层文档')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '选择图层文档' })).toHaveAttribute(
      'href',
      expect.stringContaining('stage=layers')
    )
  })

  it('treats an existing empty layer document as empty instead of invalid', async () => {
    queryApi.getLive2DDocument.mockReset().mockResolvedValue({
      ...layersDocument(),
      state: {}
    })
    renderPage()

    const page = await screen.findByTestId('psd-page')
    expect(page).toHaveAttribute('data-state', 'empty')
    expect(screen.getByRole('heading', { name: '载入图层文档' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新载入' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: '选择图层文档' })).toHaveAttribute(
      'href',
      expect.stringContaining('stage=layers')
    )
  })

  it('renders a distinct design error state when the layer document is unreadable', async () => {
    queryApi.getLive2DDocument.mockReset().mockResolvedValue({
      ...layersDocument(),
      state: { legacyLayerState: true }
    })
    renderPage()

    const page = await screen.findByTestId('psd-page')
    expect(page).toHaveAttribute('data-state', 'invalid')
    expect(screen.queryByTestId('workbench-layout')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重新载入图层' })).toBeInTheDocument()
    expect(screen.getByText('文档校验未通过，原图层未改动')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新载入' })).toBeInTheDocument()
  })

  it('removes duplicate header actions and manual layer creation controls', async () => {
    renderPage()
    await waitForPage()

    expect(screen.getByRole('img', { name: '图层缩略图 脸' })).toBeInTheDocument()
    const layerCard = screen.getByRole('region', { name: '图层' })
    expect(within(layerCard).queryByRole('button', { name: '新增图层' })).not.toBeInTheDocument()
    expect(within(layerCard).queryByRole('button', { name: '筛选' })).not.toBeInTheDocument()
    expect(within(layerCard).queryByLabelText('筛选图层')).not.toBeInTheDocument()
    expect(within(layerCard).queryByRole('button', { name: '新建' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导入' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '替换' })).toBeInTheDocument()
  })

  it('renders the compact selection toolbar labels and switches tools with the M shortcut', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    for (const name of ['魔棒', '套索', '多边形', '矩形', '加选', '减选', '交集', '反选']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getByLabelText('容差')).toHaveValue('24')
    expect(screen.getByRole('button', { name: '连续' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '扩边 2px' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '收边 2px' })).toBeInTheDocument()

    const wand = screen.getByRole('button', { name: '魔棒' })
    wand.focus()
    fireEvent.keyDown(wand, { key: 'm' })
    expect(screen.getByRole('button', { name: '矩形' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: '套索' }))
    expect(screen.getByRole('button', { name: '套索' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('opens the candidate preview from its review card without switching the canvas', async () => {
    const user = userEvent.setup()
    layerCandidates = [candidate()]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    await user.click(within(card).getByRole('button', { name: '预览' }))
    const dialog = await screen.findByRole('dialog', { name: '改动预览' })
    expect(within(dialog).getByRole('img', { name: '修改前' })).toHaveAttribute('src', 'blob:asset-before')
    expect(within(dialog).getByRole('img', { name: '修改后' })).toHaveAttribute('src', 'blob:asset-after')
    expect(screen.queryByTestId('psd-candidate-canvas')).not.toBeInTheDocument()
  })

  it('keeps stale evidence visible in the preview dialog and replaces accept with regenerate guidance', async () => {
    const user = userEvent.setup()
    layerCandidates = [candidate({ status: 'stale' })]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(within(card).queryByRole('img', { name: '修改前' })).not.toBeInTheDocument()
    expect(within(card).queryByRole('img', { name: '修改后' })).not.toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: '接受改动' })).not.toBeInTheDocument()
    expect(within(card).getByText(/重新生成/)).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: '微调' })).not.toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: '继续微调' })).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '拒绝改动' })).toBeEnabled()
    await user.click(within(card).getByRole('button', { name: '预览' }))
    const dialog = await screen.findByRole('dialog', { name: '改动预览' })
    expect(within(dialog).getByRole('img', { name: '修改前' })).toBeInTheDocument()
    expect(within(dialog).getByRole('img', { name: '修改后' })).toBeInTheDocument()
  })

  it('allows accepting a candidate with out-of-target changes and hides validation notices', async () => {
    const user = userEvent.setup()
    layerCandidates = [
      candidate({
        context: { targetLayerIds: ['eyes'] },
        candidateState: candidateState({ faceOpacity: 0.5 }),
        candidateOperations: null,
        afterAssetIds: ['asset-after']
      })
    ]
    renderPage()
    await waitForPage()

    const card = await screen.findByTestId('layer-candidate-cand-1')
    expect(screen.queryByTestId('psd-candidate-status')).not.toBeInTheDocument()
    expect(within(card).queryByText('校验未通过')).not.toBeInTheDocument()
    expect(within(card).queryByText(/越界改动/)).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '接受改动' })).toBeEnabled()
    expect(screen.getByTestId('psd-action-accept')).toBeEnabled()
    await user.click(within(card).getByRole('button', { name: '接受改动' }))
    await waitFor(() => expect(mutationApi.acceptEditRun).toHaveBeenCalledTimes(1))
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

    await user.click(within(card).getByRole('button', { name: '接受改动' }))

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

describe('PsdView layer drag reorder', () => {
  it('reorders layers by dragging above a row and commits the new order', async () => {
    renderPage()
    await waitForPage()

    const source = screen.getByTestId('layer-row-body')
    const target = screen.getByTestId('layer-row-mouth')
    mockRowRect(target)
    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' }
    fireEvent.dragStart(source, { dataTransfer })
    fireEvent.dragOver(target, { clientY: 4, dataTransfer })

    expect(source).toHaveAttribute('data-dragging', 'true')
    expect(target).toHaveAttribute('data-drop', 'before')

    fireEvent.drop(target, { clientY: 4, dataTransfer })

    expect(target).not.toHaveAttribute('data-drop')
    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.patchLive2DDocument.mock.calls[0]![3]).toEqual([
      { type: 'reorder_layer', layerId: 'body', toIndex: 3 }
    ])
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })
    expect(usePsdStore.getState().pending).toEqual([])
    expect(usePsdStore.getState().draft?.items.map((item) => item.id)).toEqual([
      'face',
      'eyes',
      'mouth',
      'body'
    ])
  })

  it('moves a layer to the bottom when dropped below the lowest row', async () => {
    renderPage()
    await waitForPage()

    dragRow(screen.getByTestId('layer-row-face'), screen.getByTestId('layer-row-body'), 'after')

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.patchLive2DDocument.mock.calls[0]![3]).toEqual([
      { type: 'reorder_layer', layerId: 'face', toIndex: 0 }
    ])
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })
    expect(usePsdStore.getState().draft?.items.map((item) => item.id)).toEqual([
      'face',
      'body',
      'eyes',
      'mouth'
    ])
  })

  it('does not drag a locked layer', async () => {
    items = defaultItems().map((item) => (item.id === 'face' ? { ...item, locked: true } : item))
    renderPage()
    await waitForPage()

    const source = screen.getByTestId('layer-row-face')
    const target = screen.getByTestId('layer-row-mouth')
    expect(source).toHaveAttribute('draggable', 'false')

    dragRow(source, target, 'before')

    expect(target).not.toHaveAttribute('data-drop')
    expect(usePsdStore.getState().pending).toEqual([])
    expect(mutationApi.patchLive2DDocument).not.toHaveBeenCalled()
  })
})

describe('PsdView cut path', () => {
  it('draws a cut path, requires a front-side click and sends it with the run', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '选择图层 身体' }))
    await user.click(screen.getByRole('button', { name: '切分线' }))
    const canvas = screen.getByTestId('psd-canvas')
    fireEvent.pointerDown(canvas, { button: 0, clientX: 16, clientY: 2, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 16, clientY: 16, pointerId: 1 })
    fireEvent.pointerMove(canvas, { clientX: 16, clientY: 30, pointerId: 1 })
    fireEvent.pointerUp(canvas, { pointerId: 1 })

    expect(screen.getByTestId('psd-cut-path-status')).toHaveTextContent('待选前片')
    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '按切分线拆分' } })
    const submit = screen.getByRole('button', { name: '开始 AI 优化' })
    expect(submit).toBeDisabled()

    fireEvent.pointerDown(canvas, { button: 0, clientX: 8, clientY: 16, pointerId: 2 })
    expect(screen.getByTestId('psd-cut-path-status')).toHaveTextContent('前片已选')
    expect(submit).toBeEnabled()
    await user.click(submit)

    await waitFor(() => {
      expect(mutationApi.startLayerAgentRun).toHaveBeenCalledWith('doc-layers', {
        intent: '按切分线拆分',
        selectionMaskAssetId: null,
        cutPath: {
          targetLayerId: 'body',
          points: [
            { x: 16, y: 2 },
            { x: 16, y: 16 },
            { x: 16, y: 30 }
          ],
          frontPoint: { x: 8, y: 16 }
        },
        targetLayerIds: ['body'],
        expectedDocumentRowVersion: 4
      })
    })
    expect(studioApi.uploadAsset).not.toHaveBeenCalled()
  })
})

describe('PsdView layer states', () => {
  it('switches preview states from the canvas bar without writing the document', async () => {
    const user = userEvent.setup()
    items = [
      ...defaultItems(),
      {
        ...layerItem({ id: 'eyes_closed', role: 'eyes', name: '闭眼', bbox: [12, 21, 16, 23] }),
        visible: false,
        source: { kind: 'layer_state' }
      }
    ]
    layerStates = [
      {
        id: 'eyes.closed',
        label: '闭眼',
        showLayerIds: ['eyes_closed'],
        hideLayerIds: ['eyes'],
        source: 'auto',
        editRunId: 'run-state'
      }
    ]
    renderPage()
    await waitForPage()

    const switcher = screen.getByTestId('layer-state-switch')
    const neutral = within(switcher).getByRole('button', { name: '中性' })
    const closed = within(switcher).getByRole('button', { name: '闭眼' })
    expect(neutral).toHaveAttribute('aria-pressed', 'true')
    expect(closed).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('layer-row-eyes_closed')).not.toBeInTheDocument()
    expect(screen.getByTestId('layer-count-summary')).toHaveTextContent('5 层')

    await user.click(closed)
    expect(closed).toHaveAttribute('aria-pressed', 'true')
    expect(neutral).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('layer-row-eyes_closed')).toBeInTheDocument()
    expect(screen.getByTestId('layer-row-eyes')).toHaveAttribute('data-state-hidden', 'true')
    expect(mutationApi.patchLive2DDocument).not.toHaveBeenCalled()
  })

  it('shows a red dot for pending state candidates and previews and accepts them separately', async () => {
    const user = userEvent.setup()
    const pending = stateCandidate({ agentRunId: 'auto-state-run' })
    chatApi.runIds = ['agent-run-1', 'auto-state-run']
    layerCandidates = [pending]
    renderPage()
    await waitForPage()

    const pendingButton = await screen.findByTestId('layer-state-pending-eyes.closed')
    expect(pendingButton).toHaveAttribute('data-pending', 'true')
    expect(pendingButton).toHaveTextContent('闭眼')
    expect(within(pendingButton).getByText('', { selector: 'span' })).toBeInTheDocument()
    const card = await screen.findByTestId(`layer-candidate-${pending.id}`)
    expect(within(card).getByRole('heading', { name: '闭眼' })).toBeInTheDocument()
    expect(within(card).getByText('生成闭眼层')).toBeInTheDocument()
    expect(within(card).queryByRole('img', { name: '当前（中性）' })).not.toBeInTheDocument()
    expect(within(card).queryByRole('img', { name: '修改后' })).not.toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: '预览' }))
    const dialog = await screen.findByRole('dialog', { name: '闭眼' })
    expect(within(dialog).getByRole('img', { name: '当前（中性）' })).toHaveAttribute(
      'src',
      'blob:asset-before'
    )
    expect(within(dialog).getByRole('img', { name: '修改后' })).toHaveAttribute('src', 'blob:asset-after')
    await user.keyboard('{Escape}')
    await user.click(pendingButton)
    expect(screen.getByTestId('psd-candidate-canvas')).toBeInTheDocument()
    const accept = screen.getByTestId('psd-action-accept')
    expect(accept).toBeEnabled()
    await user.click(accept)
    await waitFor(() => {
      expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc-layers', pending.id, 4)
    })
  })

  it('does not render failed state candidates', async () => {
    const ready = stateCandidate({ id: 'cand-ready', resultId: 'eyes.closed' })
    layerCandidates = [
      stateCandidate({
        id: 'cand-failed',
        resultId: 'smile',
        status: 'failed',
        candidateOperations: null,
        context: { resultId: 'smile', kind: 'add_layer_state', label: '微笑', source: 'auto' },
        evidence: { label: '微笑', failureReason: '缺少微笑参考图' },
        beforeAssetIds: [],
        afterAssetIds: []
      }),
      ready
    ]
    renderPage()
    await waitForPage()

    await screen.findByTestId('layer-state-pending-eyes.closed')
    expect(screen.queryByTestId('layer-state-pending-smile')).not.toBeInTheDocument()
    expect(screen.queryByTestId('layer-candidate-cand-failed')).not.toBeInTheDocument()
    expect(screen.queryByText('缺少微笑参考图')).not.toBeInTheDocument()
  })

  it('starts one-click face expression generation through the layer state run endpoint', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    renderPage()
    await waitForPage()

    const action = screen.getByRole('button', { name: '一键生成脸部表情' })
    expect(action).toBeEnabled()
    expect(action.parentElement?.firstElementChild).toBe(action)
    await user.click(action)
    await waitFor(() => {
      expect(mutationApi.startLayerStateRun).toHaveBeenCalledWith('doc-layers', {
        intent: '生成脸部表情',
        mode: 'facial_expressions',
        expectedDocumentRowVersion: 4
      })
    })
    expect(await screen.findByTestId('agent-run-panel-run-state-1')).toBeInTheDocument()
  })
})

describe('PsdView manual layer commits', () => {
  it('commits manual layer edits immediately and keeps the assistant ready', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    renderPage()
    await waitForPage()

    fireEvent.click(screen.getByRole('button', { name: '锁定图层 脸' }))

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    const [documentId, state, rowVersion, operations] = mutationApi.patchLive2DDocument.mock.calls[0]!
    expect(documentId).toBe('doc-layers')
    expect(rowVersion).toBe(4)
    expect(operations).toEqual([{ type: 'set_locked', layerId: 'face', locked: true }])
    expect(
      (state as { items: Live2DLayerDocumentItem[] }).items.find((item) => item.id === 'face')?.locked
    ).toBe(true)
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })

    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '让脸更柔和' } })
    const submit = screen.getByRole('button', { name: '开始 AI 优化' })
    await waitFor(() => {
      expect(submit).toBeEnabled()
    })
    await user.click(submit)

    await waitFor(() => {
      expect(mutationApi.startLayerAgentRun).toHaveBeenCalledWith(
        'doc-layers',
        expect.objectContaining({ intent: '让脸更柔和', expectedDocumentRowVersion: 5 })
      )
    })
  })

  it('completes the layer stage without resubmitting already committed edits', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    fireEvent.click(screen.getByRole('button', { name: '锁定图层 脸' }))
    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })

    await user.click(screen.getByRole('button', { name: '完成修层' }))

    await waitFor(() => {
      expect(mutationApi.setLive2DStage).toHaveBeenCalledWith('l2dv_1', 'rig', 3)
    })
    expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('location-display')).toHaveTextContent('stage=rig')
  })
})

describe('PsdView undo and redo', () => {
  it('redoes the last undone operation from the server history', async () => {
    const user = userEvent.setup()
    operationList = [operation('undone')]
    renderPage()
    await waitForPage()

    const redo = screen.getByRole('button', { name: '重做一步' })
    expect(redo).toBeEnabled()
    await user.click(redo)

    await waitFor(() => {
      expect(mutationApi.redoLive2DDocument).toHaveBeenCalledWith('doc-layers', 4)
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '重做一步' })).toBeDisabled()
    })
  })

  it('keeps undo available while earlier applied operations remain', async () => {
    const user = userEvent.setup()
    operationList = [operation('applied'), operation('applied')]
    mutationApi.undoLive2DDocument.mockImplementationOnce(async () => {
      operationList = [operation('applied'), operation('undone')]
      return layersDocument()
    })
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '撤销一步' }))

    await waitFor(() => {
      expect(mutationApi.undoLive2DDocument).toHaveBeenCalledWith('doc-layers', 4)
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '撤销一步' })).toBeEnabled()
      expect(screen.getByRole('button', { name: '重做一步' })).toBeEnabled()
    })
  })
})

describe('PsdView commit recovery', () => {
  it('reports a failed manual commit and retries it when completing the stage', async () => {
    const user = userEvent.setup()
    mutationApi.patchLive2DDocument.mockRejectedValueOnce(new Error('服务端忙'))
    renderPage()
    await waitForPage()

    fireEvent.click(screen.getByRole('button', { name: '锁定图层 脸' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('保存图层修改失败')
    expect(within(region).getByRole('alert')).toHaveTextContent('服务端忙')
    expect(usePsdStore.getState().dirty).toBe(true)

    await user.click(screen.getByRole('button', { name: '完成修层' }))

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      expect(mutationApi.setLive2DStage).toHaveBeenCalledWith('l2dv_1', 'rig', 3)
    })
  })
})

describe('PsdView commit guard', () => {
  it('reports PSD draft commits to the parent navigation guard until they land', async () => {
    const onDirtyChange = vi.fn()
    let releaseCommit: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseCommit = resolve
    })
    mutationApi.patchLive2DDocument.mockImplementationOnce(
      (documentId: string, state: Record<string, unknown>, rowVersion: number) =>
        gate.then(() => {
          const submittedItems = state['items']
          if (Array.isArray(submittedItems)) items = submittedItems as Live2DLayerDocumentItem[]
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
    )
    renderPage({ onDirtyChange })
    await waitForPage()
    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenCalledWith(false)
    })
    selectLayer()

    fireEvent.click(screen.getByRole('button', { name: '锁定图层 脸' }))

    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    })
    releaseCommit?.()
    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    })
  })
})

describe('PsdView keyboard reorder', () => {
  it('moves layers toward the top by increasing their state index and commits each step', async () => {
    renderPage()
    await waitForPage()

    const row = screen.getByTestId('layer-row-face')

    fireEvent.keyDown(row, { key: 'ArrowUp', altKey: true })
    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.patchLive2DDocument.mock.calls[0]![3]).toEqual([
      { type: 'reorder_layer', layerId: 'face', toIndex: 2 }
    ])
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })
    expect(usePsdStore.getState().draft?.items.map((item) => item.id)).toEqual([
      'body',
      'eyes',
      'face',
      'mouth'
    ])

    fireEvent.keyDown(row, { key: 'ArrowDown', altKey: true })
    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(2)
    })
    expect(mutationApi.patchLive2DDocument.mock.calls[1]![3]).toEqual([
      { type: 'reorder_layer', layerId: 'face', toIndex: 1 }
    ])
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })
    expect(usePsdStore.getState().draft?.items.map((item) => item.id)).toEqual([
      'body',
      'face',
      'eyes',
      'mouth'
    ])
  })
})

describe('PsdView layer file commits', () => {
  it('imports a PNG as a new layer without requiring a current layer', async () => {
    renderPage()
    await waitForPage()

    selectFile(screen.getByLabelText('导入图层图片'), pngFile(8, 4))

    await waitFor(() => {
      expect(studioApi.uploadAsset).toHaveBeenCalledTimes(1)
    })
    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    const imported = usePsdStore.getState().draft?.items.at(-1)
    expect(imported).toMatchObject({
      id: 'mask-asset',
      name: 'pixels',
      role: 'other',
      bbox: [0, 0, 8, 4],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: 'mask-asset',
      pixelAssetId: 'mask-asset',
      locked: false
    })
    expect(mutationApi.patchLive2DDocument.mock.calls[0]![3]).toEqual([
      { type: 'add_layer', layer: imported }
    ])
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })
    expect(screen.getByRole('button', { name: '选择图层 pixels' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('replaces a layer with a PNG whose dimensions match the layer bbox', async () => {
    renderPage()
    await waitForPage()
    selectLayer()

    selectFile(screen.getByLabelText('替换当前图层像素'), pngFile(8, 4))

    await waitFor(() => {
      expect(studioApi.uploadAsset).toHaveBeenCalledTimes(1)
    })
    expect(studioApi.uploadAsset.mock.calls[0]![0]).toBeInstanceOf(File)
    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    const face = usePsdStore.getState().draft?.items.find((item) => item.id === 'face')
    expect(face).toMatchObject({
      pixelAssetId: 'mask-asset',
      previewAssetId: 'mask-asset'
    })
    expect(mutationApi.patchLive2DDocument.mock.calls[0]![3]).toEqual([
      {
        type: 'replace_layer_pixels',
        layerId: 'face',
        assetId: 'mask-asset',
        previewAssetId: 'mask-asset',
        width: 8,
        height: 4
      }
    ])
    await waitFor(() => {
      expect(usePsdStore.getState().dirty).toBe(false)
    })
  })
})

describe('PsdView local visibility preview', () => {
  it('toggles visibility as a local preview without writing the document', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '隐藏图层 脸' }))

    const row = screen.getByTestId('layer-row-face')
    expect(row).toHaveAttribute('data-state-hidden', 'true')
    expect(within(row).getByRole('button', { name: '显示图层 脸' })).toBeInTheDocument()
    expect(mutationApi.patchLive2DDocument).not.toHaveBeenCalled()
    expect(usePsdStore.getState().dirty).toBe(false)
    expect(usePsdStore.getState().draft?.items.find((item) => item.id === 'face')?.visible).toBe(true)

    await user.click(within(row).getByRole('button', { name: '显示图层 脸' }))
    expect(row).toHaveAttribute('data-state-hidden', 'false')
    expect(within(row).getByRole('button', { name: '隐藏图层 脸' })).toBeInTheDocument()
    expect(mutationApi.patchLive2DDocument).not.toHaveBeenCalled()
  })

  it('keeps the assistant usable after a preview visibility toggle', async () => {
    const user = userEvent.setup()
    chatApi.sessionId = null
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '隐藏图层 脸' }))
    fireEvent.change(screen.getByLabelText('优化意图'), { target: { value: '让脸更柔和' } })
    const submit = screen.getByRole('button', { name: '开始 AI 优化' })
    await waitFor(() => {
      expect(submit).toBeEnabled()
    })
    await user.click(submit)
    await waitFor(() => {
      expect(mutationApi.startLayerAgentRun).toHaveBeenCalledWith(
        'doc-layers',
        expect.objectContaining({ expectedDocumentRowVersion: 4 })
      )
    })
  })
})

describe('PsdView layer deletion', () => {
  it('deletes a layer from its row context menu and commits the removal', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    fireEvent.contextMenu(screen.getByTestId('layer-row-mouth'), { clientX: 40, clientY: 60 })
    const menu = await screen.findByRole('menu', { name: '图层操作' })
    expect(menu).toBeVisible()
    const remove = within(menu).getByRole('menuitem', { name: '删除图层' })
    expect(remove).toHaveAttribute('data-tone', 'danger')
    await user.click(remove)

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    const [documentId, state, rowVersion, operations] = mutationApi.patchLive2DDocument.mock.calls[0]!
    expect(documentId).toBe('doc-layers')
    expect(rowVersion).toBe(4)
    expect(operations).toEqual([{ type: 'remove_layer', layerId: 'mouth' }])
    expect((state as { items: Live2DLayerDocumentItem[] }).items.map((item) => item.id)).toEqual([
      'body',
      'face',
      'eyes'
    ])
    await waitFor(() => {
      expect(screen.queryByTestId('layer-row-mouth')).not.toBeInTheDocument()
      expect(screen.queryByRole('menu', { name: '图层操作' })).not.toBeInTheDocument()
    })
  })
})

describe('PsdView layer deletion guards', () => {
  it('disables deletion for a locked layer and explains why', async () => {
    items = defaultItems().map((item) => (item.id === 'face' ? { ...item, locked: true } : item))
    renderPage()
    await waitForPage()

    fireEvent.contextMenu(screen.getByTestId('layer-row-face'), { clientX: 40, clientY: 60 })
    const menu = await screen.findByRole('menu', { name: '图层操作' })
    const remove = within(menu).getByRole('menuitem', { name: /删除图层/ })
    expect(remove).toBeDisabled()
    expect(within(menu).getByText('先解锁图层')).toBeInTheDocument()
    expect(mutationApi.patchLive2DDocument).not.toHaveBeenCalled()
  })

  it('cleans layer state references when deleting a hidden base layer', async () => {
    const user = userEvent.setup()
    layerStates = [
      {
        id: 'eyes.closed',
        label: '闭眼',
        showLayerIds: ['eyes'],
        hideLayerIds: ['mouth'],
        source: 'auto',
        editRunId: 'run-1'
      }
    ]
    renderPage()
    await waitForPage()

    fireEvent.contextMenu(screen.getByTestId('layer-row-mouth'), { clientX: 40, clientY: 60 })
    await screen.findByRole('menu', { name: '图层操作' })
    await user.click(screen.getByRole('menuitem', { name: '删除图层' }))

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    const submitted = mutationApi.patchLive2DDocument.mock.calls[0]![1] as {
      layerStates?: Array<{ showLayerIds: string[]; hideLayerIds: string[] }>
    }
    expect(submitted.layerStates?.[0]).toMatchObject({ showLayerIds: ['eyes'], hideLayerIds: [] })
  })
})

describe('PsdView layer state overlay', () => {
  it('renders the state switch as a floating overlay inside the canvas frame', async () => {
    renderPage()
    await waitForPage()

    const frame = screen.getByTestId('psd-canvas-frame')
    const switcher = screen.getByTestId('layer-state-switch')
    expect(switcher.parentElement).toBe(frame)
    expect(within(frame).getByTestId('psd-canvas')).toBeInTheDocument()
    expect(within(switcher).getByRole('button', { name: '中性' })).toBeInTheDocument()
  })
})

async function openFacialReview(runId = 'agent-run-1'): Promise<HTMLElement> {
  const entry = await screen.findByTestId(`facial-review-${runId}`)
  expect(screen.queryByTestId('facial-expression-panel')).not.toBeInTheDocument()
  fireEvent.click(entry)
  const panel = await screen.findByTestId('facial-expression-panel')
  expect(screen.getByRole('dialog', { name: '脸部表情审核' })).toContainElement(panel)
  return panel
}

function closeFacialReview(): void {
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '脸部表情审核' })).getByRole('button', { name: '关闭' })
  )
}

describe('PsdView facial expression workbench', () => {
  it('shows per-item results with layers, face zoom, next step and action controls', async () => {
    const user = userEvent.setup()
    layerCandidates = [
      stateCandidate({
        id: 'cand-state',
        resultId: 'eyes.closed',
        evidence: {
          label: '闭眼',
          summary: '生成闭眼层',
          facialFrames: {
            defaultAssetId: 'asset-before',
            hiddenAssetId: 'asset-hidden',
            finalAssetId: 'asset-after',
            width: 32,
            height: 32
          }
        }
      })
    ]
    queryApi.listFacialExpressionResults.mockResolvedValue([
      facialResult({ id: 'fr-eyes', actionKey: 'eyes.closed', label: '闭眼', order: 1 }),
      facialResult({
        id: 'fr-mouth',
        actionKey: 'mouth.open',
        label: '张嘴',
        order: 2,
        status: 'failed',
        stage: 'generation',
        reason: '缺少嘴部参考',
        retryable: true,
        candidateId: null,
        materialSource: 'none'
      }),
      facialResult({
        id: 'fr-smile',
        actionKey: 'mouth.smile',
        label: '微笑',
        order: 3,
        status: 'skipped',
        reason: '已按项目设置跳过',
        retryable: false,
        candidateId: null,
        materialSource: 'none'
      })
    ])
    renderPage()
    await waitForPage()
    await openFacialReview()
    expect(screen.queryByTestId('layer-candidate-cand-state')).not.toBeInTheDocument()
    const closed = within(screen.getByTestId('facial-result-eyes.closed'))
    expect(closed.getByTestId('facial-status-eyes.closed')).toHaveTextContent('待确认')
    expect(closed.getByTestId('facial-material-eyes.closed')).toHaveTextContent('素材：本次生成')
    expect(closed.getByTestId('facial-layers-eyes.closed')).toHaveTextContent('隐藏：眼睛')
    expect(closed.getByTestId('facial-layers-eyes.closed')).toHaveTextContent('显示：闭眼')
    expect(
      within(closed.getByTestId('facial-zoom-eyes.closed')).getAllByTestId('facial-zoom-frame')
    ).toHaveLength(2)
    expect(closed.getByText('预览后接受或拒绝。')).toBeInTheDocument()
    const failed = within(screen.getByTestId('facial-result-mouth.open'))
    expect(failed.getByTestId('facial-status-mouth.open')).toHaveTextContent('失败')
    expect(failed.getByText('缺少嘴部参考')).toBeInTheDocument()
    expect(failed.getByTestId('facial-retry-mouth.open')).toBeInTheDocument()
    const skipped = within(screen.getByTestId('facial-result-mouth.smile'))
    expect(skipped.getByTestId('facial-status-mouth.smile')).toHaveTextContent('已跳过')
    expect(skipped.queryByTestId('facial-retry-mouth.smile')).not.toBeInTheDocument()

    await user.click(closed.getByTestId('facial-preview-eyes.closed'))
    expect(await screen.findByTestId('layer-candidate-preview')).toBeInTheDocument()
    const closeButtons = screen.getAllByRole('button', { name: '关闭' })
    fireEvent.click(closeButtons[closeButtons.length - 1]!)

    await user.click(await screen.findByTestId('facial-accept-eyes.closed'))
    await waitFor(() => {
      expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc-layers', 'cand-state', 4)
    })

    await waitFor(() => {
      expect(screen.getByTestId('facial-retry-mouth.open')).toBeEnabled()
    })
    fireEvent.click(screen.getByTestId('facial-retry-mouth.open'))
    await waitFor(() => {
      expect(mutationApi.startLayerStateRun).toHaveBeenCalledWith(
        'doc-layers',
        expect.objectContaining({
          intent: '重试张嘴',
          mode: 'facial_expressions',
          actions: ['mouth.open'],
          onlyActions: true,
          expectedDocumentRowVersion: 5
        })
      )
    })
  })

  it('edits part groups, previews hidden members and restores overrides after acceptance', async () => {
    const user = userEvent.setup()
    layerCandidates = [stateCandidate({ id: 'cand-state', resultId: 'eyes.closed' })]
    queryApi.listFacialExpressionResults.mockResolvedValue([
      facialResult({ id: 'fr-eyes', actionKey: 'eyes.closed', label: '闭眼' })
    ])
    renderPage()
    await waitForPage()
    await openFacialReview()
    const editor = within(await screen.findByTestId('facial-parts-editor'))
    expect(editor.getByText('脸部部件分组')).toBeInTheDocument()

    await user.click(editor.getByTestId('facial-part-preview-eyes.left'))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '显示图层 眼睛' })).toHaveAttribute('data-visible', 'false')
    })
    await user.click(editor.getByTestId('facial-part-preview-eyes.left'))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '隐藏图层 眼睛' })).toHaveAttribute('data-visible', 'true')
    })

    await user.click(editor.getByTestId('facial-part-preview-eyes.left'))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '显示图层 眼睛' })).toBeInTheDocument()
    })
    await user.click(screen.getByTestId('facial-accept-eyes.closed'))
    await waitFor(() => {
      expect(mutationApi.acceptEditRun).toHaveBeenCalled()
      expect(screen.getByRole('button', { name: '隐藏图层 眼睛' })).toHaveAttribute('data-visible', 'true')
    })

    await user.click(editor.getByRole('button', { name: '移除 眼睛' }))
    await user.click(editor.getByTestId('facial-parts-save'))
    await waitFor(() => {
      expect(mutationApi.saveFacialParts).toHaveBeenCalledWith('doc-layers', {
        groups: FACIAL_PART_GROUP_IDS.map((id) => ({
          id,
          replaceIds: id === 'mouth' ? ['mouth'] : []
        })),
        expectedFingerprint: 'f'.repeat(64)
      })
    })
  })
})

it('refreshes accepted and rejected statuses in the same review and preserves them after reopening', async () => {
  layerCandidates = [
    stateCandidate({ id: 'cand-state' }),
    stateCandidate({ id: 'cand-mouth', resultId: 'mouth.open' })
  ]
  queryApi.listFacialExpressionResults.mockResolvedValue([
    facialResult(),
    facialResult({ id: 'mouth', candidateId: 'cand-mouth', actionKey: 'mouth.open', label: '张嘴', order: 2 })
  ])
  mutationApi.acceptEditRun.mockImplementationOnce(async () => {
    layerCandidates = layerCandidates.map((item) =>
      item.id === 'cand-state' ? { ...item, status: 'accepted' } : item
    )
    return layersDocument()
  })
  mutationApi.rejectEditRun.mockImplementationOnce(async () => {
    const rejected = stateCandidate({ id: 'cand-mouth', resultId: 'mouth.open', status: 'rejected' })
    layerCandidates = [layerCandidates[0]!, rejected]
    return rejected
  })
  renderPage()
  await waitForPage()
  await openFacialReview()
  fireEvent.click(screen.getByTestId('facial-accept-eyes.closed'))
  await waitFor(() => expect(screen.getByTestId('facial-status-eyes.closed')).toHaveTextContent('已接受'))
  await waitFor(() => expect(screen.getByTestId('facial-reject-mouth.open')).toBeEnabled())
  fireEvent.click(screen.getByTestId('facial-reject-mouth.open'))
  await waitFor(() => expect(screen.getByTestId('facial-status-mouth.open')).toHaveTextContent('已拒绝'))
  expect(mutationApi.rejectEditRun).toHaveBeenCalledWith('doc-layers', 'cand-mouth')
  closeFacialReview()
  const panel = await openFacialReview()
  expect(panel).toHaveTextContent('已接受')
  expect(panel).toHaveTextContent('已拒绝')
  expect(within(panel).queryByRole('button', { name: '接受' })).not.toBeInTheDocument()
  expect(within(panel).queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument()
})

it('does not auto-open a restored completed run, even when it has pending review candidates', async () => {
  chatApi.latestRunId = 'agent-run-1'
  chatApi.runStatus = 'completed'
  layerCandidates = [stateCandidate()]
  queryApi.listFacialExpressionResults.mockResolvedValue([facialResult()])
  renderPage()
  await waitForPage()
  const entry = await screen.findByTestId('facial-review-agent-run-1')
  expect(screen.getByTestId('agent-run-panel-agent-run-1')).toContainElement(entry)
  expect(screen.queryByRole('dialog', { name: '脸部表情审核' })).not.toBeInTheDocument()
  fireEvent.click(entry)
  expect(await screen.findByRole('dialog', { name: '脸部表情审核' })).toContainElement(
    screen.getByTestId('facial-accept-eyes.closed')
  )
})

it('waits for expression settlement and candidate persistence after the agent reports completion', async () => {
  const runId = 'run-state-1'
  focusManager.setFocused(true)
  queryApi.listFacialExpressionResults.mockResolvedValue([
    facialResult({ agentRunId: runId, status: 'running', candidateId: null })
  ])
  chatApi.runStatus = 'completed'
  renderPage()
  await waitForPage()
  fireEvent.click(screen.getByTestId('layer-state-action'))
  await screen.findByTestId(`facial-review-${runId}`)
  expect(screen.queryByRole('dialog', { name: '脸部表情审核' })).not.toBeInTheDocument()

  queryApi.listFacialExpressionResults.mockResolvedValue([facialResult({ agentRunId: runId })])
  const reads = queryApi.listLayerAgentRuns.mock.calls.length
  await waitFor(() => expect(queryApi.listLayerAgentRuns.mock.calls.length).toBeGreaterThan(reads), {
    timeout: 5000
  })
  expect(screen.queryByRole('dialog', { name: '脸部表情审核' })).not.toBeInTheDocument()
  layerCandidates = [stateCandidate({ agentRunId: runId })]
  const dialog = await screen.findByRole('dialog', { name: '脸部表情审核' }, { timeout: 4000 })
  expect(within(dialog).getByTestId('facial-accept-eyes.closed')).toBeEnabled()
}, 10000)

it('automatically opens only a newly completed facial run and never reopens it after dismissal', async () => {
  chatApi.runIds = ['agent-run-1', 'run-state-1']
  queryApi.listFacialExpressionResults.mockResolvedValue([
    facialResult({ id: 'old', label: '旧闭眼', candidateId: null, status: 'present' })
  ])
  renderPage()
  await waitForPage()
  expect(await screen.findByTestId('facial-review-agent-run-1')).toBeInTheDocument()
  expect(screen.queryByRole('dialog', { name: '脸部表情审核' })).not.toBeInTheDocument()

  chatApi.runStatus = 'completed'
  layerCandidates = [stateCandidate({ agentRunId: 'run-state-1' })]
  queryApi.listFacialExpressionResults.mockResolvedValue([
    facialResult({ id: 'old', label: '旧闭眼', candidateId: null, status: 'present' }),
    facialResult({ id: 'new', agentRunId: 'run-state-1', label: '本轮闭眼' })
  ])
  fireEvent.click(screen.getByTestId('layer-state-action'))
  const dialog = await screen.findByRole('dialog', { name: '脸部表情审核' })
  expect(dialog).toHaveTextContent('本轮闭眼')
  expect(dialog).not.toHaveTextContent('旧闭眼')
  expect(
    within(screen.getByRole('log', { name: 'AI 图层助手对话' })).queryByTestId('facial-expression-panel')
  ).not.toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog', { name: '脸部表情审核' })).not.toBeInTheDocument()
  fireEvent.click(await screen.findByTestId('facial-review-run-state-1'))
  expect(await screen.findByRole('dialog', { name: '脸部表情审核' })).toHaveTextContent('本轮闭眼')
})

describe('facial expression conversation history', () => {
  it('keeps rejected expressions in the originating reply and clears them for a fresh generation', async () => {
    chatApi.messages = [{ id: 'answer', role: 'assistant', text: '旧表情结果', at: 2, runId: 'agent-run-1' }]
    layerCandidates = [
      stateCandidate({ id: 'cand-state', status: 'rejected' }),
      stateCandidate({ id: 'cand-accepted', status: 'accepted', resultId: 'mouth.open' })
    ]
    queryApi.listFacialExpressionResults.mockResolvedValue([
      facialResult({ agentRunId: 'another-session', label: '其他会话表情' }),
      facialResult({ id: 'old', candidateId: 'cand-state', label: '闭眼' }),
      facialResult({
        id: 'accepted',
        candidateId: 'cand-accepted',
        actionKey: 'mouth.open',
        label: '张嘴',
        order: 2
      })
    ])
    renderPage()
    await waitForPage()
    const entry = await screen.findByTestId('facial-review-agent-run-1')
    expect(screen.getByText('旧表情结果').closest('article')).toContainElement(entry)
    expect(screen.queryByTestId('facial-expression-panel')).not.toBeInTheDocument()
    fireEvent.click(entry)
    const panel = await screen.findByTestId('facial-expression-panel')
    expect(panel).toHaveTextContent('已拒绝')
    expect(panel).toHaveTextContent('已接受')
    expect(screen.queryByText('其他会话表情')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '新对话' }))
    expect(screen.queryByTestId('facial-expression-panel')).not.toBeInTheDocument()
    chatApi.runIds = ['run-state-1']
    fireEvent.click(screen.getByTestId('layer-state-action'))
    await waitFor(() => expect(mutationApi.startLayerStateRun).toHaveBeenCalled())
    expect(screen.queryByTestId('facial-expression-panel')).not.toBeInTheDocument()
  })

  it('never borrows a matching expression candidate from another run in the same chat', async () => {
    chatApi.runIds = ['agent-run-1', 'agent-run-2']
    layerCandidates = [stateCandidate({ agentRunId: 'agent-run-2' })]
    queryApi.listFacialExpressionResults.mockResolvedValue([
      facialResult({ candidateId: null, status: 'failed', retryable: true }),
      facialResult({ id: 'fr-new', agentRunId: 'agent-run-2' })
    ])
    chatApi.messages = [
      { id: 'first', role: 'assistant', text: '第一次生成', at: 1, runId: 'agent-run-1' },
      { id: 'second', role: 'assistant', text: '第二次生成', at: 2, runId: 'agent-run-2' }
    ]
    renderPage()
    await waitForPage()
    const first = await screen.findByTestId('facial-review-agent-run-1')
    const second = await screen.findByTestId('facial-review-agent-run-2')
    expect(screen.getByText('第一次生成').closest('article')).toContainElement(first)
    expect(screen.getByText('第二次生成').closest('article')).toContainElement(second)
    fireEvent.click(first)
    expect(await screen.findByTestId('facial-retry-eyes.closed')).toBeInTheDocument()
    expect(screen.queryByTestId('facial-preview-eyes.closed')).not.toBeInTheDocument()
    closeFacialReview()
    fireEvent.click(second)
    expect(await screen.findByTestId('facial-preview-eyes.closed')).toBeInTheDocument()
    expect(screen.queryByTestId('facial-retry-eyes.closed')).not.toBeInTheDocument()
  })
})

it('renders the new user message before the run panel even while the historical session data has not refreshed', async () => {
  chatApi.messages = [
    { id: 'previous-input', role: 'user', source: 'input', runId: 'agent-run-1', text: '第一次生成', at: 1 },
    { id: 'previous-answer', role: 'assistant', runId: 'agent-run-1', text: '第一次已完成', at: 2 }
  ]
  mutationApi.startLayerStateRun.mockResolvedValueOnce({ agentRunId: 'run-state-1', sessionId: 'ases_test' })
  renderPage()
  await waitForPage()
  const log = screen.getByRole('log', { name: 'AI 图层助手对话' })
  expect(within(log).queryByTestId('layer-assistant-line')).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId('layer-state-action'))
  const panel = await within(log).findByTestId('agent-run-panel-run-state-1')
  const bubble = within(log).getByText('生成脸部表情').closest('article')!
  const oldAnswer = within(log).getByText('第一次已完成').closest('article')!
  expect(oldAnswer.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(bubble.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(within(log).queryByTestId('layer-assistant-line')).not.toBeInTheDocument()
})
