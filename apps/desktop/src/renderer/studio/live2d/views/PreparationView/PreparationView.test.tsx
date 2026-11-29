// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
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
  useAssetUrl: () => ({
    url: 'blob:subject',
    mediaType: 'image/png',
    isLoading: false,
    error: null
  })
}))

import preparationStyles from '../../components/preparation/preparation-components.module.scss'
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
  messages: Partial<Record<SuitabilityCheckId, string>> = {},
  evidence: Partial<Record<SuitabilityCheckId, Record<string, unknown>>> = {}
) {
  const checks: SuitabilityCheck[] = SUITABILITY_CHECK_IDS.map((id) => ({
    id,
    status: statuses[id] ?? 'pass',
    message: messages[id] ?? `检查 ${id}`,
    ...(evidence[id] === undefined ? {} : { evidence: evidence[id] })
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
      <MemoryRouter initialEntries={['/characters/char_1/live2d/prepare']}>
        <Routes>
          <Route
            path="/characters/:characterId/live2d/*"
            element={<PreparationView versionId="l2dv_1" {...props} />}
          />
          <Route
            path="/characters/:characterId/art"
            element={<div data-testid="art-workbench-probe">art workbench</div>}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

async function waitForPage(): Promise<void> {
  await screen.findByRole('heading', { name: '检测视图' })
}

type User = ReturnType<typeof userEvent.setup>

async function openSettings(user: User): Promise<void> {
  await user.click(screen.getByRole('button', { name: '更多操作' }))
  await user.click(screen.getByRole('button', { name: '准备设置' }))
}

async function closeSettings(user: User): Promise<void> {
  await user.click(screen.getByRole('button', { name: '关闭' }))
}

describe('PreparationView', () => {
  it('keeps blocker checks visible and maps a decision to the audit endpoint', async () => {
    const user = userEvent.setup()
    audits = [
      makeAudit({
        overall: 'blocker',
        report: reportWith(
          { 'props.risk': 'blocker' },
          { 'props.risk': '存在无法拆分的复杂道具' },
          { 'props.risk': { bbox: { x: 12, y: 18, width: 24, height: 30 } } }
        )
      })
    ]
    renderPage()
    await waitForPage()

    expect((await screen.findAllByText('存在无法拆分的复杂道具')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('阻塞').length).toBeGreaterThan(0)
    expect(screen.getByTestId('detection-overlay-props.risk')).toHaveStyle({
      left: '12%',
      top: '18%',
      width: '24%',
      height: '30%'
    })

    await user.type(screen.getByLabelText('道具风险 决策原因'), '用户明确接受风险')
    await user.click(screen.getByRole('button', { name: '接受风险' }))

    await waitFor(() => {
      expect(mutationApi.decideLive2DAudit).toHaveBeenCalledWith('l2dv_1', 'audit_1', {
        decision: 'accept_risk',
        checkIds: ['props.risk'],
        reason: '用户明确接受风险'
      })
    })
    await waitFor(() => {
      expect(screen.getAllByText('存在无法拆分的复杂道具').length).toBeGreaterThan(0)
      expect(screen.getAllByText(/已接受风险/).length).toBeGreaterThan(0)
    })
  })

  it('shows needs_user checks for a script-only audit and locks generation until decisions', async () => {
    const user = userEvent.setup()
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

    expect((await screen.findAllByText('脚本无法判断表情信息，请确认')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('需处理').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: '生成角色板' })).toBeDisabled()

    await openSettings(user)
    expect(screen.getByRole('button', { name: '保存准备规格' })).toBeDisabled()
    await closeSettings(user)

    await user.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByRole('button', { name: '生成准备计划' })).toBeDisabled()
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

    await user.type(screen.getByLabelText('色彩区分 决策原因'), '已确认可接受')
    await user.click(screen.getByRole('button', { name: '确认警告' }))

    await waitFor(() => {
      expect(mutationApi.decideLive2DAudit).toHaveBeenCalled()
    })
    await user.click(screen.getByRole('button', { name: '更多操作' }))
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
    expect(screen.getByRole('button', { name: '生成角色板' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '更多操作' }))
    await user.click(screen.getByRole('button', { name: '生成准备计划' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '生成角色板' })).toBeEnabled()
    })
    await openSettings(user)
    await waitFor(() => {
      expect(screen.getByText('保持身份')).toBeInTheDocument()
      expect(screen.queryByText('有未保存的修改')).not.toBeInTheDocument()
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
    await user.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByTestId('document-undo')).toBeEnabled()
    expect(screen.getByTestId('document-redo')).toBeDisabled()
    await user.keyboard('{Escape}')

    await openSettings(user)
    await user.type(screen.getByLabelText('source.notes 提示块'), '补充说明')
    await closeSettings(user)

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '完成准备' })).not.toBeInTheDocument()
      expect(screen.getByText(/有未保存的准备规格修改/)).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByTestId('document-undo')).toBeDisabled()
    expect(screen.getByTestId('document-redo')).toBeDisabled()
  })

  it('never treats the character reference board as layer-ready artwork', async () => {
    const user = userEvent.setup()
    documentState = {
      ...documentState,
      characterReferenceBoardAssetId: 'asset_board'
    }
    renderPage()
    await waitForPage()

    await openSettings(user)
    expect(screen.getByRole('heading', { name: '角色板' })).toBeInTheDocument()
    expect(screen.getByText('角色板只用来对照修层与绑定，不进入分层器。')).toBeInTheDocument()
    expect(screen.getByText('不进入分层器，分层只读来源立绘')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '完成准备' })).not.toBeInTheDocument()
  })

  it('warns before discarding unsaved editor changes', async () => {
    const user = userEvent.setup()
    const onDirtyChange = vi.fn()
    renderPage({ onDirtyChange })
    await waitForPage()

    await openSettings(user)
    fireEvent.change(screen.getByLabelText('source.notes 提示块'), { target: { value: '新的补充说明' } })

    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenCalledWith(true)
    })
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  it('hides completion without layer-ready art and shows it after choosing the source artwork', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    expect(screen.queryByRole('button', { name: '完成准备' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '更多操作' }))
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
    const user = userEvent.setup()
    renderPage()
    await waitForPage()
    await openSettings(user)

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

    await user.click(screen.getByRole('button', { name: '更多操作' }))
    await user.click(screen.getByRole('button', { name: '视觉审计' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mutationApi.startLive2DAudit).not.toHaveBeenCalled()
  })

  it('renders a single workbench canvas, inspector and action bar without page-level rows', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const layouts = screen.getAllByTestId('workbench-layout')
    expect(layouts).toHaveLength(1)
    const layout = layouts[0]!
    const main = layout.querySelector('main')
    expect(main).not.toBeNull()
    const page = screen.getByTestId('preparation-page')
    expect([...page.children].filter((element) => element.tagName === 'SECTION')).toHaveLength(1)
    expect(layout.querySelectorAll('aside')).toHaveLength(1)
    expect(within(layout).getByRole('complementary', { name: '识别与建议' })).toBeInTheDocument()
    expect(within(layout).getByTestId('workbench-actions')).toBeInTheDocument()
    expect(within(layout).getByTestId('workbench-actions')).not.toContainElement(
      screen.getByRole('button', { name: '更多操作' })
    )
    expect(screen.queryByTestId('stage-info-bar')).not.toBeInTheDocument()
    expect(screen.queryByText('准备规格与提示词')).not.toBeInTheDocument()
    expect(screen.getByTestId('preparation-page')).toBeInTheDocument()
    expect(within(layout).getByTestId('source-art-card')).toBeInTheDocument()
    expect(screen.getByTestId('suitability-report')).toBeInTheDocument()
    expect(screen.getByTestId('detection-preview')).toBeInTheDocument()
    expect(
      within(screen.getByTestId('detection-card')).getByTestId('live2d-stage-gate-strip')
    ).toBeInTheDocument()
    expect(within(layout).getByTestId('workbench-actions')).not.toContainElement(
      screen.getByTestId('live2d-stage-gate-strip')
    )
    expect(screen.queryByText('图像对比')).not.toBeInTheDocument()
    expect(screen.queryByText('审计进度')).not.toBeInTheDocument()

    await openSettings(user)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('preparation-editor')).toBeInTheDocument()
    expect(screen.getByTestId('ready-art-candidates')).toBeInTheDocument()
    expect(screen.getByTestId('ready-art-upload')).toBeInTheDocument()
  })

  it('keeps the source identity bar above the canvas and the inspector actionable', async () => {
    const user = userEvent.setup()
    audits = [
      makeAudit({
        report: reportWith({ 'body.range': 'warning' }, { 'body.range': '无法确认 body.range。' })
      })
    ]
    renderPage()
    await waitForPage()

    const sourceBar = screen.getByTestId('source-art-card')
    expect(within(sourceBar).getByText('来源立绘')).toBeInTheDocument()
    expect(await within(sourceBar).findByText('第 1 版')).toBeInTheDocument()
    expect(within(sourceBar).getByText(/^确认 /)).toBeInTheDocument()
    expect(await within(sourceBar).findByText(/依据提示词 第 3 版/)).toBeInTheDocument()
    expect(within(sourceBar).getByText(/2048 × 2048/)).toBeInTheDocument()
    expect(within(sourceBar).getByText('检测只读原图，不改变来源立绘')).toBeInTheDocument()

    await user.click(within(sourceBar).getByRole('button', { name: '查看原图' }))
    expect(screen.getByTestId('detection-preview')).toHaveAttribute('data-mode', 'original')

    const report = screen.getByTestId('suitability-report')
    expect(within(report).getByText('识别与建议')).toBeInTheDocument()
    expect(within(report).getByText('本机检测')).toBeInTheDocument()
    expect(within(report).getByText('检出画面元素')).toBeInTheDocument()
    expect(within(report).getByText('所需立绘的建议')).toBeInTheDocument()
    for (const category of ['主体', '头发', '双手', '背景', '文字']) {
      expect(within(report).getByText(category)).toBeInTheDocument()
    }
    expect(within(report).queryByText('subject.count')).not.toBeInTheDocument()
    expect(within(report).getByText('无法确认 身体范围。')).toBeInTheDocument()
    expect(within(report).queryByText(/body\.range/)).not.toBeInTheDocument()
    expect(within(report).getByText('做法')).toBeInTheDocument()
    expect(within(report).getByText('建议只影响分层与绑定，不改动来源立绘。')).toBeInTheDocument()
    expect(within(report).getByRole('button', { name: '查看完整报告' })).toBeInTheDocument()
  })

  it('shows the audit count in the detection card header without a page header row', async () => {
    renderPage()
    await waitForPage()

    const card = screen.getByTestId('detection-card')
    expect(within(card).getByText('第 1 次')).toBeInTheDocument()
    expect(screen.queryByTestId('stage-info-bar')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '立绘准备' })).not.toBeInTheDocument()
  })

  it('toggles detection boxes without replacing the original image', async () => {
    const user = userEvent.setup()
    audits = [
      makeAudit({
        report: reportWith({}, {}, { 'identity.anchors': { bbox: { x: 10, y: 12, width: 20, height: 24 } } })
      })
    ]
    renderPage()
    await waitForPage()

    expect(await screen.findByTestId('detection-overlay-identity.anchors')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '原图' }))

    expect(screen.queryByTestId('detection-overlay-identity.anchors')).not.toBeInTheDocument()
    expect(screen.getByAltText('待检测主体图')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '检测框' }))

    expect(screen.getByTestId('detection-overlay-identity.anchors')).toBeInTheDocument()
  })

  it('hides raw check ids until the full check list is opened', async () => {
    const user = userEvent.setup()
    audits = [makeAudit({ report: reportWith({ 'props.risk': 'blocker' }) })]
    renderPage()
    await waitForPage()

    expect((await screen.findAllByText('道具风险')).length).toBeGreaterThan(0)
    expect(screen.queryByText('props.risk')).not.toBeInTheDocument()
    expect(screen.queryByText('canvas.bounds')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '查看完整报告' }))

    expect(screen.getByText('canvas.bounds')).toBeInTheDocument()
  })

  it('keeps long suggestion text in its own wrapping element beside the status pill', async () => {
    const longMessage = '袖口挡住整只右手，绑定后只能整体摆动，做不了手势。'.repeat(8)
    audits = [
      makeAudit({
        report: reportWith({ 'body.range': 'warning' }, { 'body.range': longMessage })
      })
    ]
    renderPage()
    await waitForPage()

    const title = await screen.findByTestId('suggestion-title')
    expect(title).toHaveTextContent('身体范围')
    expect(title).toHaveClass(preparationStyles.suggestionTitle!)
    expect(screen.getByTestId('suggestion-status')).not.toContainElement(title)
    expect(screen.getByTestId('suggestion-message')).toHaveTextContent(longMessage)
  })

  it('shows the four acceptance gate facts inside the detection card', async () => {
    audits = [
      makeAudit({
        report: reportWith({
          'background.separability': 'blocker',
          'body.range': 'warning'
        })
      })
    ]
    renderPage()
    await waitForPage()

    const card = screen.getByTestId('detection-card')
    const strip = within(card).getByTestId('live2d-stage-gate-strip')
    expect(within(strip).getAllByRole('listitem')).toHaveLength(4)
    expect(within(strip).getByText('主体唯一')).toBeInTheDocument()
    expect(within(strip).getByText('背景纯色')).toBeInTheDocument()
    expect(within(strip).getByText('全身入画')).toBeInTheDocument()
    expect(within(strip).getByText('双手可见')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByTestId('live2d-stage-gate-background.separability')).toHaveAttribute(
        'data-status',
        'blocked'
      )
    })
    expect(screen.getByTestId('live2d-stage-gate-body.range')).toHaveAttribute('data-status', 'warning')
    expect(screen.getByTestId('live2d-stage-gate-canvas.bounds')).toHaveAttribute('data-status', 'pass')
    expect(screen.getByTestId('live2d-stage-gate-identity.anchors')).toHaveAttribute('data-status', 'pass')
    expect(screen.getByTestId('live2d-stage-gate-background.separability')).toHaveTextContent('检查 背景纯色')
  })

  it('keeps advanced actions in a keyboard reachable overflow menu', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    const actions = screen.getByTestId('workbench-actions')
    expect(
      within(actions)
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['重新检测', '生成角色板'])
    expect(within(actions).queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
    expect(within(actions).queryByRole('button', { name: '完成准备' })).not.toBeInTheDocument()
    expect(within(actions).queryByRole('button', { name: '更多操作' })).not.toBeInTheDocument()

    const trigger = screen.getByRole('button', { name: '更多操作' })
    trigger.focus()
    await user.keyboard('{Enter}')

    expect(screen.getByRole('button', { name: '生成准备计划' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '上传分层用立绘' })).toBeInTheDocument()
    expect(screen.getByTestId('document-undo')).toBeInTheDocument()
    expect(screen.getByTestId('document-redo')).toBeInTheDocument()

    await user.tab()
    expect(screen.getByRole('button', { name: '准备设置' })).toHaveFocus()
  })

  it('re-runs detection through the primary action', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitForPage()

    await user.click(screen.getByRole('button', { name: '重新检测' }))

    await waitFor(() => {
      expect(mutationApi.startLive2DAudit).toHaveBeenCalledWith('l2dv_1', {
        subjectAssetId: 'asset_art_1',
        target
      })
    })
  })

  it('offers risk-aware actions when an unresolved blocker remains', async () => {
    const user = userEvent.setup()
    audits = [
      makeAudit({
        overall: 'blocker',
        report: reportWith(
          { 'background.separability': 'blocker' },
          { 'background.separability': '背景不可分离' }
        )
      })
    ]
    renderPage()
    await waitForPage()

    expect(screen.queryByRole('button', { name: '生成角色板' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '仍然生成角色板' })).toBeDisabled()
    expect(screen.getAllByText(/1 项阻塞/).length).toBeGreaterThan(0)
    expect(screen.getByText('生成角色板会带着这个风险')).toBeInTheDocument()
    const regenerate = await screen.findByRole('button', { name: '按建议重新生成立绘' })
    await waitFor(() => {
      expect(regenerate).toBeEnabled()
    })

    await user.click(regenerate)

    expect(await screen.findByTestId('art-workbench-probe')).toBeInTheDocument()
  })

  it('shows a centered empty state when no source artwork is confirmed', async () => {
    const user = userEvent.setup()
    studioApi.listArtVersions.mockResolvedValue([])
    renderPage()

    expect(await screen.findByRole('heading', { name: '先在立绘工作台确认一版立绘' })).toBeInTheDocument()
    expect(
      screen.getByText('立绘准备只接已采纳、已形成记录的当前立绘。生成候选和编辑器草稿不能作为输入。')
    ).toBeInTheDocument()
    expect(screen.getByTestId('workbench-layout')).toBeInTheDocument()
    expect(screen.getByTestId('workbench-actions')).toBeInTheDocument()
    expect(screen.getByText('还没有可用的来源立绘')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '上传自己的立绘' })).toBeInTheDocument()

    const ready = new File([new Uint8Array([137, 80, 78, 71])], 'source.png', {
      type: 'image/png'
    })
    fireEvent.change(screen.getByLabelText('上传自己的立绘文件'), { target: { files: [ready] } })

    await waitFor(() => {
      expect(mutationApi.uploadReadyArt).toHaveBeenCalledWith('doc_prep', ready, 3)
    })

    await user.click(screen.getByRole('button', { name: '去立绘工作台' }))

    expect(await screen.findByTestId('art-workbench-probe')).toBeInTheDocument()
  })

  it('warns when the layer-ready art is outside the audit subject', async () => {
    documentState = { ...documentState, layerReadyArtAssetId: 'asset_other' }
    audits = [makeAudit({ subjectAssetId: 'asset_audited' })]
    renderPage()
    await waitForPage()

    expect(await screen.findByTestId('context-banner')).toHaveTextContent('分层用立绘不在本次审计范围')
    expect(screen.queryByRole('button', { name: '完成准备' })).not.toBeInTheDocument()
  })
})
