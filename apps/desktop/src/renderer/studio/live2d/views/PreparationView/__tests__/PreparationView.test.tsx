// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  type AgentRunStatus
} from '@agent2live/contracts'
import { NotificationProvider } from '@agent2live/ui-kit'
import type { ArtVersionDto, PromptVersionDto, ProviderConnectionDto } from '@studio/api'

const queryApi = vi.hoisted(() => ({
  getLive2DVersion: vi.fn(),
  getLive2DProject: vi.fn(),
  listLive2DDocuments: vi.fn(),
  getLive2DDocument: vi.fn(),
  listLive2DOperations: vi.fn(),
  listLive2DEditRuns: vi.fn()
}))

vi.mock('../../../api/queries', () => queryApi)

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
  interruptAgentRun: vi.fn(),
  setLive2DStage: vi.fn()
}))

vi.mock('../../../api/mutations', () => mutationApi)

const studioApi = vi.hoisted(() => ({
  listProviders: vi.fn(),
  listArtVersions: vi.fn(),
  getPromptVersion: vi.fn(),
  interruptAgentRun: vi.fn()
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

import { PreparationView } from '../PreparationView'
import type {
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto
} from '../../../api/types'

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

const imageCapabilities = {
  schemaVersion: 'provider-capabilities/1' as const,
  image: {
    maxReferenceImages: 4,
    maxPromptChars: 20_000,
    supportsNegativePrompt: false,
    supportsWeightSyntax: false,
    supportsSeed: true,
    maxCount: 4,
    sizes: ['1024x1792']
  }
}

const imageProvider: ProviderConnectionDto = {
  id: 'conn_image',
  label: 'Mock 生图',
  kind: 'image',
  adapter: 'mock',
  baseUrl: null,
  presetId: null,
  defaultModelId: 'mock-image',
  enabled: true,
  models: [
    {
      id: 'mock-image',
      name: null,
      kind: 'image',
      adapter: 'mock',
      capabilities: imageCapabilities
    }
  ],
  modelsRefreshedAt: null,
  hasSecret: false,
  createdAt: '2026-11-30T01:00:00.000Z',
  updatedAt: '2026-11-30T01:00:00.000Z',
  rowVersion: 1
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
    resultId: 'default',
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
    candidateOperations: null,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    createdAt: '2026-11-30T01:00:00.000Z',
    finishedAt: '2026-11-30T01:00:01.000Z',
    ...overrides
  }
}

function LocationDisplay(): React.ReactElement {
  const location = useLocation()
  return <div data-testid="location-display">{`${location.pathname}${location.search}`}</div>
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
          <LocationDisplay />
        </MemoryRouter>
      </QueryClientProvider>
    </NotificationProvider>
  )
}

beforeEach(() => {
  runApi.statuses.clear()
  state = {}
  editRuns = []
  rowVersion = 1
  queryApi.getLive2DVersion.mockResolvedValue(version)
  queryApi.getLive2DProject.mockResolvedValue(project)
  queryApi.listLive2DDocuments.mockResolvedValue([document()])
  queryApi.getLive2DDocument.mockImplementation(async () => document())
  queryApi.listLive2DOperations.mockResolvedValue([])
  queryApi.listLive2DEditRuns.mockImplementation(async () => editRuns)
  studioApi.listProviders.mockResolvedValue([imageProvider])
  studioApi.listArtVersions.mockResolvedValue([artVersion])
  studioApi.getPromptVersion.mockResolvedValue(promptVersion)
  mutationApi.startLive2DBoardPrompt.mockResolvedValue({
    agentRunId: 'run_prompt',
    sessionId: 'ases_prepare_1'
  })
  mutationApi.startLive2DBoardGeneration.mockResolvedValue({ agentRunId: 'run_board' })
  mutationApi.setLive2DStage.mockResolvedValue({ ...version, stage: 'layers', rowVersion: 2 })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Live2D preparation page', () => {
  it('shows the applied full prompt and board generation action', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    }
    renderPage()

    expect(await screen.findByText('完整角色板提示词')).toBeInTheDocument()
    expect(screen.getByText('角色板未生成')).toBeInTheDocument()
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

    const notice = await screen.findByText('提示词提案已过期')
    expect(notice.closest('[data-chat-dock]')).not.toBeNull()
    expect(screen.getByText('重新生成后再接受，旧提案不会写回文档。')).toBeInTheDocument()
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

  it('starts board generation from the configured generation dialog', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    }
    const user = userEvent.setup()
    renderPage()

    const generate = await screen.findByRole('button', { name: '生成角色板' })
    await waitFor(() => expect(generate).toBeEnabled())
    await user.click(generate)

    expect(await screen.findByText(/本次计划生成 7 张图片/)).toBeInTheDocument()
    const submit = await screen.findByRole('button', { name: '开始生成' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)

    await waitFor(() => {
      expect(mutationApi.startLive2DBoardGeneration).toHaveBeenCalledWith('doc_prep', {
        boardPromptHash: 'a'.repeat(64),
        model: { connectionId: 'conn_image', modelId: 'mock-image' },
        size: '1024x1792'
      })
    })
    expect(await screen.findByRole('textbox', { name: '描述角色板' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '取消生成' })).toBeInTheDocument()
    expect(screen.queryByText(/已冻结/)).not.toBeInTheDocument()
  })

  it('shows the generated board reference images beside the main board and switches the preview on click', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 1,
      boardReferenceAssets: [
        { assetId: 'asset_expression', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' },
        { assetId: 'asset_palette', role: 'palette', label: '配色参考' }
      ],
      ready: true
    }
    const user = userEvent.setup()
    renderPage()

    const strip = await screen.findByTestId('board-reference-strip')
    expect(within(strip).getByTestId('board-main-item')).toBeInTheDocument()
    expect(within(strip).getAllByTestId('board-reference-item')).toHaveLength(2)
    expect(within(strip).getByText('主视图')).toBeInTheDocument()
    expect(within(strip).getByText('表情参考 · 闭眼')).toBeInTheDocument()
    expect(within(strip).getByText('配色参考')).toBeInTheDocument()
    const main = within(strip).getByRole('button', { name: '查看主视图' })
    const palette = within(strip).getByRole('button', { name: '查看参考图 配色参考' })
    expect(main).toHaveAttribute('aria-pressed', 'true')
    expect(palette).toBeEnabled()
    expect(palette).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('tabpanel', { name: '角色板' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '角色板' })).toHaveAttribute('src', 'blob:asset_board')

    await user.click(palette)

    expect(main).toHaveAttribute('aria-pressed', 'false')
    expect(palette).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('tabpanel', { name: '配色参考' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '配色参考' })).toHaveAttribute('src', 'blob:asset_palette')

    await user.click(main)

    expect(main).toHaveAttribute('aria-pressed', 'true')
    expect(palette).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('img', { name: '角色板' })).toHaveAttribute('src', 'blob:asset_board')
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

    expect((await screen.findAllByText('提示词已过期')).length).toBeGreaterThan(0)
    expect(screen.getByText('当前角色板对应的提示词已过期')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: '进入分层' })).toBeEnabled()
  })

  it('advances the version stage before entering layering', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 1,
      ready: true
    }
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: '进入分层' }))

    await waitFor(() => {
      expect(mutationApi.setLive2DStage).toHaveBeenCalledWith('l2dv_1', 'layers', 1)
    })
    const location = screen.getByTestId('location-display').textContent ?? ''
    expect(location).toContain('stage=layers')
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

  it('shows partial expression failures and retries them bound to the current main hash', async () => {
    state = {
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardArtContentHash: 'b'.repeat(64),
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 1,
      boardExpressionFailures: [{ actionKey: 'eyes.closed', label: '闭眼', reason: '内容被提供方拒绝' }],
      target: {
        schemaVersion: 'live2d-target-requirements/1',
        bodyRange: 'bust',
        requireHands: false,
        requireFeet: false,
        expressions: [],
        mouthShapes: 'basic',
        motionRange: 'medium',
        background: 'transparent'
      },
      ready: true
    }
    const user = userEvent.setup()
    renderPage()

    const failures = await screen.findByTestId('board-expression-failures')
    expect(failures).toHaveTextContent('主图可用，表情未齐')
    expect(failures).toHaveTextContent('闭眼（内容被提供方拒绝）')
    const retry = within(failures).getByRole('button', { name: '重试未完成表情' })
    await waitFor(() => expect(retry).toBeEnabled())
    await user.click(retry)

    expect(await screen.findByText(/本次仅重新生成 1 个未完成表情/)).toBeInTheDocument()
    const submit = await screen.findByRole('button', { name: '开始重试' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)
    await waitFor(() => {
      expect(mutationApi.startLive2DBoardGeneration).toHaveBeenCalledWith('doc_prep', {
        boardPromptHash: 'a'.repeat(64),
        model: { connectionId: 'conn_image', modelId: 'mock-image' },
        size: '1024x1792',
        expressionRetry: {
          mainHash: 'b'.repeat(64),
          actions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
        }
      })
    })
  })
})

