// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'

const runtimeApi = vi.hoisted(() => ({
  getPetRuntime: vi.fn(),
  startPetLaunch: vi.fn(),
  commitPetLaunch: vi.fn(),
  failPetLaunch: vi.fn(),
  savePetWindow: vi.fn(),
  getPetTasks: vi.fn(),
  getPetMonitorSettings: vi.fn(),
  patchPetMonitorSettings: vi.fn()
}))

const live2d = vi.hoisted(() => ({
  loadLive2DModel: vi.fn(),
  resizeStage: vi.fn()
}))

vi.mock('../api', () => runtimeApi)

vi.mock('@agent2live/live2d-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent2live/live2d-runtime')>()),
  loadLive2DModel: live2d.loadLive2DModel,
  resizeStage: live2d.resizeStage
}))

import { PetApp } from '../PetApp'
import { PetCanvas } from '../components/Pet'
import { petWindowState } from './window-state'

const runtime: PetRuntimeDto = {
  petId: 'pet_01J00000000000000000000000',
  artifactId: 'mdl_01J00000000000000000000000',
  artifactHash: 'a'.repeat(64),
  bindingId: 'rtb_01J00000000000000000000000',
  personaVersionId: 'per_01J00000000000000000000000',
  personaName: '紫苑',
  personaSummary: '冷静、简短。',
  modelUrl: 'agent2live-model://models/model.model3.json',
  window: {
    x: 100,
    y: 200,
    displayId: 1,
    scale: 1,
    clickThrough: false
  },
  motionMap: {},
  modelError: null,
  updateAvailable: false
}

const metrics: Live2DMetrics = {
  left: 270,
  top: 64,
  right: 370,
  bottom: 640,
  width: 100,
  height: 576,
  headAnchor: { x: 0, y: -640 },
  viewport: { width: 640, height: 640 }
}

function loadedModel(modelMetrics: Live2DMetrics = metrics, initialScale = 1): LoadedLive2D {
  return {
    model: {
      get width() {
        return 1280 * this.scale.x
      },
      get height() {
        return 1280 * this.scale.y
      },
      scale: { x: initialScale, y: initialScale, set: vi.fn() },
      anchor: { set: vi.fn() },
      x: 0,
      y: 0,
      alpha: 1,
      parent: { removeChild: vi.fn() },
      destroy: vi.fn()
    },
    app: {
      renderer: { render: vi.fn() },
      stage: {}
    } as unknown as LoadedLive2D['app'],
    metrics: () => modelMetrics,
    idleReady: () => true,
    motionCapabilities: () => ({ motionGroups: ['Nod'], expressions: [] }),
    hitTest: () => true,
    probe: vi.fn(),
    playExperience: vi.fn()
  } as unknown as LoadedLive2D
}

function bridge() {
  return {
    getWindowState: vi.fn().mockResolvedValue(petWindowState()),
    setClickThrough: vi.fn().mockResolvedValue(petWindowState()),
    getPetWindowState: vi.fn().mockResolvedValue(petWindowState()),
    setPetInteractive: vi.fn().mockResolvedValue(petWindowState()),
    syncPetWindow: vi.fn().mockResolvedValue(petWindowState()),
    setPetBounds: vi.fn().mockResolvedValue(petWindowState()),
    movePetBy: vi.fn().mockResolvedValue(petWindowState()),
    openPet: vi.fn(),
    onPetLaunch: vi.fn((_listener: (launchId: string | null) => void) => () => undefined),
    onPetWindowChanged: vi.fn(() => () => undefined),
    showStudio: vi.fn().mockResolvedValue(undefined),
    claimToolReview: vi.fn().mockResolvedValue(null),
    cubismCoreUrl: 'agent2live-core://core/live2dcubismcore.min.js',
    selectCubismCore: vi.fn(),
    getLocalServiceInfo: vi.fn(),
    secrets: {
      store: vi.fn(),
      has: vi.fn(),
      delete: vi.fn()
    }
  }
}

let apiBridge: ReturnType<typeof bridge>

