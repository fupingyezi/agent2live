// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { NotificationProvider } from '@agent2live/ui-kit'
import type { Live2DProbe } from '@agent2live/live2d-runtime'
import type { AgentSessionMessage } from '@agent2live/contracts'
import type {
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DProjectVersionDto,
  ModelBuildDto
} from '../../../api/types'

const queryApi = vi.hoisted(() => ({
  listLive2DDocuments: vi.fn(),
  getRigCapabilities: vi.fn(async () => ({ available: true, requiresProject: false, reason: null })),
  listModelBuilds: vi.fn(),
  listRigAgentRuns: vi.fn(),
  getLive2DVersion: vi.fn(),
  getModelPreview: vi.fn()
}))

vi.mock('../../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  bindRigDocument: vi.fn(),
  startRigAgentRun: vi.fn(),
  acceptEditRun: vi.fn(),
  rejectEditRun: vi.fn(),
  startModelBuild: vi.fn(),
  importModelPackage: vi.fn(),
  recordModelStageValidation: vi.fn(),
  requestModelHandoffReady: vi.fn(),
  cancelModelBuildJob: vi.fn()
}))

vi.mock('../../../api/mutations', () => mutationApi)

const runtimeApi = vi.hoisted(() => ({
  loadLive2DModel: vi.fn(),
  destroyStage: vi.fn()
}))

vi.mock('@agent2live/live2d-runtime', () => runtimeApi)

vi.mock('@studio/hooks', () => ({
  useAssetUrl: (id: string | null) => ({ url: id ? '/test-assets/' + id : null, isLoading: false }),
  useJob: () => ({ data: null, isPending: false, isError: false })
}))

const chatApi = vi.hoisted(() => ({
  sessionId: 'ases_test' as string | null,
  runIds: ['agent_run_1'] as string[],
  messages: [] as AgentSessionMessage[]
}))

vi.mock('@renderer/shared', async (importOriginal) => {
  const original = await importOriginal<typeof import('@renderer/shared')>()
  const react = await import('react')
  return {
    ...original,
    useAgentSessions: () => {
      const [sessionId, setSessionId] = react.useState<string | null>(chatApi.sessionId)
      const [draft, setDraft] = react.useState('')
      return {
        sessions: [],
        currentSessionId: sessionId,
        currentSession:
          sessionId === null ? undefined : { id: sessionId, runs: chatApi.runIds.map((id) => ({ id })) },
        latestRunId: chatApi.runIds.at(-1) ?? null,
        messages: chatApi.messages,
        draft,
        setDraft,
        model: null,
        setModel: () => undefined,
        providers: [],
        providersLoading: false,
        selectSession: (id: string) => setSessionId(id),
        startNewSession: () => setSessionId(null),
        commitSend: (id: string) => {
          setSessionId(id)
          setDraft('')
        },
        refresh: async () => undefined,
        renameSession: async () => undefined,
        archiveSession: async () => undefined,
        flushDraft: async () => undefined
      } as unknown as ReturnType<typeof original.useAgentSessions>
    }
  }
})

const rigViewStyles = readFileSync(
  'apps/desktop/src/renderer/studio/live2d/views/RigView/RigView.module.scss',
  'utf8'
)

vi.mock('../../../components/assistant/AgentRunPanel', async () => {
  const react = await import('react')
  return {
    AgentRunPanel: ({
      runId,
      answer,
      answerContent
    }: {
      runId: string
      answer?: string | null
      answerContent?: React.ReactNode
    }) =>
      react.createElement(
        'section',
        { 'data-testid': `agent-run-panel-${runId}` },
        answer ?? null,
        answerContent ?? null
      )
  }
})

import { RigView } from '../RigView'
import { live2dKeys } from '../../../api/keys'

const LAYER_HASH = 'a'.repeat(64)

const OTHER_LAYER_HASH = 'b'.repeat(64)

const INPUT_HASH = 'c'.repeat(64)

const OTHER_INPUT_HASH = 'd'.repeat(64)

const PSD_ASSET_ID = 'psd_0123456789ABCDEFGHJKMNPQRS'

const VERSION_ID = 'l2dv_1'

afterEach(() => {
  cleanup()
})