it('sends a default prompt intent and opens the matching proposal only after completion', async () => {
  const user = userEvent.setup()
  renderPage()
  const button = await screen.findByRole('button', { name: '一键生成提示词' })
  await waitFor(() => expect(button).toBeEnabled())
  await user.click(button)
  expect(mutationApi.startLive2DBoardPrompt).toHaveBeenCalledWith(
    'doc_prep',
    expect.objectContaining({ feedback: '生成角色板提示词' })
  )
  const panel = await screen.findByTestId('agent-run-panel-run_prompt')
  expect(panel).toBeVisible()
  expect(screen.getByText('生成角色板提示词', { selector: 'article p' })).toBeInTheDocument()
  expect(screen.queryByRole('dialog', { name: '提示词提案' })).not.toBeInTheDocument()

  editRuns = [
    editRun({ id: 'edit_other', agentRunId: 'run_other', candidateState: { boardPrompt: '其他运行提案' } }),
    editRun({
      id: 'edit_current',
      agentRunId: 'run_prompt',
      candidateState: { boardPrompt: '本轮生成的提示词', boardPromptHash: 'b'.repeat(64) }
    })
  ]
  act(() => {
    runApi.statuses.set('run_prompt', 'completed')
    runApi.listeners.forEach((listener) => listener())
  })
  const dialog = await screen.findByRole('dialog', { name: '提示词提案' })
  expect(within(dialog).getByText('本轮生成的提示词')).toBeInTheDocument()
  expect(within(dialog).queryByText('其他运行提案')).not.toBeInTheDocument()
  await user.click(within(dialog).getByRole('button', { name: '应用全部' }))
  expect(mutationApi.acceptEditRun).toHaveBeenCalledWith('doc_prep', 'edit_current', 1)
})