let consoleError: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  Object.defineProperty(window.screen, 'availHeight', { configurable: true, value: 1000 })
  apiBridge = bridge()
  Object.defineProperty(window, 'agent2live', { configurable: true, value: apiBridge })
  window.history.replaceState({}, '', '/?launchId=la_01J00000000000000000000000')
  runtimeApi.getPetRuntime.mockReset().mockResolvedValue(runtime)
  runtimeApi.startPetLaunch.mockReset().mockResolvedValue({
    launchId: 'la_01J00000000000000000000001',
    expiresAt: 1_800_000_000_000
  })
  runtimeApi.commitPetLaunch.mockReset().mockResolvedValue(undefined)
  runtimeApi.failPetLaunch.mockReset().mockResolvedValue(undefined)
  runtimeApi.savePetWindow.mockReset().mockResolvedValue(undefined)
  runtimeApi.getPetTasks.mockReset().mockResolvedValue({ available: false, items: [], sources: [] })
  runtimeApi.getPetMonitorSettings.mockReset().mockResolvedValue({
    petId: runtime.petId,
    statusBarEnabled: false,
    completeAlertEnabled: false,
    rowVersion: 1,
    updatedAt: new Date().toISOString()
  })
  runtimeApi.patchPetMonitorSettings.mockReset().mockResolvedValue(undefined)
  live2d.loadLive2DModel.mockReset()
  live2d.resizeStage.mockReset()
})

describe('Pet hover menu', () => {
  it('opens when the model receives keyboard focus', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())
    render(<PetApp />)
    const canvas = await screen.findByRole('button', { name: 'Live2D 桌宠' })
    await waitFor(() => expect(canvas).toHaveAttribute('data-model-ready', 'true'))
    const menu = screen.getByRole('navigation', { hidden: true })
    expect(menu).toHaveAttribute('aria-label', '桌宠快捷入口')
    expect(menu).toHaveAttribute('aria-hidden', 'true')
    canvas.focus()
    await waitFor(() => expect(menu).not.toHaveAttribute('aria-hidden'))
    expect(screen.getByRole('button', { name: '聊天' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '任务状态' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '完整对话' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '任务状态' }))
    expect(await screen.findByRole('tab', { name: '外部任务' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '我的待办' }))
    expect(await screen.findByLabelText('待办标题')).toBeEnabled()
    expect(screen.queryByText('任务状态暂不可用')).not.toBeInTheDocument()
  })

  it('anchors the menu above the model head', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel({ ...metrics, headAnchor: { x: 320, y: 640 } }))
    render(<PetApp />)

    const canvas = await screen.findByRole('button', { name: 'Live2D 桌宠' })
    await waitFor(() => expect(canvas).toHaveAttribute('data-model-ready', 'true'))
    const menu = screen.getByRole('navigation', { hidden: true })
    await waitFor(() => expect(menu.parentElement).toHaveStyle({ left: '113px', top: '386px' }))
  })

  it('falls back from a missing nod motion to a generic click reaction', async () => {
    const playExperience = vi.fn().mockResolvedValue(true)
    const model = loadedModel()
    model.playExperience = playExperience
    model.motionCapabilities = () => ({ motionGroups: ['Nod', 'Wave'], expressions: [] })
    live2d.loadLive2DModel.mockResolvedValue(model)
    render(<PetApp />)

    const canvas = await screen.findByRole('button', { name: 'Live2D 桌宠' })
    await waitFor(() => expect(canvas).toHaveAttribute('data-model-ready', 'true'))
    playExperience.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    fireEvent.keyDown(canvas, { key: 'Enter' })

    await waitFor(() => expect(playExperience).toHaveBeenCalledTimes(2))
    expect(playExperience).toHaveBeenNthCalledWith(1, 'nod')
    expect(playExperience).toHaveBeenNthCalledWith(2, 'wave')
  })

  it('applies the shared click cooldown to repeated feedback', async () => {
    const playExperience = vi.fn().mockResolvedValue(true)
    const model = loadedModel()
    model.playExperience = playExperience
    live2d.loadLive2DModel.mockResolvedValue(model)
    render(<PetApp />)

    const canvas = await screen.findByRole('button', { name: 'Live2D 桌宠' })
    await waitFor(() => expect(canvas).toHaveAttribute('data-model-ready', 'true'))
    playExperience.mockClear()
    fireEvent.keyDown(canvas, { key: 'Enter' })
    fireEvent.keyDown(canvas, { key: 'Enter' })

    await waitFor(() => expect(playExperience).toHaveBeenCalledTimes(1))
  })

  it('marks the recovery card as interactive', async () => {
    live2d.loadLive2DModel.mockRejectedValue(new Error('LIVE2D_CORE_MISSING'))

    render(<PetApp />)

    expect(await screen.findByRole('alert')).toHaveAttribute('data-interactive', 'true')
  })
})

