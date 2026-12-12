// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { ModelPreviewCanvas } from '../ModelPreviewCanvas'

const runtimeApi = vi.hoisted(() => ({
  loadLive2DModel: vi.fn(),
  destroyStage: vi.fn()
}))

vi.mock('@agent2live/live2d-runtime', () => runtimeApi)

function loadedModel(): {
  model: { destroy: ReturnType<typeof vi.fn> }
  app: Record<string, never>
  probe: ReturnType<typeof vi.fn>
  playExperience: ReturnType<typeof vi.fn>
} {
  return {
    model: { destroy: vi.fn() },
    app: {},
    probe: vi.fn(),
    playExperience: vi.fn()
  }
}

describe('ModelPreviewCanvas', () => {
  beforeEach(() => {
    runtimeApi.loadLive2DModel.mockReset().mockResolvedValue(loadedModel())
    runtimeApi.destroyStage.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('loads the model URL into the canvas and becomes ready', async () => {
    const loaded = loadedModel()
    runtimeApi.loadLive2DModel.mockResolvedValue(loaded)
    render(<ModelPreviewCanvas modelUrl="agent2live-model://models/Haru/Haru.model3.json" />)

    expect(await screen.findByTestId('model-preview')).toHaveAttribute('data-state', 'ready')
    expect(runtimeApi.loadLive2DModel).toHaveBeenCalledWith(
      expect.any(HTMLCanvasElement),
      'agent2live-model://models/Haru/Haru.model3.json',
      {}
    )
  })

  it('offers Cubism Core selection when the runtime reports the core missing', async () => {
    runtimeApi.loadLive2DModel.mockRejectedValue(new Error('LIVE2D_CORE_MISSING'))
    render(<ModelPreviewCanvas modelUrl="agent2live-model://models/Haru/Haru.model3.json" />)

    expect(await screen.findByText('缺少 Cubism Core，模型预览暂不可用。')).toBeVisible()
    expect(screen.getByRole('button', { name: '选择 Cubism Core 文件' })).toBeVisible()
    expect(screen.getByTestId('model-preview')).toHaveAttribute('data-state', 'missing_core')
  })

  it('shows the runtime error message when loading fails', async () => {
    runtimeApi.loadLive2DModel.mockRejectedValue(new Error('MODEL_ENTRY_NOT_FOUND_404'))
    render(<ModelPreviewCanvas modelUrl="agent2live-model://models/Haru/Haru.model3.json" />)

    expect(await screen.findByText('模型预览加载失败：MODEL_ENTRY_NOT_FOUND_404')).toBeVisible()
    expect(screen.getByTestId('model-preview')).toHaveAttribute('data-state', 'error')
  })

  it('releases the model and stage on unmount', async () => {
    const loaded = loadedModel()
    runtimeApi.loadLive2DModel.mockResolvedValue(loaded)
    const view = render(<ModelPreviewCanvas modelUrl="agent2live-model://models/Haru/Haru.model3.json" />)
    await screen.findByTestId('model-preview')
    expect(screen.getByTestId('model-preview')).toHaveAttribute('data-state', 'ready')

    view.unmount()
    expect(loaded.model.destroy).toHaveBeenCalledTimes(1)
    expect(runtimeApi.destroyStage).toHaveBeenCalledTimes(1)
  })
})
