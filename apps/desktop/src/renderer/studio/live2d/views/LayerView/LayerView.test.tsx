// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import type {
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
  getLive2DVersion: vi.fn()
}))

vi.mock('../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  acceptEditRun: vi.fn(),
  rejectEditRun: vi.fn(),
  setLive2DStage: vi.fn(),
  startLayerPsdImport: vi.fn(),
  startSeeThroughRun: vi.fn()
}))

vi.mock('../../api/mutations', () => mutationApi)

const studioApi = vi.hoisted(() => ({
  listProviders: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...studioApi
}))

vi.mock('@studio/hooks', () => ({
  useAssetUrl: () => ({ url: 'blob:mock-asset', mediaType: 'image/png', isLoading: false, error: null })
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
})

interface LayerItemInput {
  id: string
  role: string
  name?: string
  previewAssetId?: string
}

function layerItems(items: LayerItemInput[]) {
  return items.map((item) => ({
    id: item.id,
    name: item.name ?? item.id,
    role: item.role,
    bbox: [0, 0, 1024, 1024],
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    previewAssetId: item.previewAssetId ?? `ast_${item.id}`,
    locked: false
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
    evidence: {},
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
  queryApi.getSeeThroughModes.mockReset().mockImplementation(async () => ({ modes: availableModes }))
  queryApi.getLive2DVersion.mockReset().mockImplementation(async () => versionOf())
  studioApi.listProviders.mockReset().mockResolvedValue([])
  mutationApi.acceptEditRun.mockReset().mockImplementation(async () => layersDocument())
  mutationApi.rejectEditRun.mockReset().mockImplementation(async () => candidate())
  mutationApi.setLive2DStage.mockReset().mockImplementation(async () => versionOf())
  mutationApi.startLayerPsdImport.mockReset()
  mutationApi.startSeeThroughRun.mockReset()
})

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/characters/chr_1/live2d?project=l2d_1&version=l2dv_1&stage=layers']}>
        <LocationView />
        <Routes>
          <Route
            path="/characters/:characterId/live2d"
            element={<LayerView characterId="chr_1" projectId="l2d_1" versionId="l2dv_1" versionNumber={1} />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

async function waitForLayerPage(): Promise<void> {
  await screen.findByTestId('layer-page')
}

describe('LayerView', () => {
  it('shows the empty state with preparation and PSD import actions when layer-ready art is missing', async () => {
    const user = userEvent.setup()
    preparationState = {}
    renderPage()
    await waitForLayerPage()

    expect(screen.getByText('还没有分层用立绘')).toBeInTheDocument()
    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'empty')
    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('link', { name: '返回准备' })).toHaveAttribute(
      'href',
      '/characters/chr_1/live2d?project=l2d_1&version=l2dv_1&stage=prepare'
    )
    expect(screen.getByLabelText('选择 PSD 文件')).toBeEnabled()

    await user.click(screen.getByRole('button', { name: '去完成立绘准备' }))

    await waitFor(() => {
      const location = screen.getByTestId('location-display').textContent ?? ''
      expect(location).toContain('stage=prepare')
    })
  })

  it('sends no See-through request when the consent dialog is declined', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '运行 See-through 分解' }))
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

    const card = screen.getByTestId('layer-candidate-edit_run_1')
    expect(within(card).getByText('缺少必需角色：嘴')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '采用这套图层' })).toBeDisabled()

    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('button', { name: '采用这套图层' })).toBeDisabled()
    expect(within(actions).getByTestId('layer-action-status')).toHaveTextContent('缺少必需角色：嘴')
  })

  it('keeps a stale candidate visible but refuses to adopt it', async () => {
    candidates = [candidate({ status: 'stale' })]
    renderPage()
    await waitForLayerPage()

    const card = screen.getByTestId('layer-candidate-edit_run_1')
    expect(within(card).getByText('PSD 导入')).toBeInTheDocument()
    expect(within(card).getByText('基准已变化')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '采用这套图层' })).toBeDisabled()

    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('button', { name: '采用这套图层' })).toBeDisabled()
    expect(within(actions).getByTestId('layer-action-status')).toHaveTextContent('基准图层已变化')
  })

  it('cancels an in-flight PSD upload without writing the layer document', async () => {
    const user = userEvent.setup()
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

  it('adopts a candidate and navigates to the PSD stage for the same version', async () => {
    const user = userEvent.setup()
    candidates = [candidate()]
    renderPage()
    await waitForLayerPage()

    const card = screen.getByTestId('layer-candidate-edit_run_1')
    const acceptButton = within(card).getByRole('button', { name: '采用这套图层' })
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
    candidates = [
      candidate({ id: 'edit_run_new', intent: '最新的候选', createdAt: '2026-11-29T04:00:00.000Z' }),
      candidate({ id: 'edit_run_old', intent: '较早的候选', createdAt: '2026-11-29T03:00:00.000Z' })
    ]
    renderPage()
    await waitForLayerPage()

    const summary = screen.getByLabelText('候选摘要')
    expect(within(summary).getByText('最新的候选')).toBeInTheDocument()
    expect(within(summary).queryByText('较早的候选')).not.toBeInTheDocument()
  })

  it('restores a failed layer run after reload so the failure stays reachable', async () => {
    layerRuns = [layerRun()]
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'failed')
    expect(await screen.findByTestId('agent-run-panel-agent_run_failed')).toBeInTheDocument()
  })

  it('offers only the See-through modes configured by the deployment', async () => {
    const user = userEvent.setup()
    availableModes = ['hf_space']
    renderPage()
    await waitForLayerPage()

    await user.click(screen.getByRole('button', { name: '运行 See-through 分解' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('option', { name: '私有 Worker' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('option', { name: 'Hugging Face Space' })).toBeInTheDocument()
  })

  it('renders one workbench layout with exactly the three required bottom actions', async () => {
    renderPage()
    await waitForLayerPage()

    expect(screen.getAllByTestId('workbench-layout')).toHaveLength(1)
    expect(screen.getAllByTestId('workbench-actions')).toHaveLength(1)
    const actions = screen.getByTestId('workbench-actions')
    expect(within(actions).getByRole('link', { name: '返回准备' })).toBeInTheDocument()
    expect(within(actions).getByRole('button', { name: '导入自己的 PSD' })).toBeInTheDocument()
    expect(within(actions).getByRole('button', { name: '采用这套图层' })).toBeInTheDocument()
    expect(within(actions).queryByRole('button', { name: 'See-through 分解' })).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary', { name: '页面上下文' })).not.toBeInTheDocument()
  })

  it('keeps PSD import above See-through in the inspector', async () => {
    renderPage()
    await waitForLayerPage()

    const importControl = screen.getByTestId('psd-import-control')
    const seeThrough = screen.getByLabelText('See-through 分解')
    expect(importControl.compareDocumentPosition(seeThrough) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps PSD import available after a failed decomposition run', async () => {
    const user = userEvent.setup()
    layerRuns = [layerRun()]
    renderPage()
    await waitForLayerPage()

    expect(screen.getByTestId('layer-page')).toHaveAttribute('data-state', 'failed')
    expect(screen.getByRole('heading', { level: 2, name: '最近一次运行失败' })).toBeInTheDocument()
    const fileInput = screen.getByLabelText('选择 PSD 文件')
    expect(fileInput).toBeEnabled()

    await user.click(
      within(screen.getByTestId('workbench-actions')).getByRole('button', { name: '导入自己的 PSD' })
    )
    expect(fileInput).toHaveFocus()
  })

  it('does not change stage or navigate when the accept mutation fails', async () => {
    const user = userEvent.setup()
    candidates = [candidate()]
    mutationApi.acceptEditRun.mockRejectedValue(new Error('接受失败'))
    renderPage()
    await waitForLayerPage()

    const actions = screen.getByTestId('workbench-actions')
    await user.click(within(actions).getByRole('button', { name: '采用这套图层' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('接受失败')
    expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc_layers', 'edit_run_1', 4)
    expect(mutationApi.setLive2DStage).not.toHaveBeenCalled()
    const location = screen.getByTestId('location-display').textContent ?? ''
    expect(location).toContain('stage=layers')
    expect(location).not.toContain('stage=psd')
  })
})
