// @vitest-environment jsdom
import React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  listPets: vi.fn(),
  getPet: vi.fn(),
  patchPet: vi.fn(),
  listEligibleModels: vi.fn(),
  createPet: vi.fn(),
  importPetModel: vi.fn(),
  startPetLaunch: vi.fn(),
  startPetModelUpdate: vi.fn(),
  getPetRuntime: vi.fn(),
  getPetMonitorSettings: vi.fn(),
  patchPetMonitorSettings: vi.fn(),
  deactivatePet: vi.fn()
}))

const live2d = vi.hoisted(() => ({
  destroyStage: vi.fn(),
  loadLive2DModel: vi.fn(),
  resizeStage: vi.fn()
}))

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  ...api
}))

vi.mock('@agent2live/live2d-runtime', () => live2d)

vi.mock('@studio/hooks', () => ({
  useAssetUrl: (assetId: string | null) => ({
    url: assetId === null ? null : `blob:${assetId}`,
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
}))

import type { PetWindowState } from '@desktop/shared'
import { PetSettingsPage, PetsPage } from '@studio/routes'
import { CreatePetModal } from '../components/CreatePetModal'
import { ConfirmReplacePetModal } from '../components/ConfirmReplacePetModal'
import type { PetDto } from '../api'

afterEach(() => {
  cleanup()
})

const disabledPet: PetDto = {
  id: 'pet_b',
  name: '白芷',
  characterId: 'chr_b',
  avatarAssetId: 'ast_b',
  activeModelId: 'mdl_b',
  window: { x: 120, y: 240, displayId: 1, scale: 1, clickThrough: false },
  enabled: false,
  lastStartedAt: '2026-12-12T10:20:00.000Z',
  rowVersion: 2,
  createdAt: '2026-12-10T08:00:00.000Z',
  updatedAt: '2026-12-12T10:20:00.000Z'
}

const enabledPet: PetDto = {
  ...disabledPet,
  id: 'pet_a',
  name: '紫苑',
  characterId: 'chr_a',
  avatarAssetId: 'ast_a',
  activeModelId: 'mdl_a',
  enabled: true,
  lastStartedAt: '2026-12-13T09:42:00.000Z'
}

const eligibleModels = [
  {
    modelId: 'l2dpv_ready',
    characterId: 'chr_a',
    characterName: '紫苑',
    title: 'Live2D 制作',
    artVersionNumber: 2,
    sourceKind: 'binder',
    releasedAt: '2026-12-13T09:00:00.000Z',
    previewAssetId: 'ast_ready',
    available: true
  },
  {
    modelId: 'l2dpv_unavailable',
    characterId: 'chr_b',
    characterName: '霜序',
    title: 'Live2D 制作',
    artVersionNumber: 1,
    sourceKind: 'binder',
    releasedAt: '2026-12-12T09:00:00.000Z',
    previewAssetId: null,
    available: false
  }
]

function runtimeForPet(pet: PetDto, updateAvailable: boolean) {
  return {
    petId: pet.id,
    artifactId: pet.activeModelId,
    artifactHash: 'a'.repeat(64),
    bindingId: 'rtb_a',
    personaVersionId: 'per_a',
    personaName: pet.name,
    personaSummary: null,
    modelUrl: 'agent2live-model://models/preview/model3.json',
    window: pet.window,
    motionMap: {},
    modelError: null,
    updateAvailable
  }
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>
}

function renderPage(): void {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  })
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/pets']}>
        <PetsPage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

function renderCreateModal(onCreated = vi.fn()): void {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  })
  render(
    <QueryClientProvider client={queryClient}>
      <CreatePetModal open initialMode="live2d" onClose={vi.fn()} onCreated={onCreated} />
    </QueryClientProvider>
  )
}