function layerState() {
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 1024,
    height: 768,
    bindingReadyPsdAssetId: PSD_ASSET_ID,
    items: [
      {
        id: 'layer_face',
        name: '脸',
        role: 'face',
        bbox: [0, 0, 512, 512],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: 'asset_face',
        locked: false
      }
    ],
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function rigDocumentState(sourceHash = LAYER_HASH, needsRebind = false) {
  return {
    schema: 'live2d-rig-document/1',
    sourceLayerContentHash: sourceHash,
    needsRebind,
    binderStateAssetId: null,
    parameters: [{ id: 'ParamAngleX', min: -30, max: 30, defaultValue: 0 }],
    parts: [{ id: 'part_face', layerIds: ['layer_face'], parentId: null }],
    deformers: [],
    physics: null,
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function documentOf(
  id: string,
  kind: 'layers' | 'rig',
  state: Record<string, unknown>,
  contentHash: string,
  rowVersion: number
): Live2DDocumentDto {
  return {
    id,
    live2dProjectVersionId: VERSION_ID,
    kind,
    state,
    contentHash,
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion
  }
}

function version(stage: Live2DProjectVersionDto['stage'] = 'rig'): Live2DProjectVersionDto {
  return {
    id: VERSION_ID,
    live2dProjectId: 'l2d_1',
    parentVersionId: null,
    sourceArtVersionId: 'artv_1',
    sourceArtVersionNumber: 1,
    versionNumber: 1,
    stage,
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    rowVersion: 3
  }
}

function build(overrides: Partial<ModelBuildDto> = {}): ModelBuildDto {
  return {
    id: 'bld_1',
    live2dProjectVersionId: VERSION_ID,
    sourceKind: 'binder',
    bindingReadyPsdAssetId: PSD_ASSET_ID,
    preparationDocumentHash: 'e'.repeat(64),
    layerState: {},
    rigState: {},
    canvasTransform: {},
    inputManifest: {},
    inputHash: INPUT_HASH,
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

function stagedEvidence(overrides: Record<string, unknown> = {}) {
  return {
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
    recordedAt: 1_000,
    ...overrides
  }
}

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

function loadedModel(probeValue: Live2DProbe = probe()) {
  return {
    model: { destroy: vi.fn() },
    app: {},
    probe: vi.fn().mockResolvedValue(probeValue),
    playExperience: vi.fn().mockResolvedValue(true)
  }
}

function candidate(overrides: Partial<Live2DEditRunDto> = {}): Live2DEditRunDto {
  return {
    id: 'edit_run_1',
    agentRunId: 'agent_run_1',
    resultId: 'default',
    documentId: 'doc_rig',
    intent: '调整参数',
    operationSource: 'ai',
    status: 'preview_ready',
    proposalSchema: 'live2d-rig-agent-proposal/1',
    proposalHash: 'f'.repeat(64),
    baseRowVersion: 4,
    baseContentHash: LAYER_HASH,
    context: {},
    candidateState: rigDocumentState(),
    candidateOperations: null,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: { summary: '调整参数范围' },
    createdAt: '2026-11-29T03:00:00.000Z',
    finishedAt: '2026-11-29T03:01:00.000Z',
    ...overrides
  }
}

let documents: Live2DDocumentDto[]

let builds: ModelBuildDto[]

let candidates: Live2DEditRunDto[]

function resetFixtures(): void {
  documents = [
    documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
    documentOf('doc_rig', 'rig', rigDocumentState(), LAYER_HASH, 4)
  ]
  builds = [build()]
  candidates = []
}

beforeEach(() => {
  resetFixtures()
  chatApi.sessionId = 'ases_test'
  chatApi.runIds = ['agent_run_1']
  chatApi.messages = []
  runtimeApi.loadLive2DModel.mockReset()
  runtimeApi.destroyStage.mockReset()
  runtimeApi.loadLive2DModel.mockImplementation(async () => loadedModel())
  queryApi.listLive2DDocuments.mockReset().mockImplementation(async () => documents)
  queryApi.listModelBuilds.mockReset().mockImplementation(async () => builds)
  queryApi.listRigAgentRuns.mockReset().mockImplementation(async () => candidates)
  queryApi.getLive2DVersion.mockReset().mockImplementation(async () => version())
  queryApi.getModelPreview.mockReset().mockImplementation(async (buildId: string) => ({
    modelUrl: `agent2live-model://models/${buildId}/Haru.model3.json`,
    entry: 'Haru.model3.json'
  }))
  mutationApi.bindRigDocument
    .mockReset()
    .mockImplementation(async () => documents.find((document) => document.kind === 'rig') ?? documents[1])
  mutationApi.startRigAgentRun
    .mockReset()
    .mockResolvedValue({ agentRunId: 'agent_run_1', sessionId: 'ases_rig_1' })
  mutationApi.acceptEditRun
    .mockReset()
    .mockImplementation(async () => documents.find((document) => document.kind === 'rig'))
  mutationApi.rejectEditRun.mockReset().mockResolvedValue(candidate())
  mutationApi.startModelBuild.mockReset().mockResolvedValue({ buildId: 'bld_new', jobId: 'job_new' })
  mutationApi.importModelPackage.mockReset()
  mutationApi.recordModelStageValidation.mockReset()
  mutationApi.requestModelHandoffReady.mockReset()
  mutationApi.cancelModelBuildJob.mockReset().mockResolvedValue({ status: 'cancelled' })
})

function renderPage(options: { stage?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const result = render(
    <NotificationProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RigView
            characterId="chr_1"
            projectId="l2d_1"
            versionId={VERSION_ID}
            versionNumber={1}
            versionStage={options.stage ?? 'rig'}
          />
        </MemoryRouter>
      </QueryClientProvider>
    </NotificationProvider>
  )
  return { ...result, client }
}

async function waitForPage(): Promise<void> {
  await screen.findByTestId('rig-page')
}

describe('RigView', () => {
  it('shows the layer-document empty state instead of a rig error', async () => {
    documents = [
      documentOf('doc_layers', 'layers', {}, 'empty-layer-hash', 1),
      documentOf('doc_rig', 'rig', rigDocumentState(), 'empty-layer-hash', 1)
    ]
    renderPage()

    const page = await screen.findByTestId('rig-page')
    expect(page).toHaveAttribute('data-state', 'empty')
    expect(screen.queryByTestId('workbench-layout')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '开始绑定模型' })).toBeInTheDocument()
    expect(screen.getByText('需要已确认的图层文档')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '选择图层文档' })).toHaveAttribute(
      'href',
      expect.stringContaining('stage=layers')
    )
  })

  it('shows a distinct layer-document error state before the rig workbench', async () => {
    documents = [
      documentOf('doc_layers', 'layers', { legacyLayerState: true }, 'invalid-layer-hash', 1),
      documentOf('doc_rig', 'rig', rigDocumentState(), 'invalid-layer-hash', 1)
    ]
    renderPage()

    const page = await screen.findByTestId('rig-page')
    expect(page).toHaveAttribute('data-state', 'invalid')
    expect(screen.queryByTestId('workbench-layout')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重新载入图层' })).toBeInTheDocument()
    expect(screen.getByText('图层文档校验未通过，模型未交付')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '回图层工作台' })).toHaveAttribute(
      'href',
      expect.stringContaining('stage=layers')
    )
  })

  it('shows a binding-document error state when the stored schema is malformed', async () => {
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', { schema: 'wrong' }, OTHER_LAYER_HASH, 5)
    ]
    renderPage()

    const page = await screen.findByTestId('rig-page')
    expect(page).toHaveAttribute('data-state', 'invalid')
    expect(screen.queryByTestId('workbench-layout')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重新载入绑定' })).toBeInTheDocument()
    expect(screen.getByText('绑定文档无法读取，原绑定未改动')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新载入' })).toBeInTheDocument()
  })

  it('loads the validation_pending preview and destroys the model on unmount', async () => {
    chatApi.runIds = []
    const loaded = loadedModel()
    runtimeApi.loadLive2DModel.mockReset().mockResolvedValue(loaded)
    const { unmount } = renderPage()
    await waitForPage()
    const rigAssistantLine = screen.getByTestId('rig-assistant-line')
    expect(rigAssistantLine).toHaveTextContent('描述希望调整的动作。')
    expect(rigAssistantLine).not.toHaveTextContent(/[你我]|？|先|然后|并且|再/)

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalledWith(
        expect.any(HTMLCanvasElement),
        'agent2live-model://models/bld_1/Haru.model3.json',
        {}
      )
    })
    await waitFor(() => {
      expect(loaded.probe).toHaveBeenCalled()
    })

    unmount()

    expect(loaded.model.destroy).toHaveBeenCalledTimes(1)
    expect(runtimeApi.destroyStage).toHaveBeenCalled()
  })

  it('cleans up the previous model when the selected build changes', async () => {
    const first = loadedModel()
    const second = loadedModel()
    runtimeApi.loadLive2DModel.mockReset().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const { client } = renderPage()
    await waitForPage()

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalledTimes(1)
    })

    builds = [build({ id: 'bld_2', inputHash: OTHER_INPUT_HASH, rowVersion: 7 })]
    await client.invalidateQueries({ queryKey: live2dKeys.builds(VERSION_ID) })

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalledTimes(2)
    })
    expect(first.model.destroy).toHaveBeenCalledTimes(1)
    // 切换模型复用同一个 WebGL 上下文；stage 只在页面卸载时释放。
    expect(runtimeApi.destroyStage).not.toHaveBeenCalled()
  })

  it('shows a missing Cubism Core state without crashing', async () => {
    runtimeApi.loadLive2DModel.mockReset().mockRejectedValue(new Error('LIVE2D_CORE_MISSING'))
    renderPage()
    await waitForPage()

    expect(await screen.findByText(/缺少 Cubism Core/)).toBeInTheDocument()
    expect(screen.getByTestId('rig-page')).toBeInTheDocument()
  })

  it('shows the rebind banner and keeps handoff unavailable when the layer content changed', async () => {
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', rigDocumentState(OTHER_LAYER_HASH, true), OTHER_LAYER_HASH, 5)
    ]
    renderPage()
    await waitForPage()

    expect(await screen.findByTestId('rig-binding-banner')).toBeInTheDocument()
    expect(screen.getByText('图层已改，绑定需要重做')).toBeInTheDocument()
    expect(screen.getByText(/当前绑定按改动前的内容生成/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '完成' })).not.toBeInTheDocument()

    const actions = within(screen.getByTestId('workbench-actions'))
    expect(actions.getByRole('button', { name: '重新绑定' })).toBeEnabled()
    expect(actions.getByRole('link', { name: '回图层工作台' })).toHaveAttribute(
      'href',
      expect.stringContaining('stage=layers')
    )
  })

  it('offers binding for a document that was never bound', async () => {
    const user = userEvent.setup()
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', unboundRigState(), OTHER_LAYER_HASH, 5)
    ]
    renderPage()
    await waitForPage()

    expect(screen.getByText('尚未完成绑定')).toBeInTheDocument()
    expect(screen.queryByText('图层已改，绑定需要重做')).not.toBeInTheDocument()
    const actions = within(screen.getByTestId('workbench-actions'))
    const complete = actions.getByRole('button', { name: '完成绑定' })
    expect(complete).toBeEnabled()

    await user.click(complete)
    await waitFor(() => {
      expect(mutationApi.bindRigDocument).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.bindRigDocument).toHaveBeenCalledWith('doc_rig', 5)
  })

  it('marks the rig bound to the current layer content hash', async () => {
    const user = userEvent.setup()
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', rigDocumentState(OTHER_LAYER_HASH, true), OTHER_LAYER_HASH, 5)
    ]
    renderPage()
    await waitForPage()

    const actions = within(screen.getByTestId('workbench-actions'))
    await user.click(actions.getByRole('button', { name: '重新绑定' }))

    await waitFor(() => {
      expect(mutationApi.bindRigDocument).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.bindRigDocument).toHaveBeenCalledWith('doc_rig', 5)
  })

  it('shows a failed rebind in the global notification region', async () => {
    const user = userEvent.setup()
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', rigDocumentState(OTHER_LAYER_HASH, true), OTHER_LAYER_HASH, 5)
    ]
    mutationApi.bindRigDocument.mockRejectedValueOnce(new Error('重新绑定失败'))
    renderPage()
    await waitForPage()

    const actions = within(screen.getByTestId('workbench-actions'))
    await user.click(actions.getByRole('button', { name: '重新绑定' }))

    const region = await screen.findByRole('region', { name: '通知' })
    expect(within(region).getByRole('alert')).toHaveTextContent('重新绑定失败')
    expect(screen.getByTestId('rig-page').querySelector('[role="alert"]')).toBeNull()
  })

  it('starts a build with the binding-ready PSD and the frozen canvas transform', async () => {
    const user = userEvent.setup()
    builds = []
    renderPage()
    await waitForPage()

    const startButton = await screen.findByRole('button', { name: '开始构建' })
    await waitFor(() => {
      expect(startButton).toBeEnabled()
    })
    await user.click(startButton)

    await waitFor(() => {
      expect(mutationApi.startModelBuild).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.startModelBuild).toHaveBeenCalledWith(
      VERSION_ID,
      {
        bindingReadyPsdAssetId: PSD_ASSET_ID,
        canvasTransform: { width: 1024, height: 768, offsetX: 0, offsetY: 0 }
      },
      expect.stringMatching(/^idem_/)
    )
  })

  it('adds a rebuild action that keeps the current build until the new one is ready', async () => {
    const user = userEvent.setup()
    const { client } = renderPage()
    await waitForPage()

    const actions = within(screen.getByTestId('workbench-actions'))
    await user.click(actions.getByRole('button', { name: '重新构建' }))

    await waitFor(() => {
      expect(mutationApi.startModelBuild).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.startModelBuild).toHaveBeenCalledWith(
      VERSION_ID,
      {
        bindingReadyPsdAssetId: PSD_ASSET_ID,
        canvasTransform: { width: 1024, height: 768, offsetX: 0, offsetY: 0 }
      },
      expect.stringMatching(/^idem_/)
    )
    expect(screen.getByTestId('rig-page')).toHaveAttribute('data-build-id', 'bld_1')

    builds = [build({ id: 'bld_new', jobId: 'job_new', rowVersion: 6 }), build()]
    await client.invalidateQueries({ queryKey: live2dKeys.builds(VERSION_ID) })
    await waitFor(() => {
      expect(screen.getByTestId('rig-page')).toHaveAttribute('data-build-id', 'bld_new')
    })
  })

  it('syncs a stale binding before rebuilding and keeps the previous build', async () => {
    const user = userEvent.setup()
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', rigDocumentState(OTHER_LAYER_HASH, true), OTHER_LAYER_HASH, 5)
    ]
    renderPage()
    await waitForPage()

    const actions = within(screen.getByTestId('workbench-actions'))
    await user.click(actions.getByRole('button', { name: '重新构建' }))

    await waitFor(() => {
      expect(mutationApi.bindRigDocument).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.bindRigDocument).toHaveBeenCalledWith('doc_rig', 5)
    await waitFor(() => {
      expect(mutationApi.startModelBuild).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByTestId('rig-page')).toHaveAttribute('data-build-id', 'bld_1')
  })

  it('offers a rebuild for a delivered build while keeping it previewable', async () => {
    builds = [build({ status: 'handoff_ready', stageValidation: stagedEvidence(), rowVersion: 6 })]
    renderPage({ stage: 'handoff_ready' })
    await waitForPage()

    const actions = within(screen.getByTestId('workbench-actions'))
    expect(actions.getByRole('button', { name: '重新构建' })).toBeEnabled()
    expect(actions.getByRole('button', { name: '已完成' })).toBeDisabled()
    expect(screen.getByTestId('rig-page')).toHaveAttribute('data-build-id', 'bld_1')
  })

  it('completes the binding stage without stage validation evidence', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalled()
    })
    const actions = within(screen.getByTestId('workbench-actions'))
    const complete = actions.getByRole('button', { name: '完成' })
    expect(complete).toBeEnabled()
    await user.click(complete)

    await waitFor(() => {
      expect(mutationApi.requestModelHandoffReady).toHaveBeenCalledWith(VERSION_ID, 'bld_1', 5)
    })
    expect(mutationApi.recordModelStageValidation).not.toHaveBeenCalled()
    expect(screen.queryByText(/交给桌宠|handed_off/)).not.toBeInTheDocument()
  })

  it('does not auto-submit stage validation when the model loads', async () => {
    renderPage()
    await waitForPage()

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalled()
    })
    expect(mutationApi.recordModelStageValidation).not.toHaveBeenCalled()
    expect(mutationApi.requestModelHandoffReady).not.toHaveBeenCalled()
  })

  it('renders only the preview card and the assistant chat without acceptance or binding structure', async () => {
    renderPage()
    await waitForPage()

    expect(screen.getAllByTestId('workbench-layout')).toHaveLength(1)
    const layout = screen.getByTestId('workbench-layout')
    expect(layout.querySelectorAll('main')).toHaveLength(1)
    expect(layout.querySelector('aside[aria-label="页面上下文"]')).toBeNull()
    expect(screen.queryByTestId('stage-info-bar')).not.toBeInTheDocument()
    expect(screen.getByTestId('rig-preview-card')).toBeInTheDocument()
    expect(screen.getByTestId('rig-canvas')).toBeInTheDocument()
    expect(screen.getByTestId('rig-experience-bar')).toBeInTheDocument()
    expect(screen.getByText('AI 绑定助手')).toBeInTheDocument()
    expect(screen.getByTestId('workbench-actions')).toBeInTheDocument()
    expect(screen.queryByTestId('live2d-stage-gate-strip')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rig-acceptance-count')).not.toBeInTheDocument()
    expect(screen.queryByTestId('handoff-ready')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rig-preview-tab-model')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '网格' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '参数' })).not.toBeInTheDocument()
    expect(screen.queryByText('绑定结构')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '提交体验验收' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('rig-action-status')).not.toBeInTheDocument()
    expect(screen.queryByText('连续播放 3 个动作，记录当前状态')).not.toBeInTheDocument()
    expect(screen.queryByText('待机 + 自动眨眼')).not.toBeInTheDocument()
    expect(screen.queryByText(/目标部件 \d+ 项/)).not.toBeInTheDocument()
    expect(screen.queryByText('改动先进入审查')).not.toBeInTheDocument()
  })

  it('starts the binding assistant without target parts when the rig document has none', async () => {
    chatApi.sessionId = null
    chatApi.runIds = []
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', { ...rigDocumentState(), parameters: [], parts: [] }, LAYER_HASH, 4)
    ]
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const intent = screen.getByRole('textbox', { name: '绑定意图' })
    await user.type(intent, '调整眨眼幅度')
    const submit = screen.getByRole('button', { name: '开始 AI 绑定建议' })
    await waitFor(() => {
      expect(submit).toBeEnabled()
    })
    await user.click(submit)

    await waitFor(() => {
      expect(mutationApi.startRigAgentRun).toHaveBeenCalledWith(
        'doc_rig',
        expect.objectContaining({ intent: '调整眨眼幅度', targetPartIds: [] })
      )
    })
  })

  it('renders the current run answer inside the run panel instead of a separate message', async () => {
    chatApi.messages = [
      {
        id: 'msg_user',
        role: 'user',
        source: 'input',
        text: 'intent=调整眨眼幅度',
        at: 1,
        runId: 'agent_run_1'
      },
      {
        id: 'msg_answer',
        role: 'assistant',
        text: '{"evidence":{"summary":"已收紧眨眼幅度"}}',
        at: 2,
        runId: 'agent_run_1'
      }
    ]
    renderPage()
    await waitForPage()

    const panel = screen.getByTestId('agent-run-panel-agent_run_1')
    expect(within(panel).getByText('已收紧眨眼幅度')).toBeInTheDocument()
    expect(screen.getByText('调整眨眼幅度')).toBeInTheDocument()
    expect(screen.getAllByText('已收紧眨眼幅度')).toHaveLength(1)
    expect(screen.queryByTestId('rig-assistant-line')).not.toBeInTheDocument()
  })

  it('maps probe capabilities onto the experience bar and selects on activation', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const bar = await screen.findByTestId('rig-experience-bar')
    const blink = within(bar).getByRole('button', { name: '眨眼' })
    await waitFor(() => {
      expect(blink).toBeEnabled()
    })
    expect(within(bar).getByRole('button', { name: '说话' })).toBeEnabled()
    expect(within(bar).getByRole('button', { name: '表情' })).toBeEnabled()
    expect(within(bar).getByRole('button', { name: '点头' })).toBeEnabled()
    expect(within(bar).getByRole('button', { name: '挥手' })).toBeEnabled()

    await user.click(blink)
    expect(blink).toHaveAttribute('aria-pressed', 'true')
    expect(within(bar).getByRole('button', { name: '待机' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('plays the selected experience on the loaded model', async () => {
    const user = userEvent.setup()
    const loaded = loadedModel()
    runtimeApi.loadLive2DModel.mockReset().mockResolvedValue(loaded)
    renderPage()
    await waitForPage()

    const bar = await screen.findByTestId('rig-experience-bar')
    const blink = within(bar).getByRole('button', { name: '眨眼' })
    await waitFor(() => {
      expect(blink).toBeEnabled()
    })
    await user.click(blink)

    await waitFor(() => {
      expect(loaded.playExperience).toHaveBeenCalledWith('blink')
    })
  })

  it('keeps unsupported capabilities visible but disabled in the experience bar', async () => {
    runtimeApi.loadLive2DModel
      .mockReset()
      .mockImplementation(async () =>
        loadedModel(probe({ parameterIds: ['ParamAngleX'], motionGroups: {}, expressions: [] }))
      )
    renderPage()
    await waitForPage()

    const bar = await screen.findByTestId('rig-experience-bar')
    for (const label of ['眨眼', '说话', '表情', '点头', '挥手']) {
      const row = within(bar).getByRole('button', { name: `${label} 不可用` })
      expect(row).toBeVisible()
      expect(row).toBeDisabled()
    }
    expect(within(bar).getByRole('button', { name: '待机' })).toBeEnabled()
  })

  it('renders a layer root-cause path only when EditRun evidence identifies a layer cause', async () => {
    candidates = [candidate()]
    const { client } = renderPage()
    await waitForPage()
    await screen.findByTestId('rig-candidate-edit_run_1')

    expect(screen.queryAllByRole('link', { name: '带着定位回图层工作台' })).toHaveLength(0)

    candidates = [
      candidate({
        evidence: {
          summary: '袖下摆穿模',
          rootCause: {
            stage: 'layers',
            layerIds: ['layer_face'],
            summary: '袖下摆缺少 36 px 不透明像素',
            region: '637,301–698,352'
          }
        }
      })
    ]
    await client.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns('doc_rig') })

    const links = await screen.findAllByRole('link', { name: '带着定位回图层工作台' })
    expect(links.length).toBeGreaterThan(0)
    expect(links[0]).toHaveAttribute('href', expect.stringContaining('stage=layers'))
    expect(screen.getByText(/根因不在绑定/)).toBeInTheDocument()
    expect(screen.getByText(/637,301–698,352/)).toBeInTheDocument()
  })

  it('hides rig result cards that belong to another conversation', async () => {
    chatApi.runIds = ['other_run']
    candidates = [candidate()]
    renderPage()
    await waitForPage()

    expect(screen.queryByTestId('rig-candidate-edit_run_1')).not.toBeInTheDocument()
  })

  it('keeps a definite inspector height so long conversations scroll inside the card', () => {
    const rule = /\.inspector\s*\{([^}]*)\}/s.exec(rigViewStyles)?.[1] ?? ''
    expect(rule).toContain('height: 100%')
    expect(rule).toContain('min-height: 0')
  })

  it('shows the updating state, disables experiences and routes cancellation through the footer', async () => {
    const user = userEvent.setup()
    builds = [build({ id: 'bld_running', status: 'running', jobId: 'job_update', rowVersion: 6 })]
    renderPage()
    await waitForPage()

    expect(screen.getAllByText('正在更新模型').length).toBeGreaterThan(0)
    expect(screen.getByText(/网格 → 变形器 → 物理/)).toBeInTheDocument()
    expect(screen.getAllByText(/改动无需重启/).length).toBeGreaterThan(0)
    expect(screen.getByText('模型更新中，完成后可继续调整。')).toBeInTheDocument()
    expect(screen.getByTestId('rig-experience-bar').querySelectorAll('button:disabled')).toHaveLength(6)

    const actions = within(screen.getByTestId('workbench-actions'))
    expect(actions.queryByRole('button', { name: '完成' })).not.toBeInTheDocument()
    await user.click(actions.getByRole('button', { name: '取消更新' }))
    await waitFor(() => {
      expect(mutationApi.cancelModelBuildJob).toHaveBeenCalledWith('job_update')
    })
  })

  it('shows completion in page actions without adding cards to the assistant chat', async () => {
    builds = [build({ status: 'handoff_ready', stageValidation: stagedEvidence(), rowVersion: 6 })]
    renderPage()
    await waitForPage()

    expect(screen.queryByTestId('rig-delivered-summary')).not.toBeInTheDocument()
    const actions = within(screen.getByTestId('workbench-actions'))
    expect(actions.getByRole('button', { name: '已完成' })).toBeDisabled()
    expect(screen.queryByText(/交给桌宠|handed_off|桌宠已加载/)).not.toBeInTheDocument()
  })
})