const runApi = vi.hoisted(() => ({
  statuses: new Map<string, AgentRunStatus>(),
  listeners: new Set<() => void>()
}))

vi.mock('@renderer/shared', async (importOriginal) => {
  const original = await importOriginal<typeof import('@renderer/shared')>()
  const react = await import('react')
  return {
    ...original,
    useAgentRun: (runId: string | null) => {
      const status = react.useSyncExternalStore(
        (listener) => {
          runApi.listeners.add(listener)
          return () => {
            runApi.listeners.delete(listener)
          }
        },
        () => runApi.statuses.get(runId ?? '') ?? 'queued'
      )
      return {
        run: {
          id: runId ?? 'run_prompt',
          definitionId: 'live2d.preparation.board_prompt',
          definitionVersion: '1.0.0',
          scope: { kind: 'live2dDocument', id: 'doc_prep' },
          inputHash: 'a'.repeat(64),
          output: null,
          errorCode: null,
          status,
          createdAt: '2026-11-30T00:00:00.000Z',
          finishedAt: status === 'completed' ? '2026-11-30T00:00:01.000Z' : null
        },
        events: [],
        status: status === 'completed' ? 'finished' : 'streaming',
        error: null
      } as ReturnType<typeof original.useAgentRun>
    }
  }
})

it('starts prompt writing from the page without a confirmation dialog', async () => {
  const user = userEvent.setup()
  renderPage()
  const input = await screen.findByPlaceholderText('描述角色板的具体需求')
  const assistantCopy = await screen.findByText('描述希望的角色外观，整理为角色板提示词。')
  expect(assistantCopy).toBeInTheDocument()
  expect(assistantCopy).not.toHaveTextContent(/[你我]|？|先|然后|并且|再/)
  await waitFor(() => expect(input).toBeEnabled())
  await user.type(input, '全身站姿，双手露出来')
  await user.click(screen.getByRole('button', { name: '一键生成提示词' }))

  expect(mutationApi.startLive2DBoardPrompt).toHaveBeenCalledWith(
    'doc_prep',
    expect.objectContaining({ feedback: '全身站姿，双手露出来' })
  )
  expect(await screen.findByText('全身站姿，双手露出来')).toBeInTheDocument()
  const log = screen.getByRole('log', { name: '提示词对话对话' })
  const panel = await within(log).findByTestId('agent-run-panel-run_prompt')
  expect(panel).toBeVisible()
  expect(
    within(log).getByText('全身站姿，双手露出来').closest('article')!.compareDocumentPosition(panel) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  expect(screen.queryByLabelText('正在写提示词')).not.toBeInTheDocument()
})
