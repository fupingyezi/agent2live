// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Route, RouterProvider, createMemoryRouter, createRoutesFromElements } from 'react-router-dom'
import { NotificationProvider } from '@agent2live/ui-kit'
import type { ArtProjectDto, ArtVersionDto, CharacterDto, CharacterLineageDto } from '@studio/api'
import type { Live2DProjectDto, Live2DProjectVersionDto, ModelBuildDto } from '@studio/live2d'
import { CharacterCockpitPage } from '../CharacterCockpitPage'

const studioApi = vi.hoisted(() => ({
  getCharacter: vi.fn(),
  getCharacterLineage: vi.fn(),
  listArtVersions: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...studioApi
}))

const hookApi = vi.hoisted(() => ({ useAssetUrl: vi.fn() }))

vi.mock('@studio/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/hooks')>()),
  useAssetUrl: hookApi.useAssetUrl
}))

vi.mock('@studio/components', () => ({
  StudioLoading: ({ label }: { label: string }) => <div data-testid="studio-loading">{label}</div>,
  StudioError: () => <div data-testid="studio-error" />
}))

const live2dApi = vi.hoisted(() => ({
  live2dEntryHref: vi.fn(() => '/characters/chr_1/live2d'),
  listLive2DProjects: vi.fn(),
  listLive2DVersions: vi.fn(),
  listModelBuilds: vi.fn(),
  getModelPreview: vi.fn()
}))

vi.mock('@studio/live2d', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/live2d')>()),
  ...live2dApi
}))

const runtimeApi = vi.hoisted(() => ({
  loadLive2DModel: vi.fn(),
  destroyStage: vi.fn()
}))

vi.mock('@agent2live/live2d-runtime', () => runtimeApi)

const character = { id: 'chr_1', title: '凛' } as unknown as CharacterDto

const project = { id: 'artp_1', activeVersionId: 'artv_1' } as unknown as ArtProjectDto

const artVersion = { id: 'artv_1', artworkAssetId: 'ast_9' } as unknown as ArtVersionDto

const lineage = {
  roots: [{ artProject: project, children: [], fork: null, parentDeleted: false }]
} as unknown as CharacterLineageDto

const live2dProject = {
  id: 'l2dp_1',
  artProjectId: 'artp_1',
  activeVersionId: 'l2dv_1'
} as unknown as Live2DProjectDto

const live2dVersion = {
  id: 'l2dv_1',
  live2dProjectId: 'l2dp_1',
  sourceArtVersionId: 'artv_1',
  versionNumber: 1,
  stage: 'handoff_ready'
} as unknown as Live2DProjectVersionDto

function modelBuild(overrides: Partial<ModelBuildDto> = {}): ModelBuildDto {
  return {
    id: 'bld_1',
    live2dProjectVersionId: 'l2dv_1',
    status: 'handoff_ready',
    inputHash: 'c'.repeat(64),
    createdAt: '2026-12-01T02:00:00.000Z',
    finishedAt: '2026-12-01T02:01:00.000Z',
    ...overrides
  } as ModelBuildDto
}

function renderCockpit(): void {
  const router = createMemoryRouter(
    createRoutesFromElements(<Route path="/characters/:characterId" element={<CharacterCockpitPage />} />),
    { initialEntries: ['/characters/chr_1'] }
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </NotificationProvider>
  )
}