function renderSettings(petId = 'pet_b'): void {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  })
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/pets/${petId}`]}>
        <Routes>
          <Route path="/pets/:id" element={<PetSettingsPage />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

function resetApiMocks(): void {
  api.listPets.mockReset().mockResolvedValue([disabledPet, enabledPet])
  api.getPet.mockReset().mockResolvedValue(disabledPet)
  api.patchPet.mockReset()
  api.listEligibleModels.mockReset().mockResolvedValue([])
  api.createPet.mockReset()
  api.importPetModel.mockReset()
  api.startPetLaunch.mockReset().mockResolvedValue({
    launchId: 'lch_white',
    expiresAt: '2026-12-13T10:10:30.000Z'
  })
  api.startPetModelUpdate.mockReset()
  api.deactivatePet.mockReset()
  api.getPetRuntime.mockReset().mockResolvedValue({
    petId: disabledPet.id,
    artifactId: disabledPet.activeModelId,
    artifactHash: 'a'.repeat(64),
    bindingId: 'rtb_b',
    personaVersionId: 'per_b',
    personaName: '白芷',
    personaSummary: '安静、直接，习惯先确认事实再回答。',
    modelUrl: 'agent2live-model://models/preview/model3.json',
    window: disabledPet.window,
    motionMap: {},
    modelError: null,
    updateAvailable: false
  })
  api.getPetMonitorSettings.mockReset().mockResolvedValue({
    petId: disabledPet.id,
    statusBarEnabled: false,
    completeAlertEnabled: false,
    rowVersion: 1,
    updatedAt: '2026-12-13T10:00:00.000Z'
  })
  api.patchPetMonitorSettings
    .mockReset()
    .mockImplementation(async (petId: string, input: Record<string, boolean>, rowVersion: number) => ({
      petId,
      statusBarEnabled: input.statusBarEnabled ?? false,
      completeAlertEnabled: input.completeAlertEnabled ?? false,
      rowVersion: rowVersion + 1,
      updatedAt: '2026-12-13T10:01:00.000Z'
    }))
}

function resetLive2dMocks(): void {
  live2d.destroyStage.mockReset()
  live2d.resizeStage.mockReset()
  live2d.loadLive2DModel.mockReset().mockResolvedValue({
    app: { renderer: { render: vi.fn() }, stage: {} },
    metrics: () => ({
      left: 10,
      top: 20,
      right: 110,
      bottom: 220,
      width: 100,
      height: 200,
      headAnchor: { x: 0, y: 0 },
      viewport: { width: 120, height: 240 }
    }),
    model: { destroy: vi.fn(), scale: { set: vi.fn() }, x: 0, y: 0 }
  })
}

function petWindowState(): PetWindowState {
  return {
    visible: true,
    clickThrough: true,
    alwaysOnTop: true,
    transparent: true,
    focused: false,
    displayId: 1,
    bounds: { x: 100, y: 200, width: 320, height: 480 },
    baseOffset: { x: 0, y: 0 },
    flipped: { horizontal: false, vertical: false }
  }
}

function installWindowBridge(): void {
  Object.defineProperty(window, 'agent2live', {
    configurable: true,
    value: {
      openPet: vi.fn().mockResolvedValue(petWindowState()),
      closePet: vi.fn().mockResolvedValue(undefined),
      syncPetWindow: vi.fn().mockResolvedValue(petWindowState()),
      cubismCoreUrl: 'agent2live-core://core/live2dcubismcore.min.js',
      petHooks: {
        status: vi.fn().mockResolvedValue({
          sources: [
            { source: 'claude', status: 'not_installed', reasonCode: null },
            { source: 'codex', status: 'not_installed', reasonCode: null }
          ]
        }),
        install: vi.fn().mockImplementation(async (source: string) => ({
          sources: [
            { source: 'claude', status: 'not_installed', reasonCode: null },
            {
              source: 'codex',
              status: source === 'codex' ? 'pending_trust' : 'not_installed',
              reasonCode: source === 'codex' ? 'HOOK_TRUST_REQUIRED' : null
            }
          ]
        })),
        uninstall: vi.fn().mockResolvedValue({
          sources: [
            { source: 'claude', status: 'not_installed', reasonCode: null },
            { source: 'codex', status: 'not_installed', reasonCode: null }
          ]
        })
      },
      onPetHookChanged: vi.fn().mockReturnValue(() => undefined)
    }
  })
}

beforeEach(() => {
  resetApiMocks()
  resetLive2dMocks()
  installWindowBridge()
})

describe('pet list', () => {
  it('sorts the enabled pet first and opens settings from the row link', async () => {
    const user = userEvent.setup()
    renderPage()

    const rows = await screen.findAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('紫苑')
    expect(rows[0]).toHaveTextContent('已启用')
    expect(rows[1]).toHaveTextContent('白芷')

    await user.click(screen.getByRole('link', { name: '打开 紫苑 设置' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/pets/pet_a')
  })

  it('offers both creation paths from the empty state', async () => {
    const user = userEvent.setup()
    api.listPets.mockResolvedValue([])
    renderPage()

    await waitFor(() => expect(screen.getByText('还没有桌宠')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '从 Live2D 模型创建' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/pets?create=live2d')
  })
})

describe('pet creation', () => {
  it('disables an unavailable model and submits the selected model line', async () => {
    const user = userEvent.setup()
    api.listPets.mockResolvedValue([])
    api.listEligibleModels.mockResolvedValue(eligibleModels)
    api.createPet.mockResolvedValue({
      ...disabledPet,
      id: 'pet_new',
      name: '紫苑'
    })
    renderCreateModal()

    expect(await screen.findByRole('radio', { name: /已完成/ })).toBeEnabled()
    expect(screen.getByRole('radio', { name: /不可用/ })).toBeDisabled()
    expect(screen.getByRole('img', { name: '紫苑' })).toHaveAttribute('src', 'blob:ast_ready')

    await user.click(screen.getByRole('radio', { name: /已完成/ }))
    await user.click(screen.getByRole('button', { name: '创建桌宠' }))
    await waitFor(() =>
      expect(api.createPet).toHaveBeenCalledWith({
        source: 'live2d',
        characterId: 'chr_a',
        modelId: 'l2dpv_ready'
      })
    )
  })

  it('disables the primary button as 已创建 when an existing pet has no update', async () => {
    const user = userEvent.setup()
    api.listEligibleModels.mockResolvedValue(eligibleModels)
    renderCreateModal()

    await user.click(await screen.findByRole('radio', { name: /已完成/ }))
    expect(await screen.findByRole('button', { name: '已创建' })).toBeDisabled()
    expect(api.startPetModelUpdate).not.toHaveBeenCalled()
    expect(api.createPet).not.toHaveBeenCalled()
  })

  it('shows 更新桌宠 and applies the model update for an existing pet', async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    api.listEligibleModels.mockResolvedValue(eligibleModels)
    api.getPetRuntime.mockResolvedValue(runtimeForPet(enabledPet, true))
    api.startPetModelUpdate.mockResolvedValue({
      kind: 'applied',
      pet: { ...enabledPet, activeModelId: 'mdl_new', rowVersion: 3 }
    })
    renderCreateModal(onCreated)

    await user.click(await screen.findByRole('radio', { name: /已完成/ }))
    await user.click(await screen.findByRole('button', { name: '更新桌宠' }))

    await waitFor(() => expect(api.startPetModelUpdate).toHaveBeenCalledWith('pet_a'))
    expect(api.createPet).not.toHaveBeenCalled()
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'pet_a', activeModelId: 'mdl_new' }))
  })

  it('hands an update launch to the pet window when the existing pet is enabled', async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    api.listEligibleModels.mockResolvedValue(eligibleModels)
    api.getPetRuntime.mockResolvedValue(runtimeForPet(enabledPet, true))
    api.startPetModelUpdate.mockResolvedValue({
      kind: 'launch',
      launchId: 'lch_update',
      expiresAt: '2026-12-13T10:10:30.000Z'
    })
    renderCreateModal(onCreated)

    await user.click(await screen.findByRole('radio', { name: /已完成/ }))
    await user.click(await screen.findByRole('button', { name: '更新桌宠' }))

    await waitFor(() => expect(window.agent2live.openPet).toHaveBeenCalledWith({ launchId: 'lch_update' }))
    expect(onCreated).toHaveBeenCalledWith(enabledPet)
  })
})

describe('pet settings', () => {
  it('shows a readable persona summary without exposing internal IDs', async () => {
    renderSettings()

    expect(await screen.findByText('白芷')).toBeVisible()
    expect(screen.getByText('安静、直接，习惯先确认事实再回答。')).toBeVisible()
    expect(screen.getByText(/版本已绑定/)).toBeVisible()
    expect(screen.queryByText('per_b')).toBeNull()
    expect(await screen.findByText('预览不可用')).toBeVisible()
    expect(screen.getByRole('img', { name: '白芷' })).toHaveAttribute('src', 'blob:ast_b')
    expect(screen.getByText('聊天记录')).toBeVisible()
    const links = screen.getAllByRole('link', { name: '查看' })
    expect(links[0]).toHaveAttribute('href', '/pets/pet_b/chat')
    expect(screen.getByText('记忆')).toBeVisible()
    expect(links[1]).toHaveAttribute('href', '/pets/pet_b/memory')
  })

  it('reports preview failure and disabled runtime without claiming the model is running', async () => {
    api.getPetRuntime.mockRejectedValue(new Error('MODEL_ENTRY_NOT_FOUND'))
    renderSettings()

    expect(await screen.findByText('预览不可用')).toBeVisible()
    expect(screen.queryByText('模型运行正常')).toBeNull()
  })

  it('reports preview failure when runtime metadata succeeds but the model cannot load', async () => {
    live2d.loadLive2DModel.mockRejectedValue(new Error('LIVE2D_MODEL_INVALID'))
    renderSettings()

    expect(await screen.findByText('预览不可用')).toBeVisible()
    expect(screen.getByText('模型预览加载失败。')).toBeVisible()
  })

  it('starts a launch after replacement confirmation without committing locally', async () => {
    const user = userEvent.setup()
    renderSettings()

    await waitFor(() => expect(api.getPetRuntime).toHaveBeenCalledWith('pet_b', expect.anything()))
    expect(api.startPetLaunch).not.toHaveBeenCalled()
    await user.click(await screen.findByRole('button', { name: '启用桌宠' }))
    const dialog = screen.getByRole('dialog', { name: '替换当前桌宠' })
    expect(dialog).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: '启用' }))

    await waitFor(() => expect(api.startPetLaunch).toHaveBeenCalledWith('pet_b'))
    expect(window.agent2live.openPet).toHaveBeenCalledWith({
      launchId: 'lch_white'
    })
    expect(api.patchPet).not.toHaveBeenCalled()
  })

  it('keeps persisted settings successful when no open pet window can be synchronized', async () => {
    const user = userEvent.setup()
    api.patchPet.mockResolvedValue({
      ...disabledPet,
      rowVersion: 3,
      window: { ...disabledPet.window, clickThrough: true }
    })
    ;(window.agent2live.syncPetWindow as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('PET_WINDOW_NOT_READY')
    )
    renderSettings()

    await user.click(await screen.findByRole('switch', { name: '鼠标穿透' }))

    await waitFor(() => expect(api.patchPet).toHaveBeenCalled())
    expect(await screen.findByText('设置已保存，桌宠窗口同步将在下次启动时生效。')).toBeVisible()
    expect(screen.queryByText('PET_WINDOW_NOT_READY')).toBeNull()
  })

  it('renders the replacement dialog with an explicit cancel path', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onConfirm = vi.fn().mockResolvedValue(undefined)
    render(
      <ConfirmReplacePetModal
        target={disabledPet}
        current={enabledPet}
        onClose={onClose}
        onConfirm={onConfirm}
      />
    )

    expect(screen.getByText('启用操作会替换当前显示的桌宠，是否启用？')).toBeVisible()
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(onClose).toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

describe('pet task monitoring settings', () => {
  it('installs a CLI hook through main IPC and renders its status transitions', async () => {
    const user = userEvent.setup()
    renderSettings()

    expect(await screen.findByText('Claude Code')).toBeVisible()
    const codexRow = screen.getByText('Codex CLI').closest('[data-hook-source="codex"]')
    expect(codexRow).not.toBeNull()
    const installButtons = screen.getAllByRole('button', { name: '链接' })
    expect(installButtons).toHaveLength(2)
    await user.click(within(codexRow as HTMLElement).getByRole('button', { name: '链接' }))

    await waitFor(() => expect(window.agent2live.petHooks.install).toHaveBeenCalledWith('codex'))
    expect(await screen.findByText('等待审核')).toBeVisible()
    expect(screen.getByText('在 Codex 中运行 /hooks 完成审核')).toBeVisible()
    expect(within(codexRow as HTMLElement).getByRole('button', { name: '取消链接' })).toBeVisible()
  })

  it('toggles the two monitor switches independently with the loaded row version', async () => {
    const user = userEvent.setup()
    renderSettings()

    const statusSwitch = await screen.findByRole('switch', { name: '显示头顶任务条' })
    const alertSwitch = screen.getByRole('switch', { name: '任务完成提醒' })
    expect(statusSwitch).toHaveAttribute('aria-checked', 'false')
    expect(alertSwitch).toHaveAttribute('aria-checked', 'false')

    await user.click(statusSwitch)
    await waitFor(() =>
      expect(api.patchPetMonitorSettings).toHaveBeenCalledWith('pet_b', { statusBarEnabled: true }, 1)
    )
    expect(api.patchPetMonitorSettings).not.toHaveBeenCalledWith(
      'pet_b',
      expect.objectContaining({ completeAlertEnabled: true }),
      expect.anything()
    )
  })
})

describe('pet model update', () => {
  it('applies an update directly for a disabled pet and refreshes runtime', async () => {
    const user = userEvent.setup()
    api.getPetRuntime
      .mockResolvedValueOnce({
        petId: disabledPet.id,
        artifactId: disabledPet.activeModelId,
        artifactHash: 'a'.repeat(64),
        bindingId: 'rtb_b',
        personaVersionId: 'per_b',
        personaName: '白芷',
        personaSummary: '安静、直接，习惯先确认事实再回答。',
        modelUrl: 'agent2live-model://models/preview/model3.json',
        window: disabledPet.window,
        motionMap: {},
        modelError: null,
        updateAvailable: true
      })
      .mockResolvedValue({
        petId: disabledPet.id,
        artifactId: 'mdl_new',
        artifactHash: 'b'.repeat(64),
        bindingId: 'rtb_b',
        personaVersionId: 'per_b',
        personaName: '白芷',
        personaSummary: '安静、直接，习惯先确认事实再回答。',
        modelUrl: 'agent2live-model://models/preview/new.model3.json',
        window: disabledPet.window,
        motionMap: {},
        modelError: null,
        updateAvailable: false
      })
    api.startPetModelUpdate.mockResolvedValue({
      kind: 'applied',
      pet: { ...disabledPet, activeModelId: 'mdl_new', rowVersion: 3 }
    })
    renderSettings()

    const button = await screen.findByRole('button', { name: '更新' })
    await user.click(button)

    await waitFor(() => expect(api.startPetModelUpdate).toHaveBeenCalledWith('pet_b'))
    expect(window.agent2live.openPet).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('button', { name: '更新' })).toBeNull())
  })

  it('hands an update launch to the running pet window for an enabled pet', async () => {
    const user = userEvent.setup()
    api.getPet.mockResolvedValue(enabledPet)
    api.getPetRuntime.mockResolvedValue({
      petId: enabledPet.id,
      artifactId: enabledPet.activeModelId,
      artifactHash: 'a'.repeat(64),
      bindingId: 'rtb_a',
      personaVersionId: 'per_a',
      personaName: '紫苑',
      personaSummary: null,
      modelUrl: 'agent2live-model://models/preview/model3.json',
      window: enabledPet.window,
      motionMap: {},
      modelError: null,
      updateAvailable: true
    })
    api.startPetModelUpdate.mockResolvedValue({
      kind: 'launch',
      launchId: 'lch_update',
      expiresAt: '2026-12-13T10:10:30.000Z'
    })
    renderSettings(enabledPet.id)

    const button = await screen.findByRole('button', { name: '更新' })
    await user.click(button)

    await waitFor(() => expect(api.startPetModelUpdate).toHaveBeenCalledWith(enabledPet.id))
    await waitFor(() => expect(window.agent2live.openPet).toHaveBeenCalledWith({ launchId: 'lch_update' }))
    expect(api.startPetLaunch).not.toHaveBeenCalled()
  })
})

describe('pet settings navigation', () => {
  it('returns to the pet list from the settings topbar', async () => {
    const user = userEvent.setup()
    renderSettings()

    await user.click(await screen.findByRole('button', { name: '返回桌宠' }))

    expect(screen.getByTestId('location')).toHaveTextContent('/pets')
  })
})

describe('pet deactivation', () => {
  it('deactivates an enabled pet after confirmation and closes the desktop window', async () => {
    const user = userEvent.setup()
    api.getPet.mockResolvedValue(enabledPet)
    api.deactivatePet.mockResolvedValue({ ...enabledPet, enabled: false, rowVersion: 3 })
    renderSettings('pet_a')

    await user.click(await screen.findByRole('button', { name: '取消启用' }))
    const dialog = screen.getByRole('dialog', { name: '取消启用桌宠' })
    await user.click(within(dialog).getByRole('button', { name: '取消启用' }))

    await waitFor(() => expect(api.deactivatePet).toHaveBeenCalledWith('pet_a', enabledPet.rowVersion))
    expect(window.agent2live.closePet).toHaveBeenCalled()
  })
})
