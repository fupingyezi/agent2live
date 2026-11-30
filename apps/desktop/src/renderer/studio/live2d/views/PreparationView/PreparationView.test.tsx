// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LIVE2D_BOARD_GENERATION_SCHEMA, LIVE2D_BOARD_PROMPT_SCHEMA } from '@agent2live/contracts'
import { NotificationProvider } from '@agent2live/design-system'
import type { ArtVersionDto, PromptVersionDto } from '@studio/api'

const queryApi = vi.hoisted(() => ({
  getLive2DVersion: vi.fn(),
  getLive2DProject: vi.fn(),
  listLive2DDocuments: vi.fn(),
  getLive2DDocument: vi.fn(),
  listLive2DOperations: vi.fn(),
  listLive2DEditRuns: vi.fn()
}))

vi.mock('../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  patchLive2DDocument: vi.fn(),
  undoLive2DDocument: vi.fn(),
  redoLive2DDocument: vi.fn(),
  startLive2DBoardPrompt: vi.fn(),
  replaceLive2DBoardPrompt: vi.fn(),
  startLive2DBoardGeneration: vi.fn(),
  uploadLive2DPreparationSource: vi.fn(),
  acceptEditRun: vi.fn(),
  rejectEditRun: vi.fn(),
  interruptAgentRun: vi.fn()
}))

vi.mock('../../api/mutations', () => mutationApi)

const studioApi = vi.hoisted(() => ({
  listProviders: vi.fn(),
  listArtVersions: vi.fn(),
  getPromptVersion: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...studioApi
}))

