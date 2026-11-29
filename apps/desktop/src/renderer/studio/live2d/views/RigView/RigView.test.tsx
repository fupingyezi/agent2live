// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import type { Live2DProbe } from '@agent2live/live2d-runtime'
import type {
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DProjectVersionDto,
  ModelBuildDto
} from '../../api/types'

const queryApi = vi.hoisted(() => ({
  listLive2DDocuments: vi.fn(),
  listModelBuilds: vi.fn(),
  listRigAgentRuns: vi.fn(),
  getLive2DVersion: vi.fn(),
  getModelPreview: vi.fn()
}))

vi.mock('../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
  patchLive2DDocument: vi.fn(),
  startRigAgentRun: vi.fn(),
  acceptEditRun: vi.fn(),
  rejectEditRun: vi.fn(),
  startModelBuild: vi.fn(),
  importModelPackage: vi.fn(),
  recordModelStageValidation: vi.fn(),
  requestModelHandoffReady: vi.fn()
}))

vi.mock('../../api/mutations', () => mutationApi)

const runtimeApi = vi.hoisted(() => ({
  loadLive2DModel: vi.fn(),
  destroyStage: vi.fn()
}))

vi.mock('@agent2live/live2d-runtime', () => runtimeApi)

vi.mock('@studio/hooks', () => ({
  useJob: () => ({ data: null, isPending: false, isError: false })
}))

vi.mock('../../components/assistant/AgentRunPanel', async () => {
  const react = await import('react')
  return {
    AgentRunPanel: ({ runId }: { runId: string }) =>
      react.createElement('section', { 'data-testid': `agent-run-panel-${runId}` })
  }
})

import { RigView } from './RigView'
import { live2dKeys } from '../../api/keys'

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

function importedBuild(overrides: Partial<ModelBuildDto> = {}): ModelBuildDto {
  return build({
    id: 'bld_imported',
    sourceKind: 'external_import',
    bindingReadyPsdAssetId: null,
    binderVersion: 'external-import',
    rowVersion: 5,
    ...overrides
  })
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
    probe: vi.fn().mockResolvedValue(probeValue)
  }
}

function candidate(): Live2DEditRunDto {
  return {
    id: 'edit_run_1',
    agentRunId: 'agent_run_1',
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
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: { summary: '调整参数范围' },
    createdAt: '2026-11-29T03:00:00.000Z',
    finishedAt: '2026-11-29T03:01:00.000Z'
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
  mutationApi.patchLive2DDocument
    .mockReset()
    .mockImplementation(async () => documents.find((document) => document.kind === 'rig') ?? documents[1])
  mutationApi.startRigAgentRun.mockReset().mockResolvedValue({ agentRunId: 'agent_run_1' })
  mutationApi.acceptEditRun
    .mockReset()
    .mockImplementation(async () => documents.find((document) => document.kind === 'rig'))
  mutationApi.rejectEditRun.mockReset().mockResolvedValue(candidate())
  mutationApi.startModelBuild.mockReset().mockResolvedValue({ buildId: 'bld_new', jobId: 'job_new' })
  mutationApi.importModelPackage.mockReset()
  mutationApi.recordModelStageValidation.mockReset()
  mutationApi.requestModelHandoffReady.mockReset()
})

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const result = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RigView
          characterId="chr_1"
          projectId="l2d_1"
          versionId={VERSION_ID}
          versionNumber={1}
          versionStage="rig"
        />
      </MemoryRouter>
    </QueryClientProvider>
  )
  return { ...result, client }
}

async function waitForPage(): Promise<void> {
  await screen.findByTestId('rig-page')
}

