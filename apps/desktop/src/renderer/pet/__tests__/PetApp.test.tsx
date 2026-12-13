// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { PetRuntimeDto } from '@agent2live/contracts'
import type { LoadedLive2D, Live2DMetrics } from '@agent2live/live2d-runtime'

const runtimeApi = vi.hoisted(() => ({
  getPetRuntime: vi.fn(),
  startPetLaunch: vi.fn(),
  commitPetLaunch: vi.fn(),
  failPetLaunch: vi.fn()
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
import { PetCanvas } from '../PetCanvas'

const runtime: PetRuntimeDto = {
  petId: 'pet_01J00000000000000000000000',
  artifactId: 'mdl_01J00000000000000000000000',
  artifactHash: 'a'.repeat(64),
  bindingId: 'rtb_01J00000000000000000000000',
  personaVersionId: 'per_01J00000000000000000000000',
  modelUrl: 'agent2live-model://models/model.model3.json',
  window: {
    x: 100,
    y: 200,
    displayId: 1,
    scale: 1,
    clickThrough: false
  },
  motionMap: {},
  modelError: null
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

function loadedModel(): LoadedLive2D {
  return {
    model: {
      scale: { x: 1, y: 1, set: vi.fn() },
      anchor: { set: vi.fn() },
      x: 0,
      y: 0,
      parent: { removeChild: vi.fn() },
      destroy: vi.fn()
    },
    app: {} as LoadedLive2D['app'],
    metrics: () => metrics,
    hitTest: () => true,
    probe: vi.fn(),
    playExperience: vi.fn()
  } as unknown as LoadedLive2D
}

function bridge() {
  return {
    getWindowState: vi.fn(),
    setClickThrough: vi.fn(),
    getPetWindowState: vi.fn(),
    setPetInteractive: vi.fn().mockResolvedValue({}),
    setPetBounds: vi.fn().mockResolvedValue({}),
    movePetBy: vi.fn(),
    openPet: vi.fn(),
    onPetLaunch: vi.fn(() => () => undefined),
    showStudio: vi.fn().mockResolvedValue(undefined),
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
  live2d.loadLive2DModel.mockReset()
  live2d.resizeStage.mockReset()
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
    await userEvent.setup().click(screen.getByRole('button', { name: '打开模型设置' }))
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
        width: 108,
        height: 584,
        config: runtime.window
      })
    )
    await waitFor(() =>
      expect(runtimeApi.commitPetLaunch).toHaveBeenCalledWith(
        'la_01J00000000000000000000000',
        runtime.artifactHash
      )
    )
  })

  it('keeps the previous model when a replacement fails to load', async () => {
    const first = loadedModel()
    live2d.loadLive2DModel.mockResolvedValueOnce(first)
    const view = render(
      <PetCanvas runtime={runtime} onMetrics={vi.fn()} onReady={vi.fn()} onError={vi.fn()} />
    )
    await waitFor(() => expect(first.model.destroy).not.toHaveBeenCalled())

    live2d.loadLive2DModel.mockRejectedValueOnce(new Error('MODEL_ENTRY_NOT_FOUND_404'))
    view.rerender(
      <PetCanvas
        runtime={{ ...runtime, modelUrl: 'agent2live-model://models/next.model3.json' }}
        onMetrics={vi.fn()}
        onReady={vi.fn()}
        onError={vi.fn()}
      />
    )

    await waitFor(() => expect(live2d.loadLive2DModel).toHaveBeenCalledTimes(2))
    expect(first.model.destroy).not.toHaveBeenCalled()
    expect(screen.getByTestId('pet-canvas')).toHaveAttribute('data-model-ready', 'true')
  })
})