afterEach(() => {
  cleanup()
  consoleError.mockRestore()
})

describe('PetApp', () => {
  it('retries runtime lookup after the local service becomes available', async () => {
    runtimeApi.getPetRuntime
      .mockRejectedValueOnce(new Error('SYS_LOCAL_SERVICE_UNAVAILABLE'))
      .mockResolvedValueOnce(runtime)
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())

    render(<PetApp />)

    expect(await screen.findByRole('alert')).toHaveTextContent('角色加载失败')
    await waitFor(() => expect(apiBridge.setPetBounds).toHaveBeenCalled())
    const fallbackBounds = apiBridge.setPetBounds.mock.calls[0]![0] as {
      width: number
      height: number
      config: { x: number; y: number; displayId: number }
    }
    expect(fallbackBounds).toMatchObject({
      width: 320,
      height: 112,
      config: { displayId: -1 }
    })
    expect(fallbackBounds.config.x).toBeGreaterThan(0)
    expect(fallbackBounds.config.y).toBeGreaterThan(0)
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(runtimeApi.getPetRuntime).toHaveBeenCalledTimes(2))
    expect(await screen.findByTestId('pet-ready')).toBeInTheDocument()
  })

  it('shows a compact recovery card and no entry buttons when the first model fails', async () => {
    live2d.loadLive2DModel.mockRejectedValue(new Error('LIVE2D_CORE_MISSING'))

    render(<PetApp />)

    expect(await screen.findByRole('alert')).toHaveTextContent('角色加载失败')
    expect(screen.queryByLabelText('聊天')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('任务状态')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('完整对话')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(apiBridge.setPetBounds).toHaveBeenCalledWith({
        width: 320,
        height: 112,
        config: runtime.window
      })
    )
    await userEvent.setup().click(screen.getByRole('button', { name: '打开 Studio' }))
    expect(apiBridge.showStudio).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(runtimeApi.failPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000000',
        'LIVE2D_CORE_MISSING'
      )
    )
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(runtimeApi.startPetLaunch).toHaveBeenCalledWith(runtime.petId))
  })

  it('reports measured bounds and commits the launch only after the model is ready', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())

    render(<PetApp />)

    expect(await screen.findByTestId('pet-ready')).toBeInTheDocument()
    await waitFor(() =>
      expect(apiBridge.setPetBounds).toHaveBeenCalledWith({
        width: 336,
        height: 228 + 320,
        config: runtime.window,
        panel: { width: 452, height: 648 }
      })
    )
    await waitFor(() =>
      expect(runtimeApi.commitPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000000',
        runtime.artifactHash,
        true
      )
    )
  })

  it('does not commit when the runtime reports that Idle did not start', async () => {
    const model = loadedModel()
    model.idleReady = () => false
    live2d.loadLive2DModel.mockResolvedValue(model)

    render(<PetApp />)

    expect(await screen.findByRole('alert')).toHaveTextContent('角色加载失败')
    expect(runtimeApi.commitPetLaunch).not.toHaveBeenCalled()
  })

  it('reloads an active pet model when retry is requested after first-load failure', async () => {
    window.history.replaceState({}, '', '/')
    live2d.loadLive2DModel
      .mockRejectedValueOnce(new Error('LIVE2D_CORE_MISSING'))
      .mockResolvedValueOnce(loadedModel())

    render(<PetApp />)

    await waitFor(() => expect(screen.getByRole('button', { name: '重试' })).toBeVisible())
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }))

    await waitFor(() => expect(runtimeApi.getPetRuntime).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(live2d.loadLive2DModel).toHaveBeenCalledTimes(2))
    expect(runtimeApi.startPetLaunch).not.toHaveBeenCalled()
  })
})

