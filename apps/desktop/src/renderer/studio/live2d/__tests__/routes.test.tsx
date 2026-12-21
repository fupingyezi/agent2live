// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryRouter } from 'react-router-dom'
import { NotificationProvider } from '@agent2live/ui-kit'
import type { ArtProjectDto, ArtVersionDto, CharacterDto } from '@studio/api'
import type { Live2DProjectDto, Live2DProjectVersionDto } from '../api/types'

const studioApi = vi.hoisted(() => ({
  getCharacter: vi.fn(),
  getArtProject: vi.fn(),
  listArtVersions: vi.fn(),
  listProviders: vi.fn(),
  getPromptVersion: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...studioApi
}))

const queryApi = vi.hoisted(() => ({
  getLive2DProject: vi.fn(),
  getLive2DVersion: vi.fn(),
  getLive2DDocument: vi.fn(),
  getAgentRun: vi.fn(),
  getLive2DAudit: vi.fn(),
  listLive2DProjects: vi.fn(),
  listLive2DVersions: vi.fn(),
  listLive2DDocuments: vi.fn(),
  listLive2DAudits: vi.fn(),
  listLive2DEditRuns: vi.fn(),
  listLive2DOperations: vi.fn(),
  listModelBuilds: vi.fn()
}))

vi.mock('../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  createLive2DProject: vi.fn(),
  createLive2DVersion: vi.fn(),
  openLive2DVersion: vi.fn(),
  patchLive2DDocument: vi.fn(),
  undoLive2DDocument: vi.fn(),
  redoLive2DDocument: vi.fn(),
  startLive2DAudit: vi.fn(),
  decideLive2DAudit: vi.fn(),
  markLive2DPreparationReady: vi.fn(),
  startPreparationPlan: vi.fn(),
  startReadyArtRuns: vi.fn(),
  uploadReadyArt: vi.fn(),
  acceptEditRun: vi.fn(),
  rejectEditRun: vi.fn()
}))

vi.mock('../api/mutations', () => mutationApi)

const viewsMock = vi.hoisted(() => ({ preparationDirty: false }))

interface DirtyPreparationViewProps {
  onDirtyChange?: (dirty: boolean) => void
}

vi.mock('../views', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../views')>()
  const PreviewPreparationView: React.FC<DirtyPreparationViewProps> = ({ onDirtyChange }) => {
    React.useEffect(() => {
      if (viewsMock.preparationDirty) onDirtyChange?.(true)
    }, [onDirtyChange])
    return <div data-testid="preparation-page">立绘准备</div>
  }
  return { ...actual, PreparationView: PreviewPreparationView }
})

vi.mock('@studio/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/hooks')>()),
  useAssetUrl: () => ({ url: null, mediaType: null, isLoading: false, error: null })
}))

import { Live2DRoutes } from '../routes'

afterEach(() => {
  cleanup()
})

const character: CharacterDto = {
  id: 'chr_1',
  title: '凛',
  summary: null,
  activeBriefVersionId: null,
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 1
}

const artProject: ArtProjectDto = {
  id: 'artp_1',
  characterId: 'chr_1',
  title: '默认造型',
  description: null,
  stage: 'art_version_active',
  activeVersionId: 'art_1',
  activePromptVersionId: null,
  forkedFrom: null,
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 2,
  deletedAt: null
}

const artVersion: ArtVersionDto = {
  id: 'art_1',
  artProjectId: 'artp_1',
  versionNumber: 1,
  artworkAssetId: 'asset_art_1',
  promptVersionId: 'prompt_v1',
  generationId: null,
  parentVersionId: null,
  originVersionId: null,
  sourceKind: 'generated',
  source: {},
  validation: { width: 2048, height: 2048 },
  canvasTransform: {},
  contentHash: 'f'.repeat(64),
  createdAt: '2026-11-20T01:00:00.000Z'
}

const project: Live2DProjectDto = {
  id: 'l2d_1',
  artProjectId: 'artp_1',
  title: 'Live2D 制作',
  activeVersionId: 'l2dv_1',
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 2
}

const version: Live2DProjectVersionDto = {
  id: 'l2dv_1',
  live2dProjectId: 'l2d_1',
  parentVersionId: null,
  sourceArtVersionId: 'art_1',
  sourceArtVersionNumber: 1,
  versionNumber: 1,
  stage: 'preparation',
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 1
}

function resetMocks(): void {
  studioApi.getCharacter.mockReset().mockResolvedValue(character)
  studioApi.getArtProject.mockReset().mockResolvedValue(artProject)
  studioApi.listArtVersions.mockReset().mockResolvedValue([artVersion])
  studioApi.listProviders.mockReset().mockResolvedValue([])
  studioApi.getPromptVersion.mockReset()

  queryApi.listLive2DProjects.mockReset().mockResolvedValue([])
  queryApi.listLive2DVersions.mockReset().mockResolvedValue([version])
  queryApi.getLive2DProject.mockReset().mockResolvedValue(project)
  queryApi.getLive2DVersion.mockReset().mockResolvedValue(version)
  queryApi.listLive2DDocuments.mockReset().mockResolvedValue([])
  queryApi.listLive2DAudits.mockReset().mockResolvedValue([])
  queryApi.listLive2DEditRuns.mockReset().mockResolvedValue([])
  queryApi.listLive2DOperations.mockReset().mockResolvedValue([])
  queryApi.listModelBuilds.mockReset().mockResolvedValue([])

  mutationApi.createLive2DProject.mockReset().mockResolvedValue(project)
}