vi.mock('@studio/hooks', () => ({
  useAssetUrl: () => ({
    url: 'blob:preparation',
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
}))

import { PreparationView } from './PreparationView'
import type {
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto
} from '../../api/types'

const version: Live2DProjectVersionDto = {
  id: 'l2dv_1',
  live2dProjectId: 'l2d_1',
  parentVersionId: null,
  sourceArtVersionId: 'art_1',
  sourceArtVersionNumber: 4,
  versionNumber: 1,
  stage: 'preparation',
  createdAt: '2026-11-30T01:00:00.000Z',
  updatedAt: '2026-11-30T01:00:00.000Z',
  rowVersion: 1
}

const project: Live2DProjectDto = {
  id: 'l2d_1',
  artProjectId: 'artp_1',
  title: 'Live2D 制作',
  activeVersionId: 'l2dv_1',
  createdAt: '2026-11-30T01:00:00.000Z',
  updatedAt: '2026-11-30T01:00:00.000Z',
  rowVersion: 1
}

const artVersion: ArtVersionDto = {
  id: 'art_1',
  artProjectId: 'artp_1',
  versionNumber: 4,
  artworkAssetId: 'asset_source',
  promptVersionId: 'prompt_v1',
  generationId: null,
  parentVersionId: null,
  originVersionId: null,
  sourceKind: 'generated',
  source: {},
  validation: { width: 2048, height: 3072 },
  canvasTransform: {},
  contentHash: 'f'.repeat(64),
  createdAt: '2026-11-30T01:00:00.000Z'
}

const promptVersion = {
  id: 'prompt_v1',
  versionNumber: 5,
  parentVersionId: null,
  contentHash: 'e'.repeat(64),
  createdAt: '2026-11-30T01:00:00.000Z',
  artProjectId: 'artp_1',
  inputSubmissionId: 'submission_1',
  characterBriefVersionId: null,
  state: { fullPrompt: '来源立绘提示词' },
  references: []
} as unknown as PromptVersionDto

let state: Record<string, unknown>

let editRuns: Live2DEditRunDto[]

let rowVersion: number

function document(): Live2DDocumentDto {
  return {
    id: 'doc_prep',
    live2dProjectVersionId: 'l2dv_1',
    kind: 'preparation',
    state,
    contentHash: `hash_${rowVersion}`,
    createdAt: '2026-11-30T01:00:00.000Z',
    updatedAt: '2026-11-30T01:00:00.000Z',
    rowVersion
  }
}

function editRun(overrides: Partial<Live2DEditRunDto>): Live2DEditRunDto {
  return {
    id: 'edit_1',
    agentRunId: 'run_1',
    documentId: 'doc_prep',
    intent: '调整提示词',
    operationSource: 'ai',
    status: 'preview_ready',
    proposalSchema: LIVE2D_BOARD_PROMPT_SCHEMA,
    proposalHash: 'a'.repeat(64),
    baseRowVersion: 1,
    baseContentHash: 'hash_1',
    context: {},
    candidateState: null,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    createdAt: '2026-11-30T01:00:00.000Z',
    finishedAt: '2026-11-30T01:00:01.000Z',
    ...overrides
  }
}

function renderPage(): ReturnType<typeof render> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  return render(
    <NotificationProvider>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter
          initialEntries={['/characters/chr_1/live2d?project=l2d_1&version=l2dv_1&stage=prepare']}
        >
          <Routes>
            <Route path="/characters/:characterId/live2d" element={<PreparationView versionId="l2dv_1" />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </NotificationProvider>
  )
}

beforeEach(() => {
  state = {}
  editRuns = []
  rowVersion = 1
  queryApi.getLive2DVersion.mockResolvedValue(version)
  queryApi.getLive2DProject.mockResolvedValue(project)
  queryApi.listLive2DDocuments.mockResolvedValue([document()])
  queryApi.getLive2DDocument.mockImplementation(async () => document())
  queryApi.listLive2DOperations.mockResolvedValue([])
  queryApi.listLive2DEditRuns.mockImplementation(async () => editRuns)
  studioApi.listProviders.mockResolvedValue([])
  studioApi.listArtVersions.mockResolvedValue([artVersion])
  studioApi.getPromptVersion.mockResolvedValue(promptVersion)
  mutationApi.startLive2DBoardPrompt.mockResolvedValue({ agentRunId: 'run_prompt' })
  mutationApi.startLive2DBoardGeneration.mockResolvedValue({ agentRunId: 'run_board' })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Live2D preparation page', () => {
  it('starts prompt writing from the page without a confirmation dialog', async () => {
    const user = userEvent.setup()
    renderPage()
    const input = await screen.findByPlaceholderText('描述角色板，或说哪里不满意')
    await waitFor(() => expect(input).toBeEnabled())
    await user.type(input, '全身站姿，双手露出来')
    await user.click(
      within(screen.getByTestId('workbench-actions')).getByRole('button', { name: '让 Agent 写提示词' })
    )

    expect(mutationApi.startLive2DBoardPrompt).toHaveBeenCalledWith(
      'doc_prep',
      expect.objectContaining({ feedback: '全身站姿，双手露出来' })
    )
    expect(await screen.findByText('全身站姿，双手露出来')).toBeInTheDocument()
    expect(screen.getByLabelText('Agent 正在写提示词')).toBeInTheDocument()
  })

  it('shows the applied full prompt and board generation action', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    }
    renderPage()

    expect(await screen.findByText('完整角色板提示词')).toBeInTheDocument()
    expect(screen.getByText('还没有角色板')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '生成角色板' })).toBeEnabled()
    })
  })

  it('shows a prompt proposal diff and applies the whole proposal', async () => {
    editRuns = [
      editRun({
        candidateState: {
          boardPrompt: '新的完整角色板提示词',
          boardPromptHash: 'b'.repeat(64)
        }
      })
    ]
    const user = userEvent.setup()
    renderPage()

    const dialog = await screen.findByRole('dialog', { name: '提示词提案' })
    expect(within(dialog).getByText('新的完整角色板提示词')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: '应用全部' }))
    expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc_prep', 'edit_1', 1)
  })

  it('keeps a pending prompt proposal reachable after closing its dialog', async () => {
    editRuns = [
      editRun({
        candidateState: {
          boardPrompt: '新的完整角色板提示词',
          boardPromptHash: 'b'.repeat(64)
        }
      })
    ]
    const user = userEvent.setup()
    renderPage()

    const dialog = await screen.findByRole('dialog', { name: '提示词提案' })
    await user.click(within(dialog).getByRole('button', { name: '关闭' }))
    await user.click(await screen.findByRole('button', { name: '查看提案' }))
    expect(await screen.findByRole('dialog', { name: '提示词提案' })).toBeInTheDocument()
  })

  it('explains an expired prompt proposal without allowing it to be applied', async () => {
    editRuns = [editRun({ status: 'stale', candidateState: { boardPrompt: '过期提案' } })]
    renderPage()

    expect(await screen.findByText('提示词提案已过期，请重新让 AI 修改。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '应用全部' })).not.toBeInTheDocument()
  })

  it('accepts a generated board candidate', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    }
    editRuns = [
      editRun({
        proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
        candidateState: {
          boardArtAssetId: 'asset_candidate',
          boardPromptHashAtGeneration: 'a'.repeat(64),
          boardGenerationCount: 1,
          ready: true
        }
      })
    ]
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: '接受角色板' }))
    expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc_prep', 'edit_1', 1)
  })

  it('moves an action failure from the page body into the global notification region', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    }
    editRuns = [
      editRun({
        proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
        candidateState: {
          boardArtAssetId: 'asset_candidate',
          boardPromptHashAtGeneration: 'a'.repeat(64),
          boardGenerationCount: 1,
          ready: true
        }
      })
    ]
    mutationApi.acceptEditRun.mockRejectedValueOnce(new Error('接受失败'))
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: '接受角色板' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('接受失败')
    expect(screen.getByTestId('preparation-page').querySelector('[role="alert"]')).toBeNull()
  })

  it('renders the frozen generation state while the board is being created', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    }
    const user = userEvent.setup()
    renderPage()

    const generate = await screen.findByRole('button', { name: '生成角色板' })
    await waitFor(() => expect(generate).toBeEnabled())
    await user.click(generate)

    expect(await screen.findByText('暂时不能输入')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消生成' })).toBeInTheDocument()
    expect(screen.getAllByText(/已冻结/).length).toBeGreaterThan(0)
  })

  it('allows an old-prompt board to enter layering', async () => {
    state = {
      boardPrompt: '新的提示词',
      boardPromptHash: 'b'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 3,
      ready: true
    }
    renderPage()

    expect((await screen.findAllByText('来自旧提示词')).length).toBeGreaterThan(0)
    expect(screen.getByText('当前角色板仍是按旧提示词生成的')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: '进入分层' })).toBeEnabled()
  })

  it('replaces the current full prompt from the editor', async () => {
    state = {
      boardPrompt: '旧完整提示词',
      boardPromptHash: 'a'.repeat(64)
    }
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: '查看完整提示词' }))
    const dialog = await screen.findByRole('dialog', { name: '角色板提示词' })
    await user.click(within(dialog).getByRole('button', { name: '编辑提示词' }))
    const editor = screen.getByRole('textbox', { name: '角色板提示词' })
    fireEvent.change(editor, { target: { value: '手工修改后的完整提示词' } })
    await user.click(within(dialog).getByRole('button', { name: '确认替换' }))

    await waitFor(() => {
      expect(mutationApi.replaceLive2DBoardPrompt).toHaveBeenCalledWith(
        'doc_prep',
        { prompt: '手工修改后的完整提示词' },
        1
      )
    })
  })
})