describe('PetCanvas model lifecycle', () => {
  it('does not commit until window bounds have been applied and a frame was rendered', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())
    let releaseBounds!: (value: unknown) => void
    const boundsGate = new Promise((resolve) => {
      releaseBounds = resolve
    })
    apiBridge.setPetBounds.mockReturnValueOnce(boundsGate)

    render(<PetApp />)

    await waitFor(() => expect(apiBridge.setPetBounds).toHaveBeenCalledTimes(1))
    expect(runtimeApi.commitPetLaunch).not.toHaveBeenCalled()
    releaseBounds(petWindowState())
    await waitFor(() =>
      expect(runtimeApi.commitPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000000',
        runtime.artifactHash,
        true
      )
    )
  })

  it.each([0.5, 1.5, 2])('applies %s scale exactly once to the model window', async (scale) => {
    const onMetrics = vi.fn().mockResolvedValue(undefined)
    const loaded = loadedModel(metrics, 2)
    live2d.loadLive2DModel.mockResolvedValue(loaded)

    render(
      <PetCanvas
        runtime={{ ...runtime, window: { ...runtime.window, scale } }}
        onMetrics={onMetrics}
        onReady={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
      />
    )

    await waitFor(() => expect(onMetrics).toHaveBeenCalledTimes(1))
    const measured = onMetrics.mock.calls[0]![0] as Live2DMetrics
    expect(live2d.loadLive2DModel).toHaveBeenCalledWith(
      expect.any(HTMLCanvasElement),
      runtime.modelUrl,
      expect.objectContaining({ fit: false })
    )
    const fitScale = (220 / 1280) * scale
    expect(loaded.model.scale.x).toBe(fitScale)
    expect(loaded.model.scale.y).toBe(fitScale)
    expect(measured.viewport).toEqual({
      width: Math.ceil(1280 * fitScale),
      height: Math.ceil(1280 * fitScale) + 8
    })
  })

  it('maps a non-centered head anchor from the bottom-center model origin', async () => {
    const onMetrics = vi.fn().mockResolvedValue(undefined)
    const nonCentered = { ...metrics, headAnchor: { x: 330, y: 64 } }
    live2d.loadLive2DModel.mockResolvedValue(loadedModel(nonCentered))

    render(
      <PetCanvas
        runtime={{ ...runtime, window: { ...runtime.window, scale: 0.5 } }}
        onMetrics={onMetrics}
        onReady={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
      />
    )

    await waitFor(() => expect(onMetrics).toHaveBeenCalledTimes(1))
    expect((onMetrics.mock.calls[0]![0] as Live2DMetrics).headAnchor).toEqual({
      x: 28.359375,
      y: 5.5
    })
  })
})

describe('PetCanvas model placement', () => {
  it('positions the model by its local canvas instead of the measurement viewport', async () => {
    const onMetrics = vi.fn().mockResolvedValue(undefined)
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())

    render(
      <PetCanvas
        runtime={runtime}
        onMetrics={onMetrics}
        onReady={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
      />
    )

    await waitFor(() => expect(onMetrics).toHaveBeenCalledTimes(1))
    const loaded = await live2d.loadLive2DModel.mock.results[0]!.value
    expect(loaded.model.x).toBe(110)
    expect(loaded.model.y).toBe(220)
  })
})