describe('RigView', () => {
  it('loads the validation_pending preview and destroys the model on unmount', async () => {
    const loaded = loadedModel()
    runtimeApi.loadLive2DModel.mockReset().mockResolvedValue(loaded)
    const { unmount } = renderPage()
    await waitForPage()

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalledWith(
        expect.any(HTMLCanvasElement),
        'agent2live-model://models/bld_1/Haru.model3.json'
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
  })

  it('shows a missing Cubism Core state without crashing', async () => {
    runtimeApi.loadLive2DModel.mockReset().mockRejectedValue(new Error('LIVE2D_CORE_MISSING'))
    renderPage()
    await waitForPage()

    expect(await screen.findByText(/缺少 Cubism Core/)).toBeInTheDocument()
    expect(screen.getByTestId('rig-page')).toBeInTheDocument()
  })

  it('warns when the rig binding no longer matches the layer content', async () => {
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', rigDocumentState(OTHER_LAYER_HASH, true), OTHER_LAYER_HASH, 5)
    ]
    renderPage()
    await waitForPage()

    expect((await screen.findAllByText(/不一致/)).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/重新标记绑定/).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: '标记绑定完成' })).toBeEnabled()
  })

  it('marks the rig bound to the current layer content hash', async () => {
    const user = userEvent.setup()
    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', rigDocumentState(OTHER_LAYER_HASH, true), OTHER_LAYER_HASH, 5)
    ]
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '标记绑定完成' }))

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledTimes(1)
    })
    const [documentId, state, rowVersion] = mutationApi.patchLive2DDocument.mock.calls[0] as [
      string,
      Record<string, unknown>,
      number
    ]
    expect(documentId).toBe('doc_rig')
    expect(rowVersion).toBe(5)
    expect(state).toMatchObject({
      schema: 'live2d-rig-document/1',
      sourceLayerContentHash: LAYER_HASH,
      needsRebind: false
    })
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

  it('keeps handoff disabled from Binder success alone', async () => {
    renderPage()
    await waitForPage()

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalled()
    })
    expect(screen.getByRole('button', { name: '交付给桌宠' })).toBeDisabled()
  })

  it('does not auto-submit stage validation when the model loads', async () => {
    renderPage()
    await waitForPage()

    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalled()
    })
    expect(screen.getByRole('button', { name: '提交体验验收' })).toBeEnabled()
    expect(mutationApi.recordModelStageValidation).not.toHaveBeenCalled()
    expect(mutationApi.requestModelHandoffReady).not.toHaveBeenCalled()
  })

  it('clears probe evidence when the rig document version changes', async () => {
    const { client } = renderPage()
    await waitForPage()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '提交体验验收' })).toBeEnabled()
    })

    documents = [
      documentOf('doc_layers', 'layers', layerState(), LAYER_HASH, 4),
      documentOf('doc_rig', 'rig', rigDocumentState(), LAYER_HASH, 5)
    ]
    await client.invalidateQueries({ queryKey: live2dKeys.documents(VERSION_ID) })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '提交体验验收' })).toBeDisabled()
    })
  })

  it('rejects non-zip files before uploading a model package', async () => {
    // accept 过滤会阻止 userEvent 选择非 zip；关闭过滤才能覆盖组件内的扩展名校验。
    const user = userEvent.setup({ applyAccept: false })
    renderPage()
    await waitForPage()

    await user.upload(screen.getByLabelText('选择模型包'), new File(['psd'], 'model.psd'))

    expect(await screen.findByText('仅支持 .zip 模型包。')).toBeInTheDocument()
    expect(mutationApi.importModelPackage).not.toHaveBeenCalled()
  })

  it('imports a model package and drives the imported build through preview and validation', async () => {
    const user = userEvent.setup()
    builds = []
    const staged = importedBuild({ rowVersion: 6, stageValidation: stagedEvidence() })
    mutationApi.importModelPackage.mockImplementation(async () => {
      builds = [importedBuild()]
      return { buildId: 'bld_imported', artifactId: 'mdl_imported', jobId: 'job_imported' }
    })
    mutationApi.recordModelStageValidation.mockImplementation(async () => {
      builds = [staged]
      return staged
    })
    mutationApi.requestModelHandoffReady.mockResolvedValue(version('handoff_ready'))
    renderPage()
    await waitForPage()

    const file = new File([new Uint8Array([1, 2, 3])], 'Haru.zip', { type: 'application/zip' })
    await user.upload(screen.getByLabelText('选择模型包'), file)
    await user.click(screen.getByRole('button', { name: '导入模型包' }))

    await waitFor(() => {
      expect(mutationApi.importModelPackage).toHaveBeenCalledTimes(1)
    })
    expect(mutationApi.importModelPackage).toHaveBeenCalledWith(VERSION_ID, expect.any(File))
    expect(await screen.findByText(/模型包已导入/)).toBeInTheDocument()

    await waitFor(() => {
      expect(queryApi.getModelPreview).toHaveBeenCalledWith('bld_imported', expect.anything())
    })
    await waitFor(() => {
      expect(runtimeApi.loadLive2DModel).toHaveBeenCalledWith(
        expect.any(HTMLCanvasElement),
        'agent2live-model://models/bld_imported/Haru.model3.json'
      )
    })
    expect(screen.getByTestId('rig-page')).toHaveAttribute('data-build-id', 'bld_imported')
    expect(screen.getByText('外部模型包')).toBeInTheDocument()

    const submit = screen.getByRole('button', { name: '提交体验验收' })
    await waitFor(() => {
      expect(submit).toBeEnabled()
    })
    await user.click(submit)
    await waitFor(() => {
      expect(mutationApi.recordModelStageValidation).toHaveBeenCalledWith(
        'bld_imported',
        expect.objectContaining({ modelLoaded: true, idlePassed: true }),
        5
      )
    })

    const handoff = screen.getByRole('button', { name: '交付给桌宠' })
    await waitFor(() => {
      expect(handoff).toBeEnabled()
    })
    await user.click(handoff)
    await waitFor(() => {
      expect(mutationApi.requestModelHandoffReady).toHaveBeenCalledWith(VERSION_ID, 'bld_imported', 6)
    })
  })
})
