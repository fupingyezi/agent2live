// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NotificationProvider } from '@agent2live/design-system'
import type { Live2DProbe } from '@agent2live/live2d-runtime'
import type { ModelBuildDto } from '../../../api/types'

const mutationApi = vi.hoisted(() => ({
  recordModelStageValidation: vi.fn(),
  requestModelHandoffReady: vi.fn()
}))

vi.mock('../../../api/mutations', () => mutationApi)

import { HandoffReadyPanel, useRigAcceptance } from './HandoffReadyPanel'
import type { RigProbeRecord } from '../../../views/RigView/rig-view'

const BUILD_INPUT_HASH = 'c'.repeat(64)

const OTHER_INPUT_HASH = 'd'.repeat(64)

const VERSION_ID = 'l2dv_1'

afterEach(() => {
  cleanup()
})

function probe(overrides: Partial<Live2DProbe> = {}): Live2DProbe {
  return {
    parameterIds: ['ParamAngleX', 'ParamEyeLOpen', 'ParamEyeROpen', 'ParamMouthOpenY', 'ParamBreath'],
    partIds: ['part_head'],
    drawableCount: 12,
    canvasWidth: 1024,
    canvasHeight: 1024,
    coreVersion: '4.2.0',
    motionGroups: { Idle: 1 },
    expressions: ['Smile'],
    idleStarted: true,
    ...overrides
  }
}

function build(overrides: Partial<ModelBuildDto> = {}): ModelBuildDto {
  return {
    id: 'bld_1',
    live2dProjectVersionId: VERSION_ID,
    sourceKind: 'binder',
    bindingReadyPsdAssetId: 'psd_0123456789ABCDEFGHJKMNPQRS',
    preparationDocumentHash: 'e'.repeat(64),
    layerState: {},
    rigState: {},
    canvasTransform: {},
    inputManifest: {},
    inputHash: BUILD_INPUT_HASH,
    binderVersion: 'psd2live',
    status: 'validation_pending',
    stageValidation: {
      schemaVersion: 'live2d-build-validation/1',
      entry: 'Haru.model3.json',
      mocVersion: 3,
      capabilities: { motions: ['Idle'], expressions: 1, physics: true, pose: false },
      warnings: []
    },
    jobId: 'job_1',
    rowVersion: 5,
    createdAt: '2026-11-29T02:00:00.000Z',
    finishedAt: '2026-11-29T02:01:00.000Z',
    ...overrides
  }
}

function stagedBuild(overrides: Partial<ModelBuildDto> = {}): ModelBuildDto {
  return build({
    rowVersion: 6,
    stageValidation: {
      schemaVersion: 'live2d-stage-validation/1',
      modelLoaded: true,
      idlePassed: true,
      probes: {
        idle: { passed: true, required: true },
        blink: { passed: true, required: true },
        speaking: { passed: true, required: true },
        expression: { passed: true, required: true },
        motion: { passed: true, required: true }
      },
      recordedAt: 1_000
    },
    ...overrides
  })
}

function record(overrides: Partial<RigProbeRecord> = {}): RigProbeRecord {
  return {
    buildId: 'bld_1',
    inputHash: BUILD_INPUT_HASH,
    modelUrl: 'agent2live-model://models/bld_1/Haru.model3.json',
    probe: probe(),
    ...overrides
  }
}

function versionDto() {
  return {
    id: VERSION_ID,
    live2dProjectId: 'l2d_1',
    parentVersionId: null,
    sourceArtVersionId: 'artv_1',
    sourceArtVersionNumber: 1,
    versionNumber: 1,
    stage: 'handoff_ready',
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: 9
  }
}

interface HarnessProps {
  buildValue: ModelBuildDto | null
  probeRecord: RigProbeRecord | null
}

/** 测试用同一 hook 驱动探针面板与交付按钮，保持页面行为等价。 */
const AcceptanceHarness: React.FC<HarnessProps> = ({ buildValue, probeRecord }) => {
  const acceptance = useRigAcceptance(VERSION_ID, buildValue, probeRecord)
  const busy = acceptance.submitting || acceptance.handingOff
  return (
    <div>
      <HandoffReadyPanel
        build={buildValue}
        plan={acceptance.plan}
        delivered={acceptance.delivered}
        submitting={acceptance.submitting}
        handingOff={acceptance.handingOff}
        submitBlock={acceptance.submitBlock}
        handoffReason={acceptance.handoffReason}
        onRunProbe={vi.fn()}
        onSubmit={acceptance.submit}
      />
      <button
        type="button"
        disabled={!acceptance.ready || acceptance.delivered || busy}
        onClick={acceptance.deliver}
      >
        标记交付就绪
      </button>
    </div>
  )
}

function renderPanel(buildValue: ModelBuildDto | null, probeRecord: RigProbeRecord | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <AcceptanceHarness buildValue={buildValue} probeRecord={probeRecord} />
      </QueryClientProvider>
    </NotificationProvider>
  )
}

beforeEach(() => {
  mutationApi.recordModelStageValidation.mockReset()
  mutationApi.requestModelHandoffReady.mockReset()
  mutationApi.recordModelStageValidation.mockResolvedValue(stagedBuild())
  mutationApi.requestModelHandoffReady.mockResolvedValue(versionDto())
})

