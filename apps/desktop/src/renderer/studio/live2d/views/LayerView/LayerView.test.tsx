// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { NotificationProvider } from '@agent2live/design-system'
import type {
  AgentRunDto,
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DLayerRunDto,
  Live2DProjectVersionDto
} from '../../api/types'

const queryApi = vi.hoisted(() => ({
  listLive2DDocuments: vi.fn(),
  getLive2DDocument: vi.fn(),
  listLayerCandidates: vi.fn(),
  listLayerRuns: vi.fn(),
  getSeeThroughModes: vi.fn(),
  getLive2DVersion: vi.fn(),
  getLive2DProject: vi.fn(),
  getAgentRun: vi.fn()
}))

vi.mock('../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  acceptEditRun: vi.fn(),
  interruptAgentRun: vi.fn(),
  rejectEditRun: vi.fn(),
  setLive2DStage: vi.fn(),
  startLayerPsdImport: vi.fn(),
  startSeeThroughRun: vi.fn()
}))

vi.mock('../../api/mutations', () => mutationApi)

const secretStore = vi.hoisted(() => vi.fn())

const studioApi = vi.hoisted(() => ({
  listProviders: vi.fn(),
  listArtVersions: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...studioApi
}))

vi.mock('@studio/hooks', () => ({
  useAssetUrl: (assetId: string | null) => ({
    url: assetId === null ? null : 'blob:mock-asset',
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

import { LayerView } from './LayerView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

interface LayerItemInput {
  id: string
  role: string
  name?: string
  previewAssetId?: string
  visible?: boolean
  locked?: boolean
}

function layerItems(items: LayerItemInput[]) {
  return items.map((item) => ({
    id: item.id,
    name: item.name ?? item.id,
    role: item.role,
    bbox: [0, 0, 1024, 1024],
    visible: item.visible ?? true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: item.previewAssetId ?? `ast_${item.id}`,
    locked: item.locked ?? false
  }))
}

const REQUIRED_ITEMS: LayerItemInput[] = [
  { id: 'layer_body', role: 'body' },
  { id: 'layer_face', role: 'face' },
  { id: 'layer_eyes', role: 'eyes' },
  { id: 'layer_mouth', role: 'mouth' }
]

function layerState(
  overrides: {
    items?: LayerItemInput[]
    passed?: boolean
    blockers?: string[]
    warnings?: string[]
  } = {}
): Record<string, unknown> {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 1024,
    height: 1024,
    bindingReadyPsdAssetId: 'psd_1',
    items: layerItems(overrides.items ?? REQUIRED_ITEMS),
    validation: {
      passed: overrides.passed ?? (overrides.blockers ?? []).length === 0,
      blockers: overrides.blockers ?? [],
      warnings: overrides.warnings ?? []
    }
  }
}

function documentOf(
  id: string,
  kind: 'preparation' | 'layers',
  state: Record<string, unknown>,
  contentHash: string,
  rowVersion: number
): Live2DDocumentDto {
  return {
    id,
    live2dProjectVersionId: 'l2dv_1',
    kind,
    state,
    contentHash,
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion
  }
}

function candidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'edit_run_1',
    agentRunId: 'agent_run_1',
    documentId: 'doc_layers',
    intent: '导入 PSD 生成图层文档候选',
    operationSource: 'manual',
    status: 'preview_ready',
    proposalSchema: 'live2d-layer-document/1',
    proposalHash: 'a'.repeat(64),
    baseRowVersion: 4,
    baseContentHash: 'hash_layers_1',
    context: { sourceKind: 'psd_import' },
    candidateState: layerState(),
    beforeAssetIds: [],
    afterAssetIds: ['ast_layer_body', 'ast_layer_face', 'ast_layer_eyes', 'ast_layer_mouth', 'ast_composite'],
    evidence: {
      providerMode: 'private_worker',
      providerVersion: '3',
      feather: 0.5,
      minLayerAreaPx2: 400,
      compositeErrorPercent: 0.8,
      occludedRegions: 2
    },
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: null,
    ...overrides
  }
}

interface LocationViewProps {
  label?: string
}

const LocationView: React.FC<LocationViewProps> = () => {
  const location = useLocation()
  return <div data-testid="location-display">{`${location.pathname}${location.search}`}</div>
}

let preparationState: Record<string, unknown>

let layersState: Record<string, unknown>

let layersContentHash: string

let candidates: Live2DEditRunDto[]

let layerRuns: Live2DLayerRunDto[]

let availableModes: Array<'private_worker' | 'hf_space'>

function versionOf(): Live2DProjectVersionDto {
  return {
    id: 'l2dv_1',
    live2dProjectId: 'l2d_1',
    parentVersionId: null,
    sourceArtVersionId: 'artv_1',
    sourceArtVersionNumber: 2,
    versionNumber: 1,
    stage: 'layers',
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: 3
  }
}

function layerRun(overrides: Partial<Live2DLayerRunDto> = {}): Live2DLayerRunDto {
  return {
    id: 'agent_run_failed',
    definitionId: 'live2d.layers.decompose',
    status: 'failed',
    createdAt: '2026-11-29T03:00:00.000Z',
    finishedAt: '2026-11-29T03:01:00.000Z',
    errorCode: 'LIVE2D_DECOMPOSE_UNAVAILABLE',
    ...overrides
  }
}

function agentRunDtoOf(run: Live2DLayerRunDto): AgentRunDto {
  return {
    id: run.id,
    definitionId: run.definitionId,
    definitionVersion: '1.0.0',
    scope: { kind: 'live2dDocument', id: 'doc_layers' },
    status: run.status,
    inputHash: 'b'.repeat(64),
    output: null,
    errorCode: run.errorCode,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt
  }
}

function preparationDocument(): Live2DDocumentDto {
  return documentOf('doc_prep', 'preparation', preparationState, 'hash_prep', 2)
}

function layersDocument(): Live2DDocumentDto {
  return documentOf('doc_layers', 'layers', layersState, layersContentHash, 4)
}

function resetFixtures(): void {
  preparationState = { layerReadyArtAssetId: 'asset_ready' }
  layersState = layerState()
  layersContentHash = 'hash_layers_1'
  candidates = []
  layerRuns = []
  availableModes = ['private_worker', 'hf_space']
}

beforeEach(() => {
  window.localStorage.clear()
  vi.stubGlobal('agent2live', {
    secrets: {
      store: secretStore
    }
  })
  secretStore.mockReset().mockResolvedValue({ secretRef: `sec_${'0'.repeat(26)}` })
  resetFixtures()
  queryApi.listLive2DDocuments
    .mockReset()
    .mockImplementation(async () => [preparationDocument(), layersDocument()])
  queryApi.getLive2DDocument
    .mockReset()
    .mockImplementation(async (documentId: string) =>
      documentId === 'doc_prep' ? preparationDocument() : layersDocument()
    )
  queryApi.listLayerCandidates.mockReset().mockImplementation(async () => candidates)
  queryApi.listLayerRuns.mockReset().mockImplementation(async () => layerRuns)
  queryApi.getAgentRun.mockReset().mockImplementation(async (runId: string) => {
    const run = layerRuns.find((item) => item.id === runId)
    if (run === undefined) throw new Error(`unexpected agent run ${runId}`)
    return agentRunDtoOf(run)
  })
  queryApi.getSeeThroughModes.mockReset().mockImplementation(async () => ({ modes: availableModes }))
  queryApi.getLive2DVersion.mockReset().mockImplementation(async () => versionOf())
  queryApi.getLive2DProject.mockReset().mockResolvedValue({
    id: 'l2d_1',
    artProjectId: 'art_project_1',
    title: 'Live2D',
    activeVersionId: 'l2dv_1',
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: 2
  })
  studioApi.listProviders.mockReset().mockResolvedValue([])
  studioApi.listArtVersions.mockReset().mockResolvedValue([
    {
      id: 'artv_1',
      artProjectId: 'art_project_1',
      versionNumber: 1,
      artworkAssetId: 'ast_source',
      promptVersionId: 'pv_1',
      generationId: null,
      parentVersionId: null,
      originVersionId: null,
      sourceKind: 'fork_seed',
      source: {},
      validation: {},
      canvasTransform: {},
      contentHash: 'a'.repeat(64),
      createdAt: 1
    }
  ])
  mutationApi.acceptEditRun.mockReset().mockImplementation(async () => layersDocument())
  mutationApi.interruptAgentRun.mockReset().mockResolvedValue(undefined)
  mutationApi.rejectEditRun.mockReset().mockImplementation(async () => candidate())
  mutationApi.setLive2DStage.mockReset().mockImplementation(async () => versionOf())
  mutationApi.startLayerPsdImport.mockReset()
  mutationApi.startSeeThroughRun.mockReset()
})

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/characters/chr_1/live2d?project=l2d_1&version=l2dv_1&stage=layers']}>
          <LocationView />
          <Routes>
            <Route
              path="/characters/:characterId/live2d"
              element={
                <LayerView characterId="chr_1" projectId="l2d_1" versionId="l2dv_1" versionNumber={1} />
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </NotificationProvider>
  )
}

async function waitForLayerPage(): Promise<void> {
  await screen.findByTestId('layer-page')
}

/** 没有图层文档时，PSD 上传入口在“选择分解方式”对话框里。 */
async function openPsdImportDialog(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: '选择分解方式' }))
  const methodDialog = await screen.findByRole('dialog')
  await user.click(within(methodDialog).getByRole('button', { name: '选择 PSD 文件' }))
  await screen.findByTestId('psd-import-control')
}

