// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  SUITABILITY_CHECK_IDS,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus,
  type TargetRequirements
} from '@agent2live/contracts'
import type { ArtVersionDto, PromptVersionDto, ProviderConnectionDto } from '@studio/api'
import type {
  Live2DAuditDto,
  Live2DDocumentDto,
  Live2DEditOperationDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto
} from '../../api/types'

const queryApi = vi.hoisted(() => ({
  getLive2DVersion: vi.fn(),
  getLive2DProject: vi.fn(),
  listLive2DDocuments: vi.fn(),
  getLive2DDocument: vi.fn(),
  listLive2DOperations: vi.fn(),
  listLive2DAudits: vi.fn(),
  listLive2DEditRuns: vi.fn()
}))

vi.mock('../../api/queries', () => queryApi)

const mutationApi = vi.hoisted(() => ({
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

vi.mock('../../api/mutations', () => mutationApi)

const studioApi = vi.hoisted(() => ({
  listProviders: vi.fn(),
  listArtVersions: vi.fn(),
  getPromptVersion: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...studioApi
}))

vi.mock('@studio/hooks', () => ({
  useAssetUrl: () => ({ url: null, mediaType: null, isLoading: false, error: null })
}))

import { PreparationView } from './PreparationView'

afterEach(() => {
  cleanup()
})

const target: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: true,
  expressions: ['smile'],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

const plan = {
  schemaVersion: 'live2d-preparation-plan/1' as const,
  target,
  identityAnchors: ['保持发色'],
  promptBlocks: [
    { id: 'identity.preserve', category: 'identity', text: '保持身份', locked: true },
    { id: 'source.notes', category: 'notes', text: '补充说明', locked: false }
  ],
  negativeRules: ['禁止文字'],
  summary: '测试计划'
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

const project: Live2DProjectDto = {
  id: 'l2d_1',
  artProjectId: 'artp_1',
  title: '测试 Live2D 项目',
  activeVersionId: 'l2dv_1',
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 1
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
  createdAt: '2026-11-18T09:00:00.000Z'
}

const promptVersion: PromptVersionDto = {
  id: 'prompt_v1',
  versionNumber: 3,
  parentVersionId: null,
  contentHash: 'e'.repeat(64),
  createdAt: '2026-11-18T08:00:00.000Z',
  artProjectId: 'artp_1',
  inputSubmissionId: 'submission_1',
  characterBriefVersionId: null,
  state: {} as PromptVersionDto['state'],
  references: []
}

let documentState: Record<string, unknown>

let documentRowVersion: number

let audits: Live2DAuditDto[]

let editRuns: Live2DEditRunDto[]

let operations: Live2DEditOperationDto[]

let providers: ProviderConnectionDto[]

const chatProvider: ProviderConnectionDto = {
  id: 'conn_1',
  label: '测试对话',
  kind: 'chat',
  adapter: 'openai-compatible',
  baseUrl: null,
  model: 'chat-a',
  enabled: true,
  capabilities: {},
  models: [
    {
      id: 'chat-a',
      name: null,
      kind: 'chat',
      adapter: 'openai-compatible',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 0, maxPromptChars: 20_000, supportsVision: false }
      }
    }
  ],
  modelsRefreshedAt: null,
  hasSecret: true,
  createdAt: '2026-11-20T01:00:00.000Z',
  updatedAt: '2026-11-20T01:00:00.000Z',
  rowVersion: 1
}

function makeDocument(): Live2DDocumentDto {
  return {
    id: 'doc_prep',
    live2dProjectVersionId: 'l2dv_1',
    kind: 'preparation',
    state: documentState,
    contentHash: `hash_v${documentRowVersion}`,
    createdAt: '2026-11-20T01:00:00.000Z',
    updatedAt: '2026-11-20T01:00:00.000Z',
    rowVersion: documentRowVersion
  }
}

function reportWith(
  statuses: Partial<Record<SuitabilityCheckId, SuitabilityCheckStatus>>,
  messages: Partial<Record<SuitabilityCheckId, string>> = {}
) {
  const checks: SuitabilityCheck[] = SUITABILITY_CHECK_IDS.map((id) => ({
    id,
    status: statuses[id] ?? 'pass',
    message: messages[id] ?? `检查 ${id}`
  }))
  const overall = checks.some((check) => check.status === 'blocker')
    ? 'blocker'
    : checks.some((check) => check.status === 'needs_user')
      ? 'incomplete'
      : checks.some((check) => check.status === 'warning')
        ? 'warning'
        : 'pass'
  return {
    schemaVersion: 'live2d-suitability-report/1' as const,
    target,
    overall: overall as 'pass' | 'warning' | 'blocker' | 'incomplete',
    checks,
    summary: '报告'
  }
}

function makeAudit(overrides: Partial<Live2DAuditDto> = {}): Live2DAuditDto {
  return {
    id: 'audit_1',
    agentRunId: 'run_audit',
    live2dProjectVersionId: 'l2dv_1',
    subjectAssetId: 'asset_art_1',
    inputHash: 'b'.repeat(64),
    status: 'preview_ready',
    overall: 'pass',
    report: reportWith({}),
    decisions: [],
    createdAt: '2026-11-27T08:00:00.000Z',
    finishedAt: '2026-11-27T08:01:00.000Z',
    ...overrides
  }
}

function resetFixtures(): void {
  documentState = {
    target,
    identityAnchors: ['保持发色'],
    plan,
    planHash: 'a'.repeat(64)
  }
  documentRowVersion = 3
  audits = [makeAudit()]
  editRuns = []
  operations = []
  providers = []
}

beforeEach(() => {
  resetFixtures()
  queryApi.getLive2DVersion.mockReset().mockResolvedValue(version)
  queryApi.getLive2DProject.mockReset().mockResolvedValue(project)
  queryApi.listLive2DDocuments
    .mockReset()
    .mockResolvedValue([
      makeDocument(),
      { ...makeDocument(), id: 'doc_layers', kind: 'layers' },
      { ...makeDocument(), id: 'doc_rig', kind: 'rig' }
    ])
  queryApi.getLive2DDocument.mockReset().mockImplementation(async () => makeDocument())
  queryApi.listLive2DOperations.mockReset().mockImplementation(async () => operations)
  queryApi.listLive2DAudits.mockReset().mockImplementation(async () => audits)
  queryApi.listLive2DEditRuns.mockReset().mockImplementation(async () => editRuns)
  studioApi.listProviders.mockReset().mockImplementation(async () => providers)
  studioApi.listArtVersions.mockReset().mockResolvedValue([artVersion])
  studioApi.getPromptVersion.mockReset().mockResolvedValue(promptVersion)

  mutationApi.patchLive2DDocument
    .mockReset()
    .mockImplementation(async (_id: string, state: Record<string, unknown>, rowVersion: number) => {
      documentState = { ...documentState, ...state }
      documentRowVersion = rowVersion + 1
      return makeDocument()
    })
  mutationApi.undoLive2DDocument.mockReset()
  mutationApi.redoLive2DDocument.mockReset()
  mutationApi.startLive2DAudit
    .mockReset()
    .mockResolvedValue({ auditId: 'audit_2', agentRunId: 'run_audit_2' })
  mutationApi.decideLive2DAudit
    .mockReset()
    .mockImplementation(
      async (
        _versionId: string,
        _auditId: string,
        input: { decision: string; checkIds: string[]; reason: string }
      ) => {
        const base = audits[0] ?? makeAudit()
        audits = [
          {
            ...base,
            decisions: [
              ...base.decisions,
              {
                id: `decision_${base.decisions.length + 1}`,
                decision: input.decision as Live2DAuditDto['decisions'][number]['decision'],
                checkIds: input.checkIds as SuitabilityCheckId[],
                reason: input.reason
              }
            ]
          }
        ]
        return audits[0]!
      }
    )
  mutationApi.markLive2DPreparationReady.mockReset().mockResolvedValue(makeDocument())
  mutationApi.startPreparationPlan
    .mockReset()
    .mockResolvedValue({ agentRunId: null, planHash: 'a'.repeat(64) })
  mutationApi.startReadyArtRuns.mockReset().mockResolvedValue({ items: [] })
  mutationApi.uploadReadyArt.mockReset().mockResolvedValue({ assetId: 'asset_upload', auditId: 'audit_3' })
  mutationApi.acceptEditRun.mockReset()
  mutationApi.rejectEditRun.mockReset()
})

function renderPage(props: Partial<React.ComponentProps<typeof PreparationView>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <PreparationView versionId="l2dv_1" {...props} />
    </QueryClientProvider>
  )
}

async function waitForPage(): Promise<void> {
  await screen.findByRole('heading', { name: '立绘准备' })
}

describe('PreparationView', () => {
  it('keeps blocker checks visible and maps a decision to the audit endpoint', async () => {
    const user = userEvent.setup()
    audits = [
      makeAudit({
        overall: 'blocker',
        report: reportWith({ 'props.risk': 'blocker' }, { 'props.risk': '存在无法拆分的复杂道具' })
      })
    ]
    renderPage()
    await waitForPage()

    expect(screen.getByText('存在无法拆分的复杂道具')).toBeInTheDocument()
    expect(screen.getAllByText('阻塞').length).toBeGreaterThan(0)

    await user.type(screen.getByLabelText('props.risk 决策原因'), '用户明确接受风险')
    await user.click(screen.getByRole('button', { name: '接受风险' }))

    await waitFor(() => {
      expect(mutationApi.decideLive2DAudit).toHaveBeenCalledWith('l2dv_1', 'audit_1', {
        decision: 'accept_risk',
        checkIds: ['props.risk'],
        reason: '用户明确接受风险'
      })
    })
    await waitFor(() => {
      expect(screen.getByText('存在无法拆分的复杂道具')).toBeInTheDocument()
      expect(screen.getAllByText(/已接受风险/).length).toBeGreaterThan(0)
    })
  })

  it('shows needs_user checks for a script-only audit and locks generation until decisions', async () => {
    audits = [
      makeAudit({
        overall: 'incomplete',
        report: reportWith(
          { 'expression.info': 'needs_user' },
          { 'expression.info': '脚本无法判断表情信息，请确认' }
        )
      })
    ]
    renderPage()
    await waitForPage()

    expect(screen.getByText('脚本无法判断表情信息，请确认')).toBeInTheDocument()
    expect(screen.getAllByText('需补充信息').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: '生成准备计划' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '生成分层用立绘候选' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '保存准备规格' })).toBeDisabled()
  })

  it('enables plan generation after a pending warning is decided', async () => {
    const user = userEvent.setup()
    audits = [
      makeAudit({
        overall: 'warning',
        report: reportWith({ 'color.separation': 'warning' }, { 'color.separation': '相近色需要确认' })
      })
    ]
    renderPage()
    await waitForPage()

    const planButton = screen.getByRole('button', { name: '生成准备计划' })
    expect(planButton).toBeDisabled()

    await user.type(screen.getByLabelText('color.separation 决策原因'), '已确认可接受')
    await user.click(screen.getByRole('button', { name: '确认警告' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '生成准备计划' })).toBeEnabled()
    })
  })

  it('re-syncs the editor after plan generation and enables candidate generation', async () => {
    const user = userEvent.setup()
    documentState = { target, identityAnchors: ['保持发色'] }
    providers = [chatProvider]
    mutationApi.startPreparationPlan.mockImplementation(async () => {
      documentState = { ...documentState, plan, planHash: 'a'.repeat(64) }
      documentRowVersion += 1
      return { agentRunId: null, planHash: 'a'.repeat(64) }
    })

    renderPage()
    await waitForPage()

    expect(screen.queryByText('保持身份')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成分层用立绘候选' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '生成准备计划' }))

    await waitFor(() => {
      expect(screen.getByText('保持身份')).toBeInTheDocument()
      expect(screen.queryByText('有未保存的修改')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '生成分层用立绘候选' })).toBeEnabled()
    })
    expect(mutationApi.startReadyArtRuns).not.toHaveBeenCalled()
  })

  it('blocks completion and undo/redo while the editor draft is dirty', async () => {
    const user = userEvent.setup()
    documentState = { ...documentState, useSourceDirectly: true }
    operations = [
      {
        id: 'op_1',
        documentId: 'doc_prep',
        sequence: 1,
        source: 'manual',
        status: 'applied',
        resultRowVersion: 2,
        createdAt: '2026-11-27T08:00:00.000Z',
        undoneAt: null
      }
    ]
    renderPage()
    await waitForPage()

    expect(screen.getByRole('button', { name: '完成准备' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '撤销' })).toBeEnabled()

    await user.type(screen.getByLabelText('source.notes 提示块'), '补充说明')

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '完成准备' })).toBeDisabled()
      expect(screen.getByRole('button', { name: '撤销' })).toBeDisabled()
      expect(screen.getByRole('button', { name: '重做' })).toBeDisabled()
      expect(screen.getByText(/有未保存的准备规格修改/)).toBeInTheDocument()
    })
  })

  it('never treats the character reference board as layer-ready artwork', async () => {
    documentState = {
      ...documentState,
      characterReferenceBoardAssetId: 'asset_board'
    }
    renderPage()
    await waitForPage()

    expect(screen.getByRole('heading', { name: '角色设定板' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '完成准备' })).toBeDisabled()
  })

  it('warns before discarding unsaved editor changes', async () => {
    const onDirtyChange = vi.fn()
    renderPage({ onDirtyChange })
    await waitForPage()

    fireEvent.change(screen.getByLabelText('source.notes 提示块'), { target: { value: '新的补充说明' } })

    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenCalledWith(true)
    })
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  it('keeps completion disabled without layer-ready art and enables it after choosing the source artwork', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    expect(screen.getByRole('button', { name: '完成准备' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '使用原立绘' }))

    await waitFor(() => {
      expect(mutationApi.patchLive2DDocument).toHaveBeenCalledWith(
        'doc_prep',
        expect.objectContaining({ useSourceDirectly: true }),
        3
      )
      expect(screen.getByRole('button', { name: '完成准备' })).toBeEnabled()
    })

    await user.click(screen.getByRole('button', { name: '完成准备' }))

    await waitFor(() => {
      expect(mutationApi.markLive2DPreparationReady).toHaveBeenCalledWith('l2dv_1', 'audit_1', 4)
    })
  })

  it('enables completion when a layer-ready asset covers the audited subject', async () => {
    documentState = {
      ...documentState,
      layerReadyArtAssetId: 'asset_ready'
    }
    audits = [makeAudit({ subjectAssetId: 'asset_ready' })]
    renderPage()
    await waitForPage()

    expect(screen.getByRole('button', { name: '完成准备' })).toBeEnabled()
  })

  it('offers validated manual upload without any provider configuration', async () => {
    renderPage()
    await waitForPage()

    expect(providers).toEqual([])
    const input = screen.getByLabelText('上传分层用立绘')
    const invalid = new File(['text'], 'notes.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [invalid] } })

    expect(screen.getByRole('alert')).toHaveTextContent('仅支持 PNG 或 JPEG 图片。')
    expect(mutationApi.uploadReadyArt).not.toHaveBeenCalled()

    const valid = new File([new Uint8Array([137, 80, 78, 71])], 'ready.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [valid] } })
    expect(screen.getByText(/ready\.png/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '上传并审计' }))

    await waitFor(() => {
      expect(mutationApi.uploadReadyArt).toHaveBeenCalledWith('doc_prep', valid, 3)
    })
  })

  it('cancels the vision consent dialog without starting a request', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '视觉审计' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mutationApi.startLive2DAudit).not.toHaveBeenCalled()
  })
})