beforeEach(() => {
  viewsMock.preparationDirty = false
  resetMocks()
})

function renderRoute(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter(
    [{ path: '/characters/:characterId/live2d', element: <Live2DRoutes /> }],
    { initialEntries: [path] }
  )
  return render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </NotificationProvider>
  )
}

describe('Live2DRoutes project chrome', () => {
  it('renders one project topbar for a clean version', async () => {
    renderRoute('/characters/chr_1/live2d?project=l2d_1&version=l2dv_1&stage=prepare')

    expect(await screen.findByTestId('live2d-project-topbar')).toBeInTheDocument()
    expect(screen.getAllByTestId('live2d-project-topbar')).toHaveLength(1)
    expect(screen.queryByRole('navigation', { name: '切换制作页面' })).not.toBeInTheDocument()
  })

  it('navigates between stages from the topbar without reloading the shell', async () => {
    const user = userEvent.setup()
    renderRoute('/characters/chr_1/live2d?project=l2d_1&version=l2dv_1&stage=prepare')
    await screen.findByTestId('live2d-project-topbar')

    await user.click(screen.getByTestId('live2d-stage-rig'))

    await waitFor(() => {
      expect(screen.getByTestId('live2d-shell')).toHaveAttribute('data-stage', 'rig')
    })
    expect(screen.getAllByTestId('live2d-shell')).toHaveLength(1)
    expect(screen.getByTestId('live2d-stage-rig')).toHaveAttribute('aria-selected', 'true')
  })
})

describe('Live2DRoutes entry resolution', () => {
  it('shows the unselected state without any art or Live2D project parameter', async () => {
    renderRoute('/characters/chr_1/live2d')

    expect(await screen.findByTestId('live2d-entry-empty')).toBeInTheDocument()
    expect(screen.getByText('尚未选择美术项目')).toBeInTheDocument()
  })

  it('offers project creation from the art project entry and opens the workbench shell', async () => {
    const user = userEvent.setup()
    renderRoute('/characters/chr_1/live2d?artProject=artp_1&artVersion=art_1')

    expect(await screen.findByTestId('live2d-entry-create')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: '创建 Live2D 项目' }))

    await waitFor(() => {
      expect(mutationApi.createLive2DProject).toHaveBeenCalledWith('artp_1', {})
    })
    expect(await screen.findByTestId('live2d-shell')).toHaveAttribute('data-project-id', 'l2d_1')
  })

  it('reports a failed project creation through a notification instead of an inline notice', async () => {
    const user = userEvent.setup()
    mutationApi.createLive2DProject.mockRejectedValueOnce(new Error('创建失败'))
    renderRoute('/characters/chr_1/live2d?artProject=artp_1&artVersion=art_1')

    expect(await screen.findByTestId('live2d-entry-create')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: '创建 Live2D 项目' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('创建失败')
    expect(screen.getByTestId('live2d-entry-create').querySelector('[role="alert"]')).toBeNull()
  })

  it('does not offer creation when the art project has no active art version', async () => {
    studioApi.getArtProject.mockResolvedValue({ ...artProject, activeVersionId: null })
    renderRoute('/characters/chr_1/live2d?artProject=artp_1')

    expect(await screen.findByTestId('live2d-entry-create')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '创建 Live2D 项目' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: '打开立绘工作台' })).toBeInTheDocument()
  })

  it('resolves a single existing project to its matching version', async () => {
    queryApi.listLive2DProjects.mockResolvedValue([project])
    renderRoute('/characters/chr_1/live2d?artProject=artp_1&artVersion=art_1')

    await waitFor(() => {
      expect(screen.getByTestId('live2d-shell')).toHaveAttribute('data-version-id', 'l2dv_1')
    })
  })

  it('asks the user to choose when several projects match the art version', async () => {
    const second: Live2DProjectDto = { ...project, id: 'l2d_2', activeVersionId: 'l2dv_2' }
    queryApi.listLive2DProjects.mockResolvedValue([project, second])
    queryApi.listLive2DVersions.mockImplementation(async (projectId: string) =>
      projectId === 'l2d_2' ? [{ ...version, id: 'l2dv_2', live2dProjectId: 'l2d_2' }] : [version]
    )
    renderRoute('/characters/chr_1/live2d?artProject=artp_1&artVersion=art_1')

    expect(await screen.findByTestId('live2d-entry-picker')).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(2)
  })
})