describe('HandoffReadyPanel', () => {
  it('does not enable delivery from Binder success alone', () => {
    renderPanel(build(), record())

    expect(screen.getByRole('button', { name: '标记交付就绪' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '提交体验验收' })).toBeEnabled()
    expect(screen.getByText(/构建还没有通过体验验收/)).toBeInTheDocument()
  })

  it('enables delivery only after the returned build persisted passing stage validation', async () => {
    const user = userEvent.setup()
    renderPanel(build(), record())

    const handoffButton = screen.getByRole('button', { name: '标记交付就绪' })
    expect(handoffButton).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '提交体验验收' }))

    await waitFor(() => {
      expect(mutationApi.recordModelStageValidation).toHaveBeenCalledWith(
        'bld_1',
        {
          modelLoaded: true,
          idlePassed: true,
          parameterIds: probe().parameterIds,
          probes: {
            idle: { passed: true, required: true },
            blink: { passed: true, required: true },
            speaking: { passed: true, required: true },
            expression: { passed: true, required: true },
            motion: { passed: true, required: true }
          }
        },
        5
      )
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '标记交付就绪' })).toBeEnabled()
    })
  })

  it('keeps delivery disabled when the returned build belongs to a different input', async () => {
    const user = userEvent.setup()
    mutationApi.recordModelStageValidation.mockResolvedValue(stagedBuild({ inputHash: OTHER_INPUT_HASH }))
    renderPanel(build(), record())

    await user.click(screen.getByRole('button', { name: '提交体验验收' }))

    await waitFor(() => {
      expect(mutationApi.recordModelStageValidation).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByRole('button', { name: '标记交付就绪' })).toBeDisabled()
    expect(screen.getByText(/输入已变化/)).toBeInTheDocument()
  })

  it('keeps delivery disabled when the returned build still only has Binder evidence', async () => {
    const user = userEvent.setup()
    mutationApi.recordModelStageValidation.mockResolvedValue(build({ rowVersion: 6 }))
    renderPanel(build(), record())

    await user.click(screen.getByRole('button', { name: '提交体验验收' }))

    await waitFor(() => {
      expect(mutationApi.recordModelStageValidation).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByRole('button', { name: '标记交付就绪' })).toBeDisabled()
  })

  it('disables missing model capabilities without blocking stage validation', async () => {
    const user = userEvent.setup()
    const limitedProbe = probe({
      parameterIds: ['ParamAngleX', 'ParamBreath'],
      motionGroups: {},
      expressions: []
    })
    mutationApi.recordModelStageValidation.mockResolvedValue(
      stagedBuild({
        stageValidation: {
          schemaVersion: 'live2d-stage-validation/1',
          modelLoaded: true,
          idlePassed: true,
          probes: {
            idle: { passed: true, required: true },
            blink: { passed: false, required: false },
            speaking: { passed: false, required: false },
            expression: { passed: false, required: false },
            motion: { passed: false, required: false }
          },
          recordedAt: 1_000
        }
      })
    )
    renderPanel(build(), record({ probe: limitedProbe }))

    for (const id of ['blink', 'speaking', 'expression', 'motion']) {
      const row = screen.getByTestId(`rig-probe-${id}`)
      expect(row).toHaveAttribute('data-supported', 'false')
      expect(row).toHaveAttribute('aria-disabled', 'true')
      expect(row).toHaveTextContent('不支持')
    }
    expect(screen.getByRole('button', { name: '提交体验验收' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: '提交体验验收' }))

    await waitFor(() => {
      expect(mutationApi.recordModelStageValidation).toHaveBeenCalledWith(
        'bld_1',
        {
          modelLoaded: true,
          idlePassed: true,
          parameterIds: limitedProbe.parameterIds,
          probes: {
            idle: { passed: true, required: true },
            blink: { passed: false, required: false },
            speaking: { passed: false, required: false },
            expression: { passed: false, required: false },
            motion: { passed: false, required: false }
          }
        },
        5
      )
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '标记交付就绪' })).toBeEnabled()
    })
  })

  it('clears stale probe evidence when the build identity changes', () => {
    const { rerender } = renderPanel(build(), record())

    expect(screen.getByTestId('rig-probe-idle')).toBeInTheDocument()

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    rerender(
      <NotificationProvider>
        <QueryClientProvider client={client}>
          <AcceptanceHarness buildValue={build({ id: 'bld_2', rowVersion: 8 })} probeRecord={record()} />
        </QueryClientProvider>
      </NotificationProvider>
    )

    expect(screen.queryByTestId('rig-probe-idle')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '提交体验验收' })).toBeDisabled()
    expect(screen.getByText(/其他构建/)).toBeInTheDocument()
  })

  it('delivers once and never claims the pet loaded the model', async () => {
    const user = userEvent.setup()
    renderPanel(build(), record())

    await user.click(screen.getByRole('button', { name: '提交体验验收' }))
    const handoffButton = screen.getByRole('button', { name: '标记交付就绪' })
    await waitFor(() => {
      expect(handoffButton).toBeEnabled()
    })

    await user.click(handoffButton)

    await waitFor(() => {
      expect(mutationApi.requestModelHandoffReady).toHaveBeenCalledWith(VERSION_ID, 'bld_1', 6)
    })
    expect((await screen.findAllByText(/已标记交付就绪/)).length).toBeGreaterThan(0)
    expect(screen.queryByText(/桌宠已加载|交给桌宠|handed_off/)).not.toBeInTheDocument()
    expect(mutationApi.requestModelHandoffReady).toHaveBeenCalledTimes(1)
    expect(handoffButton).toBeDisabled()
  })
})
