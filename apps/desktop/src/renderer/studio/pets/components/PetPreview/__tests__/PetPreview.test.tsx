// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { PetRuntimeDto } from '@agent2live/contracts'
import { PetPreview } from '../PetPreview'

const runtimeApi = vi.hoisted(() => ({
  loadLive2DModel: vi.fn(),
  destroyStage: vi.fn(),
  resizeStage: vi.fn()
}))

vi.mock('@agent2live/live2d-runtime', () => runtimeApi)

function loadedModel() {
  return {
    model: {
      scale: { set: vi.fn() },
      anchor: { set: vi.fn() },
      position: { set: vi.fn() },
      destroy: vi.fn()
    },
    app: { renderer: { render: vi.fn() }, stage: {} },
    metrics: () => ({ width: 100, height: 100 })
  }
}

function runtime(modelUrl: string): PetRuntimeDto {
  return {
    petId: 'pet_1',
    artifactId: 'mdl_1',
    artifactHash: 'a'.repeat(64),
    bindingId: 'rtb_1',
    personaVersionId: 'per_1',
    personaName: '紫苑',
    personaSummary: null,
    modelUrl,
    window: { x: 0, y: 0, displayId: -1, scale: 1, clickThrough: false },
    motionMap: {},
    modelError: null,
    updateAvailable: false
  }
}

describe('PetPreview', () => {
  beforeEach(() => {
    runtimeApi.loadLive2DModel.mockReset()
    runtimeApi.destroyStage.mockReset()
    runtimeApi.resizeStage.mockReset()
    Object.defineProperty(window, 'agent2live', {
      configurable: true,
      value: { cubismCoreUrl: 'agent2live-core://core/live2dcubismcore.min.js' }
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('keeps the shared stage when the model URL changes', async () => {
    const first = loadedModel()
    const second = loadedModel()
    runtimeApi.loadLive2DModel.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const onStatusChange = vi.fn()
    const view = render(
      <PetPreview
        runtime={runtime('agent2live-model://models/one.model3.json')}
        onStatusChange={onStatusChange}
      />
    )
    const section = view.container.querySelector('section')
    await waitFor(() => expect(section).toHaveAttribute('data-state', 'ready'))

    view.rerender(
      <PetPreview
        runtime={runtime('agent2live-model://models/two.model3.json')}
        onStatusChange={onStatusChange}
      />
    )

    await waitFor(() => expect(runtimeApi.loadLive2DModel).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(section).toHaveAttribute('data-state', 'ready'))
    expect(first.model.destroy).toHaveBeenCalledTimes(1)
    expect(runtimeApi.destroyStage).not.toHaveBeenCalled()

    view.unmount()
    expect(second.model.destroy).toHaveBeenCalledTimes(1)
    expect(runtimeApi.destroyStage).toHaveBeenCalledTimes(1)
  })
})