describe('LayerView', () => {
  it('shows the accepted layer document instead of its older candidate snapshot', async () => {
    candidates = [
      candidate({
        status: 'accepted',
        candidateState: layerState({
          items: [{ id: 'old_candidate_layer', role: 'other', name: 'old candidate layer' }],
          passed: false
        })
      })
    ]
    layersState = layerState({
      items: [...REQUIRED_ITEMS, { id: 'current_front_hair', role: 'hair_front', name: 'front hair' }]
    })
    renderPage()
    await waitForLayerPage()

    const inventory = screen.getByTestId('layer-inventory')
    expect(within(inventory).getByText('front hair')).toBeInTheDocument()
    expect(within(inventory).queryByText('old candidate layer')).not.toBeInTheDocument()
    expect(screen.getByTestId('layer-inventory-count')).toHaveTextContent('5 层')
    expect(screen.getByTestId('layer-action-status')).not.toHaveTextContent('候选尚未就绪')
  })

  it('treats direct source use as a completed preparation source', async () => {
    preparationState = { useSourceDirectly: true }
    renderPage()
    await waitForLayerPage()

    expect(screen.queryByText('还没有分层用立绘')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新分层' })).toBeEnabled()
  })

  it('shows the empty state with preparation and PSD import actions when layer-ready art is missing', async () => {
    const user = userEvent.setup()
    preparationState = {}
    layersState = {}
    renderPage()
    await waitForLayerPage()

    expect(screen.getByText(/还没有分层用立绘/)).toBeInTheDocument()
    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'empty')
    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('link', { name: '返回立绘准备' })).toHaveAttribute(
      'href',
      '/characters/chr_1/live2d?project=l2d_1&version=l2dv_1&stage=prepare'
    )
    expect(screen.getByRole('button', { name: '选择分解方式' })).toBeInTheDocument()
    expect(screen.getByTestId('layer-facts-row')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '去完成立绘准备' }))

    await waitFor(() => {
      const location = screen.getByTestId('location-display').textContent ?? ''
      expect(location).toContain('stage=prepare')
    })
  })

  it('sends no See-through request when the service dialog is cancelled', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '重新分层' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mutationApi.startSeeThroughRun).not.toHaveBeenCalled()
  })

  it('disables adoption when a required role is missing', async () => {
    candidates = [
      candidate({
        candidateState: layerState({
          items: [
            { id: 'layer_body', role: 'body' },
            { id: 'layer_face', role: 'face' },
            { id: 'layer_eyes', role: 'eyes' }
          ],
          passed: false,
          blockers: ['missing required layer role: mouth']
        })
      })
    ]
    renderPage()
    await waitForLayerPage()

    const bar = screen.getByTestId('layer-candidate-bar')
    const card = within(bar).getByTestId('layer-candidate-edit_run_1')
    expect(within(card).getByText('缺少必需角色：嘴')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: '采用这套图层' })).not.toBeInTheDocument()

    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('button', { name: '采用这套图层' })).toBeDisabled()
    expect(within(actions).getByTestId('layer-action-status')).toHaveTextContent('缺少必需角色：嘴')
  })

  it('keeps a stale candidate visible but refuses to adopt it', async () => {
    candidates = [candidate({ status: 'stale' })]
    renderPage()
    await waitForLayerPage()

    const bar = screen.getByTestId('layer-candidate-bar')
    const card = within(bar).getByTestId('layer-candidate-edit_run_1')
    expect(within(card).getByText('PSD 导入')).toBeInTheDocument()
    expect(within(card).getByText('基准已变化')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: '采用这套图层' })).not.toBeInTheDocument()

    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('button', { name: '采用这套图层' })).toBeDisabled()
    expect(within(actions).getByTestId('layer-action-status')).toHaveTextContent('基准图层已变化')
  })

  it('cancels an in-flight PSD upload without writing the layer document', async () => {
    const user = userEvent.setup()
    layersState = {}
    const uploadSignal: { current: AbortSignal | null } = { current: null }
    mutationApi.startLayerPsdImport.mockImplementation(
      (_versionId: string, _file: File, options: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          uploadSignal.current = options.signal ?? null
          options.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
    )
    renderPage()
    await waitForLayerPage()
    await openPsdImportDialog(user)

    const input = screen.getByLabelText('选择 PSD 文件')
    const file = new File([new Uint8Array([56, 66, 80, 83])], 'layers.psd', {
      type: 'image/vnd.adobe.photoshop'
    })
    fireEvent.change(input, { target: { files: [file] } })
    expect(screen.getByText(/layers\.psd/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '上传并解析 PSD' }))
    await waitFor(() => {
      expect(mutationApi.startLayerPsdImport).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByRole('progressbar', { name: 'PSD 上传进度' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '取消上传' }))

    expect(await screen.findByText('上传已取消，文档未发生变化。')).toBeInTheDocument()
    expect(uploadSignal.current).not.toBeNull()
    expect(uploadSignal.current?.aborted).toBe(true)
    expect(mutationApi.acceptEditRun).not.toHaveBeenCalled()
    expect(mutationApi.rejectEditRun).not.toHaveBeenCalled()
    expect(mutationApi.startSeeThroughRun).not.toHaveBeenCalled()
    expect(screen.getByTestId('psd-import-control')).toBeInTheDocument()
    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'blocked')
  })

  it('offers every layer generation path before any layers exist', async () => {
    const user = userEvent.setup()
    layersState = {}
    renderPage()
    await waitForLayerPage()

    expect(screen.getByRole('heading', { name: '生成图层文档' })).toBeInTheDocument()
    expect(screen.queryByTestId('layer-review-canvas')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '选择分解方式' }))
    const dialog = await screen.findByRole('dialog')
    const method = within(dialog).getByLabelText('分解方式')
    expect(within(method).getByRole('option', { name: '导入自己的 PSD' })).toBeInTheDocument()
    expect(within(method).getByRole('option', { name: '私有 See-through Worker' })).toBeInTheDocument()
    expect(within(method).getByRole('option', { name: 'Hugging Face Space' })).toBeInTheDocument()

    await user.selectOptions(method, 'hf_space')
    expect(within(dialog).getByLabelText('分辨率')).toHaveValue('1280')
    expect(
      Array.from(within(dialog).getByLabelText('分辨率').querySelectorAll('option')).map(
        (option) => option.value
      )
    ).toEqual(['768', '832', '896', '960', '1024', '1088', '1152', '1216', '1280'])
    expect(
      within(dialog).getByRole('switch', {
        name: '拆分手臂、眼睛和耳朵的左右层'
      })
    ).not.toBeChecked()
    const seed = within(dialog).getByLabelText('种子')
    expect(seed).toHaveValue('')
    await user.type(seed, '10000')
    expect(within(dialog).getByRole('button', { name: '开始分解' })).toBeDisabled()
  })

  it('opens the PSD stage when a direct import run completes', async () => {
    const user = userEvent.setup()
    layersState = {}
    mutationApi.startLayerPsdImport.mockResolvedValue({
      agentRunId: 'agent_run_import',
      psdAssetId: 'psd_imported'
    })
    queryApi.getAgentRun.mockImplementation(async () =>
      agentRunDtoOf(
        layerRun({
          id: 'agent_run_import',
          definitionId: 'live2d.layers.import_psd',
          status: 'completed',
          errorCode: null,
          finishedAt: '2026-11-29T03:00:10.000Z'
        })
      )
    )
    renderPage()
    await waitForLayerPage()
    await openPsdImportDialog(user)

    const input = screen.getByLabelText('选择 PSD 文件')
    const file = new File([new Uint8Array([56, 66, 80, 83])], 'layers.psd', {
      type: 'image/vnd.adobe.photoshop'
    })
    fireEvent.change(input, { target: { files: [file] } })
    await user.click(screen.getByRole('button', { name: '上传并解析 PSD' }))

    await waitFor(() => {
      expect(queryApi.getAgentRun).toHaveBeenCalledWith('agent_run_import', expect.anything())
    })
    await waitFor(() => {
      expect(mutationApi.setLive2DStage).toHaveBeenCalledWith('l2dv_1', 'psd', 3)
    })
    await waitFor(() => {
      const location = screen.getByTestId('location-display').textContent ?? ''
      expect(location).toContain('stage=psd')
    })
  })

  it('renders a directly written layer document without requiring a candidate', async () => {
    const user = userEvent.setup()
    layersState = layerState({
      items: [{ id: 'imported_hair', role: 'hair_front', name: 'imported hair' }]
    })
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'preview_ready')
    expect(screen.getByTestId('layer-inventory-count')).toHaveTextContent('1 层')
    expect(screen.queryByTestId('layer-candidate-bar')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '进入图层修层' }))
    await waitFor(() => {
      const location = screen.getByTestId('location-display').textContent ?? ''
      expect(location).toContain('stage=psd')
    })
  })

  it('adopts a candidate and navigates to the PSD stage for the same version', async () => {
    const user = userEvent.setup()
    candidates = [candidate()]
    renderPage()
    await waitForLayerPage()

    const actions = screen.getByTestId('workbench-actions')
    const acceptButton = within(actions).getByRole('button', { name: '采用这套图层' })
    expect(acceptButton).toBeEnabled()

    await user.click(acceptButton)

    await waitFor(() => {
      expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc_layers', 'edit_run_1', 4)
    })
    await waitFor(() => {
      expect(mutationApi.setLive2DStage).toHaveBeenCalledWith('l2dv_1', 'psd', 3)
    })
    await waitFor(() => {
      const location = screen.getByTestId('location-display').textContent ?? ''
      expect(location).toContain('project=l2d_1')
      expect(location).toContain('version=l2dv_1')
      expect(location).toContain('stage=psd')
    })
  })

  it('selects the newest candidate when none is explicitly chosen', async () => {
    const user = userEvent.setup()
    candidates = [
      candidate({ id: 'edit_run_new', intent: '最新的候选', createdAt: '2026-11-29T04:00:00.000Z' }),
      candidate({ id: 'edit_run_old', intent: '较早的候选', createdAt: '2026-11-29T03:00:00.000Z' })
    ]
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-candidate-edit_run_new')).toHaveAttribute('data-selected', 'true')
    expect(screen.queryByTestId('layer-candidate-edit_run_old')).not.toBeInTheDocument()
    const select = screen.getByLabelText('选择图层候选')
    expect(select).toHaveValue('edit_run_new')

    await user.selectOptions(select, 'edit_run_old')
    expect(screen.getByTestId('layer-candidate-edit_run_old')).toHaveAttribute('data-selected', 'true')
    expect(screen.queryByTestId('layer-candidate-edit_run_new')).not.toBeInTheDocument()
  })

  it('restores a failed layer run without adding a run panel outside the design', async () => {
    layerRuns = [layerRun()]
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'failed')
    expect(screen.queryByTestId('agent-run-panel-agent_run_failed')).not.toBeInTheDocument()
  })

  it('keeps an approval-waiting run reachable without occupying the default design', async () => {
    layerRuns = [layerRun({ status: 'waiting_approval', errorCode: null, finishedAt: null })]
    renderPage()
    await waitForLayerPage()

    expect(await screen.findByTestId('agent-run-panel-agent_run_failed')).toBeInTheDocument()
  })

  it('starts See-through with the configured parameters from the method dialog', async () => {
    const user = userEvent.setup()
    availableModes = ['hf_space']
    mutationApi.startSeeThroughRun.mockResolvedValue({ agentRunId: 'agent_run_see_through' })
    queryApi.getAgentRun.mockImplementation(async () =>
      agentRunDtoOf(
        layerRun({
          id: 'agent_run_see_through',
          definitionId: 'live2d.layers.decompose',
          status: 'running',
          errorCode: null,
          finishedAt: null
        })
      )
    )
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '重新分层' }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByLabelText('分解方式'), 'hf_space')
    await user.selectOptions(within(dialog).getByLabelText('分辨率'), '1024')
    await user.type(within(dialog).getByLabelText('种子'), '42')
    await user.click(within(dialog).getByRole('button', { name: '开始分解' }))

    expect(mutationApi.startSeeThroughRun).toHaveBeenCalledWith('l2dv_1', {
      providerMode: 'hf_space',
      parameters: { resolution: 1024, seed: 42, split: false }
    })
  })

  it('shows settings for both remote services even without environment modes', async () => {
    const user = userEvent.setup()
    availableModes = []
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '重新分层' }))
    const dialog = await screen.findByRole('dialog')
    const method = within(dialog).getByLabelText('分解方式')
    expect(within(method).getByRole('option', { name: 'Hugging Face Space' })).toBeInTheDocument()
    expect(within(method).getByRole('option', { name: '私有 See-through Worker' })).toBeInTheDocument()

    await user.selectOptions(method, 'private_worker')
    expect(within(dialog).getByLabelText('服务地址')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Token')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '保存' })).toBeInTheDocument()

    await user.selectOptions(method, 'hf_space')
    expect(within(dialog).getByLabelText('Space 地址')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Token')).toBeInTheDocument()
  })

  it('saves independent service settings and reopens their addresses', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '重新分层' }))
    const dialog = await screen.findByRole('dialog')
    const method = within(dialog).getByLabelText('分解方式')
    await user.selectOptions(method, 'private_worker')
    await user.type(within(dialog).getByLabelText('服务地址'), 'http://127.0.0.1:8080')
    await user.type(within(dialog).getByLabelText('Token'), 'worker-secret')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    expect(secretStore).toHaveBeenCalledWith({
      label: 'see-through-token:private_worker',
      value: 'worker-secret'
    })

    await user.selectOptions(method, 'hf_space')
    await user.type(
      within(dialog).getByLabelText('Space 地址'),
      'https://huggingface.co/spaces/acme/see-through'
    )
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    await user.click(screen.getByRole('button', { name: '重新分层' }))
    const reopened = await screen.findByRole('dialog')
    const reopenedMethod = within(reopened).getByLabelText('分解方式')
    await user.selectOptions(reopenedMethod, 'private_worker')
    expect(within(reopened).getByLabelText('服务地址')).toHaveValue('http://127.0.0.1:8080')
    expect(within(reopened).getByLabelText('Token')).toHaveValue('••••••••')
    await user.selectOptions(reopenedMethod, 'hf_space')
    expect(within(reopened).getByLabelText('Space 地址')).toHaveValue(
      'https://huggingface.co/spaces/acme/see-through'
    )
    expect(secretStore).toHaveBeenCalledTimes(1)
  })

  it('starts worker with a saved per-run provider config', async () => {
    const user = userEvent.setup()
    mutationApi.startSeeThroughRun.mockResolvedValue({ agentRunId: 'agent_run_worker' })
    queryApi.getAgentRun.mockImplementation(async () =>
      agentRunDtoOf(
        layerRun({
          id: 'agent_run_worker',
          definitionId: 'live2d.layers.decompose',
          status: 'running',
          errorCode: null,
          finishedAt: null
        })
      )
    )
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '重新分层' }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByLabelText('分解方式'), 'private_worker')
    await user.type(within(dialog).getByLabelText('服务地址'), 'http://127.0.0.1:8080')
    await user.type(within(dialog).getByLabelText('Token'), 'worker-secret')
    await user.click(within(dialog).getByRole('button', { name: '开始分解' }))

    expect(mutationApi.startSeeThroughRun).toHaveBeenCalledWith('l2dv_1', {
      providerMode: 'private_worker',
      providerConfig: {
        baseUrl: 'http://127.0.0.1:8080',
        tokenRef: `sec_${'0'.repeat(26)}`
      }
    })
    expect(JSON.stringify(mutationApi.startSeeThroughRun.mock.calls)).not.toContain('worker-secret')
  })

  it('shows concise copy when saving the service token fails', async () => {
    const user = userEvent.setup()
    secretStore.mockRejectedValue(new Error('vault write failed'))
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '重新分层' }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByLabelText('分解方式'), 'private_worker')
    await user.type(within(dialog).getByLabelText('Token'), 'worker-secret')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    expect(await within(dialog).findByText('保存失败')).toBeInTheDocument()
    expect(within(dialog).queryByText('vault write failed')).not.toBeInTheDocument()
  })

  it('renders one workbench layout with exactly the three required bottom actions', async () => {
    layersState = {}
    renderPage()
    await waitForLayerPage()

    expect(screen.getAllByTestId('workbench-layout')).toHaveLength(1)
    expect(screen.getAllByTestId('workbench-actions')).toHaveLength(1)
    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('link', { name: '返回立绘准备' })).toBeInTheDocument()
    expect(within(actions).getByRole('button', { name: '导入自己的 PSD' })).toBeInTheDocument()
    expect(within(actions).getByRole('button', { name: '采用这套图层' })).toBeInTheDocument()
    expect(within(actions).queryByRole('button', { name: 'See-through 分解' })).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary', { name: '页面上下文' })).not.toBeInTheDocument()
  })

  it('renders the design facts row and the layer inventory and composition check cards', async () => {
    candidates = [candidate()]
    renderPage()
    await waitForLayerPage()

    const facts = screen.getByTestId('layer-facts-row')
    expect(within(facts).getByTestId('layer-fact-size')).toHaveTextContent('1024 × 1024')
    expect(within(facts).getByTestId('layer-fact-decomposer')).toHaveTextContent('分解器 第 3 版')
    expect(within(facts).getByTestId('layer-fact-feather')).toHaveTextContent('羽化 0.5')
    expect(within(facts).getByTestId('layer-fact-min-area')).toHaveTextContent('最小层面积 400px²')
    expect(screen.getByRole('button', { name: '重新分层' })).toBeInTheDocument()
    expect(
      within(screen.getByTestId('layer-review-header')).queryByTestId('layer-candidate-list')
    ).not.toBeInTheDocument()
    expect(screen.queryByTestId('layer-candidate-bar')).not.toBeInTheDocument()

    const inventory = screen.getByTestId('layer-inventory')
    expect(within(inventory).getByTestId('layer-inventory-count')).toHaveTextContent('4 层')
    expect(within(inventory).getAllByTestId('layer-inventory-row')).toHaveLength(4)
    expect(within(inventory).getByTestId('layer-inventory-footer')).toHaveTextContent(
      '图层 4 · 文件夹 — · 空白层 0'
    )

    const check = screen.getByTestId('layer-composition-check')
    expect(within(check).getByTestId('layer-composition-status')).toHaveTextContent('通过')
    expect(within(check).getByTestId('layer-composition-row-composite')).toHaveTextContent('合成误差')
    expect(within(check).getByTestId('layer-composition-row-composite')).toHaveTextContent('0.8%')
    expect(within(check).getByTestId('layer-composition-row-missing')).toHaveTextContent('缺失风险')
    expect(within(check).getByTestId('layer-composition-row-occluded')).toHaveTextContent('被遮挡区域')
    expect(within(check).getByTestId('layer-composition-row-occluded')).toHaveTextContent('2 处')
    expect(
      within(check).getByText('被遮挡的后层不用在这一页补，进图层工作台用选区补更快。')
    ).toBeInTheDocument()
  })

  it('shows eight thumbnails in the preview strip and counts the remaining layers', async () => {
    const extraLayers: LayerItemInput[] = Array.from({ length: 6 }, (_, index) => ({
      id: `layer_extra_${String(index)}`,
      role: 'other',
      name: `extra ${String(index)}`
    }))
    candidates = [candidate({ candidateState: layerState({ items: [...REQUIRED_ITEMS, ...extraLayers] }) })]
    renderPage()
    await waitForLayerPage()

    expect(screen.getAllByTestId('layer-thumbnail')).toHaveLength(8)
    expect(screen.getByTestId('layer-thumbnail-more')).toHaveTextContent('还有 2 层')
  })

  it('marks visibility and lock state directly on inventory rows', async () => {
    candidates = [
      candidate({
        candidateState: layerState({
          items: [
            ...REQUIRED_ITEMS,
            { id: 'layer_hidden', role: 'other', name: 'hidden layer', visible: false },
            { id: 'layer_locked', role: 'other', name: 'locked layer', locked: true }
          ]
        })
      })
    ]
    renderPage()
    await waitForLayerPage()

    const inventory = screen.getByTestId('layer-inventory')
    const allRows = within(inventory).getAllByTestId('layer-inventory-row')
    const hidden = allRows.find((row) => row.textContent?.includes('hidden layer'))
    const locked = allRows.find((row) => row.textContent?.includes('locked layer'))
    expect(hidden?.querySelector('[data-testid="layer-inventory-visibility"]')).toHaveAttribute(
      'aria-label',
      '隐藏'
    )
    expect(locked?.querySelector('[data-testid="layer-inventory-lock"]')).toHaveAttribute(
      'aria-label',
      '已锁定'
    )
  })

  it('filters the layer inventory to visible layers', async () => {
    const user = userEvent.setup()
    candidates = [
      candidate({
        candidateState: layerState({
          items: [...REQUIRED_ITEMS, { id: 'layer_hidden', role: 'other', visible: false }]
        })
      })
    ]
    renderPage()
    await waitForLayerPage()

    const inventory = screen.getByTestId('layer-inventory')
    expect(within(inventory).getAllByTestId('layer-inventory-row')).toHaveLength(5)
    const filter = within(inventory).getByRole('button', { name: '筛选' })
    await user.click(filter)
    expect(filter).toHaveAttribute('aria-pressed', 'true')
    expect(within(inventory).getAllByTestId('layer-inventory-row')).toHaveLength(4)
  })

  it('shows running progress, skeleton strips and cancel actions while decomposing', async () => {
    const user = userEvent.setup()
    layersState = {}
    layerRuns = [
      layerRun({
        id: 'agent_run_running',
        status: 'running',
        errorCode: null,
        finishedAt: null,
        createdAt: '2026-11-29T03:00:00.000Z'
      })
    ]
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-review-count')).toHaveTextContent('处理中')
    expect(screen.getByRole('progressbar', { name: '正在自动分解' })).toBeInTheDocument()
    for (const step of ['切分图层', '估计 alpha', '合成校验', '等待审查']) {
      expect(screen.getByText(step)).toBeInTheDocument()
    }
    expect(screen.getAllByTestId('layer-thumbnail-skeleton')).toHaveLength(8)
    expect(screen.getByText('分解完成后生成')).toBeInTheDocument()
    expect(screen.getByTestId('layer-inventory-count')).toHaveTextContent('计算中')
    expect(screen.getByTestId('layer-composition-status')).toHaveTextContent('等待分解')
    expect(screen.getByTestId('layer-fact-elapsed')).toHaveTextContent('已用时')
    expect(screen.getByTestId('layer-action-status')).toHaveTextContent('可以离开，任务在后台继续')

    const actions = screen.getByTestId('workbench-actions')
    await user.click(within(actions).getByRole('button', { name: '取消分解' }))
    expect(mutationApi.interruptAgentRun).toHaveBeenCalledWith('agent_run_running')
    expect(within(actions).queryByRole('link', { name: '返回立绘准备' })).not.toBeInTheDocument()
    expect(within(actions).queryByRole('button', { name: '采用这套图层' })).not.toBeInTheDocument()
  })

  it('keeps the inspector to the two design cards', async () => {
    renderPage()
    await waitForLayerPage()

    const inspector = screen.getByRole('complementary', { name: 'Inspector' })
    expect(within(inspector).getByTestId('layer-inventory')).toBeInTheDocument()
    expect(within(inspector).getByTestId('layer-composition-check')).toBeInTheDocument()
    expect(within(inspector).queryByTestId('psd-import-control')).not.toBeInTheDocument()
    expect(within(inspector).queryByText('See-through 分解')).not.toBeInTheDocument()
    expect(within(inspector).queryByTestId('layer-candidate-list')).not.toBeInTheDocument()
    expect(within(inspector).queryByTestId('live2d-stage-gate-strip')).not.toBeInTheDocument()
  })

  it('shows the failed decomposition state with empty inventory and retry actions', async () => {
    const user = userEvent.setup()
    layersState = {}
    layerRuns = [layerRun()]
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'failed')
    expect(screen.getByTestId('layer-review-count')).toHaveTextContent('没有产出')
    expect(
      screen.getByText('分解服务不可用：连接超时，没有返回任何图层。可以重试，或直接导入自己的 PSD。')
    ).toBeInTheDocument()
    expect(screen.getByTestId('layer-inventory-count')).toHaveTextContent('0 层')
    expect(screen.getByText('分解没有返回图层')).toBeInTheDocument()
    expect(screen.getByTestId('layer-inventory-footer')).toHaveTextContent('图层 0 · 文件夹 0 · 空白层 0')
    expect(screen.getByTestId('layer-composition-status')).toHaveTextContent('没有可校验内容')
    expect(screen.getByText('没有图层缩略可以对照 先重新分层，或导入自己的 PSD。')).toBeInTheDocument()
    expect(screen.getByTestId('layer-action-status')).toHaveTextContent('已保留错误记录')
    expect(screen.queryByTestId('psd-import-control')).not.toBeInTheDocument()
    expect(screen.queryByTestId('agent-run-panel-agent_run_failed')).not.toBeInTheDocument()

    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('button', { name: '重新分层' })).toBeInTheDocument()
    await user.click(within(actions).getByRole('button', { name: '导入自己的 PSD' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('选择 PSD 文件')).toBeEnabled()
  })

  it('flags a composition error above the threshold while keeping adoption available with a warning', async () => {
    candidates = [
      candidate({
        candidateState: layerState({
          items: [...REQUIRED_ITEMS, { id: 'layer_clothes', role: 'clothes' }]
        }),
        evidence: {
          providerMode: 'private_worker',
          providerVersion: '3',
          feather: 0.5,
          minLayerAreaPx2: 400,
          compositeErrorPercent: 4.2,
          missingRiskRegions: 3,
          occludedRegions: 2,
          issueLayerRoles: ['face', 'clothes'],
          compositionNote: '先看候选，但这一版进图层工作台后必须修：脸层与服装层边界错位 2px。'
        }
      })
    ]
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-composition-status')).toHaveTextContent('误差超阈值')
    const compositeRow = screen.getByTestId('layer-composition-row-composite')
    expect(compositeRow).toHaveTextContent('4.2%（阈值 2%）')
    expect(compositeRow).toHaveTextContent('超阈值')
    expect(screen.getByTestId('layer-composition-row-missing')).toHaveTextContent('3 处')
    expect(
      screen.getByText('先看候选，但这一版进图层工作台后必须修：脸层与服装层边界错位 2px。')
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId('layer-thumbnail-strip'))
        .getAllByTestId('layer-thumbnail')
        .filter((entry) => entry.getAttribute('data-flagged') === 'true')
    ).toHaveLength(2)
    expect(screen.getByTestId('layer-action-status')).toHaveTextContent('采用后仍需在图层工作台修层')

    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('button', { name: '重新分层' })).toBeInTheDocument()
    expect(within(actions).getByRole('button', { name: '采用这套图层' })).toBeEnabled()
    expect(within(actions).queryByRole('link', { name: '返回立绘准备' })).not.toBeInTheDocument()
  })

  it('does not change stage or navigate when the accept mutation fails', async () => {
    const user = userEvent.setup()
    candidates = [candidate()]
    mutationApi.acceptEditRun.mockRejectedValue(new Error('接受失败'))
    renderPage()
    await waitForLayerPage()

    const actions = screen.getByTestId('workbench-actions')
    await user.click(within(actions).getByRole('button', { name: '采用这套图层' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('接受失败')
    expect(screen.getByTestId('layer-page').querySelector('[role="alert"]')).toBeNull()
    expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc_layers', 'edit_run_1', 4)
    expect(mutationApi.setLive2DStage).not.toHaveBeenCalled()
    const location = screen.getByTestId('location-display').textContent ?? ''
    expect(location).toContain('stage=layers')
    expect(location).not.toContain('stage=psd')
  })
})