it('retries the managed service and requires a saved project before starting the assistant', async () => {
  chatApi.sessionId = null
  chatApi.runIds = []
  queryApi.getRigCapabilities
    .mockResolvedValueOnce({ available: false, requiresProject: true, reason: null })
    .mockResolvedValueOnce({ available: true, requiresProject: true, reason: null })
  const user = userEvent.setup()
  renderPage()
  const region = await screen.findByRole('region', { name: '通知' })
  expect(within(region).getByRole('alert')).toHaveTextContent('内置绑定服务不可用')
  const retry = within(region).getByRole('button', { name: '重试' })
  const generate = () => screen.getByRole('button', { name: '从当前图层生成绑定工程' })
  expect(generate()).toBeDisabled()
  await user.click(retry)
  await waitFor(() => expect(generate()).toBeEnabled())
  await user.type(screen.getByRole('textbox', { name: '绑定意图' }), '调整眨眼幅度')
  expect(screen.getByRole('button', { name: '开始 AI 绑定建议' })).toBeDisabled()
  await user.click(generate())
  expect(mutationApi.bindRigDocument).toHaveBeenCalledWith('doc_rig', 4)
  expect(mutationApi.startRigAgentRun).not.toHaveBeenCalled()
})

it('shows a late candidate and rebuilds once after accepting without another confirmation', async () => {
  const user = userEvent.setup()
  const { client } = renderPage()
  await waitForPage()
  expect(screen.queryByText('接受并重建')).not.toBeInTheDocument()
  candidates = [candidate()]
  await client.invalidateQueries({ queryKey: live2dKeys.rigAgentRuns('doc_rig') })
  const card = await screen.findByTestId('rig-candidate-edit_run_1')
  expect(within(card).getByText(/等待接受/)).toBeInTheDocument()
  mutationApi.acceptEditRun.mockImplementationOnce(async () => {
    candidates = []
    return documents[1]
  })
  await user.click(within(card).getByRole('button', { name: '接受并重建' }))
  await waitFor(() => expect(mutationApi.startModelBuild).toHaveBeenCalledTimes(1))
  expect(mutationApi.acceptEditRun).toHaveBeenCalledExactlyOnceWith('doc_rig', 'edit_run_1', 4)
  expect(mutationApi.bindRigDocument).not.toHaveBeenCalled()
  expect(screen.queryByTestId('rig-candidate-edit_run_1')).not.toBeInTheDocument()
})