describe('PetCanvas rollback', () => {
  it('keeps the previous model when launch commit fails', async () => {
    const first = loadedModel()
    const next = loadedModel({ ...metrics, width: 200, height: 400, right: 470, bottom: 464 })
    live2d.loadLive2DModel.mockResolvedValueOnce(first).mockResolvedValueOnce(next)
    const onReady = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('PET_LAUNCH_CONFLICT'))
    const onError = vi.fn()
    const onMetrics = vi.fn().mockResolvedValue(undefined)
    const view = render(
      <PetCanvas runtime={runtime} onMetrics={onMetrics} onReady={onReady} onError={onError} />
    )
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))

    view.rerender(
      <PetCanvas
        runtime={{ ...runtime, modelUrl: 'agent2live-model://models/next.model3.json' }}
        onMetrics={onMetrics}
        onReady={onReady}
        onError={onError}
      />
    )

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    expect(onMetrics).toHaveBeenLastCalledWith(
      expect.objectContaining({
        viewport: { width: 220, height: 228 }
      })
    )
    expect(first.model.destroy).not.toHaveBeenCalled()
    expect(next.model.destroy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('pet-canvas')).toHaveAttribute('data-model-ready', 'true')
  })

  it('keeps the previous model when a replacement fails to load', async () => {
    const first = loadedModel()
    live2d.loadLive2DModel.mockResolvedValueOnce(first)
    const view = render(
      <PetCanvas
        runtime={runtime}
        onMetrics={vi.fn().mockResolvedValue(undefined)}
        onReady={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
      />
    )
    await waitFor(() => expect(first.model.destroy).not.toHaveBeenCalled())

    live2d.loadLive2DModel.mockRejectedValueOnce(new Error('MODEL_ENTRY_NOT_FOUND_404'))
    view.rerender(
      <PetCanvas
        runtime={{ ...runtime, modelUrl: 'agent2live-model://models/next.model3.json' }}
        onMetrics={vi.fn().mockResolvedValue(undefined)}
        onReady={vi.fn().mockResolvedValue(undefined)}
        onError={vi.fn()}
      />
    )

    await waitFor(() => expect(live2d.loadLive2DModel).toHaveBeenCalledTimes(2))
    expect(first.model.destroy).not.toHaveBeenCalled()
    expect(screen.getByTestId('pet-canvas')).toHaveAttribute('data-model-ready', 'true')
  })
})

describe('Pet hover menu visibility', () => {
  it('keeps the hover menu hidden until the active panel closes', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())
    render(<PetApp />)

    const canvas = await screen.findByRole('button', { name: 'Live2D 桌宠' })
    await waitFor(() => expect(canvas).toHaveAttribute('data-model-ready', 'true'))
    canvas.focus()
    const menu = screen.getByRole('navigation', { hidden: true })
    await waitFor(() => expect(menu).not.toHaveAttribute('aria-hidden'))

    fireEvent.click(screen.getByRole('button', { name: '聊天' }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: '快捷聊天' })).toBeInTheDocument())
    expect(menu).toHaveAttribute('aria-hidden', 'true')

    fireEvent.click(screen.getByRole('button', { name: '收起快捷聊天' }))
    await waitFor(() => expect(menu).not.toHaveAttribute('aria-hidden'))
  })
})

describe('PetApp flex layout', () => {
  it('sizes the flex stack and canvas stage from measured metrics', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())

    render(<PetApp />)

    const canvas = await screen.findByRole('button', { name: 'Live2D 桌宠' })
    await waitFor(() => expect(canvas).toHaveAttribute('data-model-ready', 'true'))
    expect(canvas.parentElement).toHaveStyle({ width: '220px', height: '228px' })
    expect(canvas.parentElement?.parentElement).toHaveStyle({ width: '336px' })
  })

  it('applies the split flip layout returned by bounds sync', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())
    apiBridge.setPetBounds.mockResolvedValueOnce(
      petWindowState({ flipped: { horizontal: true, vertical: false } })
    )

    render(<PetApp />)

    const ready = await screen.findByTestId('pet-ready')
    await waitFor(() => expect(ready).toHaveAttribute('data-flipped-x', 'true'))
    expect(ready).not.toHaveAttribute('data-flipped-y')
  })
})

const fullPoseMetrics: Live2DMetrics = {
  left: 0,
  top: 0,
  right: 1280,
  bottom: 1280,
  width: 1280,
  height: 1280,
  headAnchor: { x: 640, y: 0 },
  viewport: { width: 640, height: 640 }
}

const workingTask = {
  id: 'extt_1',
  source: 'claude',
  externalRunId: 'run-1',
  eventId: 'event-1',
  projectLabel: '项目 A',
  activityLabel: null,
  status: 'working',
  startedAt: '2026-01-01T00:00:00.001Z',
  updatedAt: '2026-01-01T00:00:00.002Z',
  durationMs: 1000,
  completedAt: null,
  expiresInMs: null,
  rowVersion: 1
}