describe('CharacterCockpitPage', () => {
  beforeEach(() => {
    studioApi.getCharacter.mockResolvedValue(character)
    studioApi.getCharacterLineage.mockResolvedValue(lineage)
    studioApi.listArtVersions.mockResolvedValue([artVersion])
    hookApi.useAssetUrl.mockReturnValue({ url: null })
    live2dApi.listLive2DProjects.mockResolvedValue([])
    live2dApi.listLive2DVersions.mockResolvedValue([])
    live2dApi.listModelBuilds.mockResolvedValue([])
    live2dApi.getModelPreview.mockResolvedValue({
      modelUrl: 'agent2live-model://models/bld_1/Haru.model3.json',
      entry: 'Haru.model3.json'
    })
    runtimeApi.loadLive2DModel.mockResolvedValue({
      model: { destroy: vi.fn() },
      app: {},
      probe: vi.fn(),
      playExperience: vi.fn()
    })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('立绘分页展示标题、空态与进入立绘工作台入口', async () => {
    renderCockpit()
    expect(await screen.findByText('角色 · 凛')).toBeVisible()
    expect(screen.getByTestId('cockpit-stage')).toHaveTextContent('立绘预览')
    expect(screen.getByTestId('open-art-workbench')).toHaveAttribute(
      'href',
      '/characters/chr_1/art?project=artp_1'
    )
    expect(screen.queryByTestId('cockpit-import-pet')).toBeNull()
  })

  it('Live2D 分页展示模型空态、禁用的导入入口与工作台链接', async () => {
    renderCockpit()
    await screen.findByText('角色 · 凛')
    await userEvent.click(screen.getByTestId('cockpit-tab-live2d'))
    expect(await screen.findByText('还没有模型，去创建')).toBeVisible()
    expect(screen.getByTestId('cockpit-import-pet')).toBeDisabled()
    expect(screen.getByTestId('open-live2d')).toHaveAttribute('href', '/characters/chr_1/live2d')
    await userEvent.click(screen.getByTestId('cockpit-tab-art'))
    expect(screen.getByTestId('cockpit-stage')).toHaveTextContent('立绘预览')
  })

  it('Live2D 分页读取完成构建并渲染模型预览', async () => {
    live2dApi.listLive2DProjects.mockResolvedValue([live2dProject])
    live2dApi.listLive2DVersions.mockResolvedValue([live2dVersion])
    live2dApi.listModelBuilds.mockResolvedValue([
      modelBuild({ id: 'bld_pending', status: 'validation_pending' }),
      modelBuild({ id: 'bld_ready' })
    ])
    renderCockpit()
    await screen.findByText('角色 · 凛')
    expect(live2dApi.listLive2DProjects).not.toHaveBeenCalled()

    await userEvent.click(screen.getByTestId('cockpit-tab-live2d'))
    expect(await screen.findByTestId('model-preview')).toBeVisible()
    expect(live2dApi.listLive2DProjects).toHaveBeenCalledWith('artp_1', expect.anything())
    expect(live2dApi.listLive2DVersions).toHaveBeenCalledWith('l2dp_1', expect.anything())
    expect(live2dApi.listModelBuilds).toHaveBeenCalledWith('l2dv_1', expect.anything())
    expect(live2dApi.getModelPreview).toHaveBeenCalledWith('bld_ready', expect.anything())
  })

  it('只有待验收构建时保持模型空态', async () => {
    live2dApi.listLive2DProjects.mockResolvedValue([live2dProject])
    live2dApi.listLive2DVersions.mockResolvedValue([live2dVersion])
    live2dApi.listModelBuilds.mockResolvedValue([
      modelBuild({ id: 'bld_pending', status: 'validation_pending' })
    ])
    renderCockpit()
    await screen.findByText('角色 · 凛')
    await userEvent.click(screen.getByTestId('cockpit-tab-live2d'))

    expect(await screen.findByText('还没有模型，去创建')).toBeVisible()
    expect(live2dApi.getModelPreview).not.toHaveBeenCalled()
  })

  it('多个版本各自有完成构建时取最新的一条', async () => {
    const oldVersion = { ...live2dVersion, id: 'l2dv_old', versionNumber: 1 } as Live2DProjectVersionDto
    const newVersion = { ...live2dVersion, id: 'l2dv_new', versionNumber: 2 } as Live2DProjectVersionDto
    live2dApi.listLive2DProjects.mockResolvedValue([live2dProject])
    live2dApi.listLive2DVersions.mockResolvedValue([oldVersion, newVersion])
    live2dApi.listModelBuilds.mockImplementation(async (versionId: string) =>
      versionId === 'l2dv_old'
        ? [
            modelBuild({
              id: 'bld_old',
              live2dProjectVersionId: 'l2dv_old',
              createdAt: '2026-11-01T02:00:00.000Z',
              finishedAt: '2026-11-01T02:01:00.000Z'
            })
          ]
        : [
            modelBuild({
              id: 'bld_new',
              live2dProjectVersionId: 'l2dv_new',
              createdAt: '2026-12-01T02:00:00.000Z',
              finishedAt: '2026-12-01T02:01:00.000Z'
            })
          ]
    )
    renderCockpit()
    await screen.findByText('角色 · 凛')
    await userEvent.click(screen.getByTestId('cockpit-tab-live2d'))

    await waitFor(() => {
      expect(live2dApi.getModelPreview).toHaveBeenCalledWith('bld_new', expect.anything())
    })
  })

  it('构建读取失败时展示错误态', async () => {
    live2dApi.listLive2DProjects.mockResolvedValue([live2dProject])
    live2dApi.listLive2DVersions.mockResolvedValue([live2dVersion])
    live2dApi.listModelBuilds.mockRejectedValue(new Error('builds unavailable'))
    renderCockpit()
    await screen.findByText('角色 · 凛')
    await userEvent.click(screen.getByTestId('cockpit-tab-live2d'))

    expect(await screen.findByTestId('studio-error')).toBeVisible()
  })

  it('活动立绘版本存在时展示图片预览', async () => {
    hookApi.useAssetUrl.mockReturnValue({ url: 'asset://artwork' })
    renderCockpit()
    await screen.findByText('角色 · 凛')
    expect(screen.getByAltText('立绘预览')).toHaveAttribute('src', 'asset://artwork')
  })
})