it('keeps the candidate available and never builds if acceptance fails', async () => {
  candidates = [candidate()]
  mutationApi.acceptEditRun.mockRejectedValueOnce(new Error('版本冲突'))
  renderPage()
  const user = userEvent.setup()
  const submit = await screen.findByRole('button', { name: '接受并重建' })
  await user.click(submit)
  await waitFor(() => expect(submit).toBeEnabled())
  expect(mutationApi.startModelBuild).not.toHaveBeenCalled()
  expect(screen.getByText('接受改动')).toBeEnabled()
})

it('announces the latest build failure as a notification instead of an inline block', async () => {
  builds = [
    build({
      status: 'failed',
      stageValidation: {
        schemaVersion: 'live2d-build-failure/1',
        code: 'LIVE2D_BINDER_UNAVAILABLE',
        failure: { reason: 'psd2live_dir_missing' }
      }
    })
  ]
  renderPage()
  await waitForPage()

  const region = await screen.findByRole('region', { name: '通知' })
  const alert = within(region).getByRole('alert')
  expect(alert).toHaveTextContent('最近一次模型构建失败')
  expect(alert).toHaveTextContent('内置 PSD2Live 暂时不可用，请重试')
  expect(screen.queryByTestId('rig-build-failure')).not.toBeInTheDocument()
})