describe('PetApp flipped overlay layout', () => {
  beforeEach(() => {
    apiBridge.setPetBounds.mockResolvedValue(
      petWindowState({ flipped: { horizontal: false, vertical: true } })
    )
  })

  it('mirrors the hover menu anchor to the model bottom', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel(fullPoseMetrics))
    render(<PetApp />)

    const ready = await screen.findByTestId('pet-ready')
    await waitFor(() => expect(ready).toHaveAttribute('data-flipped-y', 'true'))
    const menu = screen.getByRole('navigation', { hidden: true })
    await waitFor(() => expect(menu.parentElement).toHaveStyle({ left: '168px', top: '4px' }))
  })

  it('mirrors the status bar to the model bottom', async () => {
    live2d.loadLive2DModel.mockResolvedValue(loadedModel(fullPoseMetrics))
    runtimeApi.getPetTasks.mockResolvedValue({ available: true, items: [workingTask], sources: [] })
    runtimeApi.getPetMonitorSettings.mockResolvedValue({
      petId: runtime.petId,
      statusBarEnabled: true,
      completeAlertEnabled: false,
      rowVersion: 1,
      updatedAt: '2026-12-22T00:00:00.000Z'
    })
    render(<PetApp />)

    const ready = await screen.findByTestId('pet-ready')
    await waitFor(() => expect(ready).toHaveAttribute('data-flipped-y', 'true'))
    await waitFor(() => expect(document.querySelector('[data-pet-task-bar]')).not.toBeNull())
    expect(document.querySelector('[data-pet-task-bar]')).toHaveStyle({ left: '168px', top: '4px' })
  })
})

const updatedRuntime: PetRuntimeDto = {
  ...runtime,
  artifactId: 'mdl_01J00000000000000000000001',
  artifactHash: 'b'.repeat(64),
  modelUrl: 'agent2live-model://models/model-updated.model3.json'
}

async function petLaunchListener(): Promise<(launchId: string | null) => void> {
  await waitFor(() => expect(apiBridge.onPetLaunch).toHaveBeenCalled())
  return apiBridge.onPetLaunch.mock.calls[0]![0] as (launchId: string | null) => void
}

describe('pet model update launch', () => {
  it('loads the new artifact and commits the update launch', async () => {
    runtimeApi.getPetRuntime.mockReset().mockResolvedValueOnce(runtime).mockResolvedValue(updatedRuntime)
    live2d.loadLive2DModel.mockResolvedValue(loadedModel())
    render(<PetApp />)

    await waitFor(() =>
      expect(runtimeApi.commitPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000000',
        runtime.artifactHash,
        true
      )
    )
    const listener = await petLaunchListener()
    await act(async () => {
      listener('la_01J00000000000000000000002')
    })

    await waitFor(() =>
      expect(runtimeApi.getPetRuntime).toHaveBeenCalledWith(
        'la_01J00000000000000000000002',
        expect.anything()
      )
    )
    await waitFor(() => expect(live2d.loadLive2DModel).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(runtimeApi.commitPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000002',
        updatedRuntime.artifactHash,
        true
      )
    )
    expect(runtimeApi.failPetLaunch).not.toHaveBeenCalled()
  })
})

describe('pet model update failure', () => {
  it('keeps the previous model when the update artifact fails to load', async () => {
    runtimeApi.getPetRuntime
      .mockReset()
      .mockResolvedValueOnce(runtime)
      .mockResolvedValueOnce(updatedRuntime)
      .mockResolvedValue(runtime)
    live2d.loadLive2DModel
      .mockReset()
      .mockResolvedValueOnce(loadedModel())
      .mockRejectedValueOnce(new Error('LIVE2D_OUTPUT_INVALID'))
      .mockResolvedValue(loadedModel())
    render(<PetApp />)

    await waitFor(() =>
      expect(runtimeApi.commitPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000000',
        runtime.artifactHash,
        true
      )
    )
    const listener = await petLaunchListener()
    await act(async () => {
      listener('la_01J00000000000000000000002')
    })

    await waitFor(() =>
      expect(runtimeApi.failPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000002',
        'LIVE2D_OUTPUT_INVALID'
      )
    )
    await waitFor(() => expect(live2d.loadLive2DModel).toHaveBeenCalledTimes(3))
    expect(await screen.findByTestId('pet-ready')).toBeInTheDocument()
    expect(runtimeApi.commitPetLaunch).not.toHaveBeenCalledWith(
      'la_01J00000000000000000000002',
      updatedRuntime.artifactHash,
      true
    )
  })
})