it('reports a candidate list read failure through a notification instead of the chat dock', async () => {
  queryApi.listRigAgentRuns.mockRejectedValue(new Error('读取失败'))
  renderPage()
  await waitForPage()

  const region = await screen.findByRole('region', { name: '通知' })
  expect(within(region).getByRole('status')).toHaveTextContent('改动读取失败')
  expect(within(region).getByRole('button', { name: '刷新改动' })).toBeInTheDocument()
  expect(document.querySelector('[data-chat-dock] [role="alert"]')).toBeNull()
})

it('restores pending review on reopening without selecting a historical chat or resending intent', async () => {
  chatApi.sessionId = null
  chatApi.runIds = []
  candidates = [
    candidate({ beforeAssetIds: ['before1', 'before2'], afterAssetIds: ['after1', 'after2'] }),
    candidate({ id: 'old', status: 'accepted' }),
    candidate({ id: 'expired', baseRowVersion: 2 })
  ]
  renderPage()
  const card = await screen.findByTestId('rig-candidate-edit_run_1')
  expect(within(card).getAllByAltText('修改前')).toHaveLength(2)
  expect(within(card).getAllByAltText('修改后')).toHaveLength(2)
  expect(screen.queryByTestId('rig-candidate-old')).not.toBeInTheDocument()
  expect(screen.queryByTestId('rig-candidate-expired')).not.toBeInTheDocument()
  expect(screen.getByText('待确认')).toBeInTheDocument()
  expect(mutationApi.startRigAgentRun).not.toHaveBeenCalled()
  const user = userEvent.setup()
  await user.click(within(card).getByRole('button', { name: '接受改动' }))
  await waitFor(() => expect(mutationApi.acceptEditRun).toHaveBeenCalledTimes(1))
  expect(mutationApi.startModelBuild).not.toHaveBeenCalled()
})

function unboundRigState(): Record<string, unknown> {
  return {
    schema: 'live2d-rig-document/1',
    sourceLayerContentHash: null,
    needsRebind: true,
    binderStateAssetId: null,
    parameters: [],
    parts: [],
    deformers: [],
    physics: null,
    validation: { passed: true, blockers: [], warnings: [] }
  }
}
