import { expect, type Locator, type Page } from '@playwright/test'
import sharp from 'sharp'
import type {
  Live2DDocumentDto,
  Live2DProjectVersionDto,
  Live2DStage
} from '../../packages/contracts/src/live2d/live2d'
import type { Live2DLayerDocumentState } from '../../packages/contracts/src/live2d/live2d-layers'
import { live2dLayerDocumentStateSchema } from '../../packages/contracts/src/live2d/live2d-layers'
import {
  createLive2DRigDocumentState,
  markRigBound,
  validateRigDocument,
  type Live2DRigDocumentState
} from '../../packages/contracts/src/live2d/live2d-rig'
import { applyRigOperations } from '../../packages/contracts/src/live2d/live2d-rig-operations'
import type { Live2DAuditDto } from '../../packages/contracts/src/live2d/live2d-preparation'
import type { ApiClient, ProviderConnectionDto } from './api'
import {
  acceptEditRun,
  approvePendingTool,
  assertGoldenModelEnvironment,
  buildLive2DTestPsd,
  decideAudit,
  getDocument,
  goldenModelParameterId,
  importPsd,
  LIVE2D_TEST_TARGET,
  listDocuments,
  listEditRuns,
  listLayerCandidates,
  listLayerRuns,
  listRigAgentRuns,
  listVersions,
  markPreparationReady,
  patchDocument,
  seedLive2DChain,
  setVersionStage,
  startAudit,
  startLayerAgentRun,
  startModelBuild,
  startRigAgentRun,
  startSeeThroughRun,
  waitFor,
  waitForAgentRun,
  waitForAudit,
  waitForBuild
} from './live2d'
import { makePng } from './seed'

export type Live2DUiStage = 'prepare' | 'layers' | 'psd' | 'rig'

export type Live2DUiStateId =
  | 'preparation-preview'
  | 'preparation-blocker'
  | 'layer-preview'
  | 'layer-failed'
  | 'psd-normal'
  | 'psd-candidate'
  | 'rig-acceptance'
  | 'rig-rebind'

export interface Live2DUiState {
  id: Live2DUiStateId
  characterId: string
  artProjectId: string
  live2dProjectId: string
  versionId: string
  stage: Live2DUiStage
}

interface BaseSeed {
  characterId: string
  artProjectId: string
  live2dProjectId: string
  versionId: string
}

interface PendingAuditCheck {
  id: string
  status: string
}

const STAGE_SEQUENCE: readonly Live2DUiStage[] = ['prepare', 'layers', 'psd', 'rig']

const API_STAGE: Record<Live2DUiStage, Live2DStage> = {
  prepare: 'preparation',
  layers: 'layers',
  psd: 'psd',
  rig: 'rig'
}

const SEE_THROUGH_CONSENT_HASH = 'a'.repeat(64)

const LAYER_AGENT_PROPOSAL_SCHEMA = 'live2d-layer-agent-proposal/1'

/** 纯色 PNG 让脚本审计得到稳定阻塞；立绘裁剪与像素噪声不参与状态构造。 */
async function solidPng(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: color } })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

async function currentVersion(
  api: ApiClient,
  projectId: string,
  versionId: string
): Promise<Live2DProjectVersionDto> {
  const versions = await waitFor(
    () => listVersions(api, projectId),
    (items) => items.some((version) => version.id === versionId),
    { label: `version ${versionId} in project ${projectId}`, timeoutMs: 30_000 }
  )
  return versions.find((version) => version.id === versionId)!
}

async function seedBase(api: ApiClient, sourceArtPng?: Uint8Array): Promise<BaseSeed> {
  const seed = await seedLive2DChain(api, sourceArtPng === undefined ? {} : { sourceArtPng })
  return {
    characterId: seed.characterId,
    artProjectId: seed.artProjectId,
    live2dProjectId: seed.live2dProjectId,
    versionId: seed.firstVersionId
  }
}

function asState(seed: BaseSeed, id: Live2DUiStateId, stage: Live2DUiStage): Live2DUiState {
  return {
    id,
    characterId: seed.characterId,
    artProjectId: seed.artProjectId,
    live2dProjectId: seed.live2dProjectId,
    versionId: seed.versionId,
    stage
  }
}

async function sourceArtAssetId(api: ApiClient, seed: BaseSeed): Promise<string> {
  const version = await currentVersion(api, seed.live2dProjectId, seed.versionId)
  const artVersions = await api.getArtVersions(seed.artProjectId)
  const source = artVersions.items.find((item) => item.id === version.sourceArtVersionId)
  if (source === undefined) throw new Error(`source art for version ${seed.versionId} is missing`)
  return source.artworkAssetId
}

function pendingChecks(audit: Live2DAuditDto): PendingAuditCheck[] {
  if (audit.report === null) return []
  const covered = new Set<string>()
  for (const decision of audit.decisions) {
    for (const checkId of decision.checkIds) covered.add(`${decision.decision}:${checkId}`)
  }
  return audit.report.checks
    .filter((check) => {
      if (check.status === 'warning') return !covered.has(`acknowledge_warnings:${check.id}`)
      if (check.status === 'blocker' || check.status === 'needs_user') {
        return !covered.has(`accept_risk:${check.id}`)
      }
      return false
    })
    .map((check) => ({ id: check.id, status: check.status }))
}

async function startScriptAudit(api: ApiClient, seed: BaseSeed): Promise<Live2DAuditDto> {
  const started = await startAudit(api, seed.versionId, {
    subjectAssetId: await sourceArtAssetId(api, seed),
    target: LIVE2D_TEST_TARGET
  })
  return waitForAudit(api, seed.versionId, started.auditId, 'preview_ready')
}

interface VisionProvider {
  connectionId: string
  modelId: string
}

async function visionProviderOf(api: ApiClient): Promise<VisionProvider> {
  const providers = (await api.json<{ items: ProviderConnectionDto[] }>('GET', '/api/v1/providers')).body
    .items
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      if (model.kind === 'chat' && model.capabilities.chat?.supportsVision === true) {
        return { connectionId: provider.id, modelId: model.id }
      }
    }
  }
  throw new Error('preparation preview seed needs an enabled vision-capable chat provider')
}

/**
 * 视觉审计合并脚本与观察结果：关闭手部/脚部要求后只剩分辨率警告与遮挡确认，
 * 页面显示两条建议，与设计中的预览状态一致。
 */
async function startVisionAudit(api: ApiClient, seed: BaseSeed): Promise<Live2DAuditDto> {
  const vision = await visionProviderOf(api)
  const started = await startAudit(api, seed.versionId, {
    subjectAssetId: await sourceArtAssetId(api, seed),
    target: { ...LIVE2D_TEST_TARGET, requireHands: false, requireFeet: false },
    vision: {
      connectionId: vision.connectionId,
      modelId: vision.modelId,
      consentToken: `live2d-vision-consent:${vision.connectionId}:${vision.modelId}:${String(Date.now())}`
    }
  })
  return waitForAudit(api, seed.versionId, started.auditId, 'preview_ready')
}

async function documentOfKind(
  api: ApiClient,
  versionId: string,
  kind: 'preparation' | 'layers' | 'rig'
): Promise<Live2DDocumentDto> {
  const documents = await listDocuments(api, versionId)
  const document = documents.find((candidate) => candidate.kind === kind)
  if (document === undefined) throw new Error(`Live2D version ${versionId} has no ${kind} document`)
  return document
}

async function completePreparation(api: ApiClient, seed: BaseSeed): Promise<void> {
  const subjectAssetId = await sourceArtAssetId(api, seed)
  const started = await startAudit(api, seed.versionId, {
    subjectAssetId,
    target: LIVE2D_TEST_TARGET
  })
  let audit = await waitForAudit(api, seed.versionId, started.auditId, 'preview_ready')
  for (let guard = 0; guard < 20; guard += 1) {
    const pending = pendingChecks(audit)
    if (pending.length === 0) break
    const check = pending[0]!
    audit = await decideAudit(
      api,
      seed.versionId,
      audit.id,
      check.status === 'warning' ? 'acknowledge_warnings' : 'accept_risk',
      [check.id],
      `UI 状态准备确认 ${check.id}`
    )
  }
  const preparation = await documentOfKind(api, seed.versionId, 'preparation')
  const patched = await patchDocument(api, preparation.id, preparation.rowVersion, {
    ...preparation.state,
    layerReadyArtAssetId: subjectAssetId
  })
  await markPreparationReady(api, seed.versionId, audit.id, patched.rowVersion)
}

async function advanceStage(api: ApiClient, seed: BaseSeed, target: Live2DUiStage): Promise<void> {
  const targetIndex = STAGE_SEQUENCE.indexOf(target)
  for (const stage of STAGE_SEQUENCE.slice(0, targetIndex + 1)) {
    const version = await currentVersion(api, seed.live2dProjectId, seed.versionId)
    if (version.stage === API_STAGE[stage]) continue
    await setVersionStage(api, seed.versionId, API_STAGE[stage], version.rowVersion)
  }
}

async function seedLayeredBase(api: ApiClient): Promise<BaseSeed & { layers: Live2DDocumentDto }> {
  const seed = await seedBase(api)
  await completePreparation(api, seed)
  await advanceStage(api, seed, 'layers')
  return { ...seed, layers: await documentOfKind(api, seed.versionId, 'layers') }
}

async function importPsdCandidate(api: ApiClient, versionId: string) {
  const started = await importPsd(api, versionId, buildLive2DTestPsd())
  const run = await waitForAgentRun(api, started.agentRunId, [
    'completed',
    'failed',
    'cancelled',
    'unknown_outcome'
  ])
  if (run.status !== 'completed') {
    throw new Error(`PSD import run ${started.agentRunId} ended as ${run.status}`)
  }
  const candidates = await waitFor(
    () => listLayerCandidates(api, versionId),
    (items) => items.some((item) => item.status === 'preview_ready'),
    { label: 'PSD import candidate', timeoutMs: 120_000 }
  )
  return candidates.find((item) => item.status === 'preview_ready')!
}

function parseLayerState(document: Live2DDocumentDto): Live2DLayerDocumentState {
  const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
  if (!parsed.success) throw new Error(`layers document ${document.id} has no valid state`)
  return parsed.data
}

async function acceptPsdCandidate(api: ApiClient, versionId: string): Promise<Live2DDocumentDto> {
  const candidate = await importPsdCandidate(api, versionId)
  const layers = await documentOfKind(api, versionId, 'layers')
  await acceptEditRun(api, layers.id, candidate.id, layers.rowVersion)
  return waitFor(
    () => getDocument(api, layers.id),
    (document) => {
      const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
      return parsed.success && parsed.data.bindingReadyPsdAssetId !== null
    },
    { label: `layers document ${layers.id} accepting PSD candidate`, timeoutMs: 60_000 }
  )
}

async function seedPreparationPreview(api: ApiClient): Promise<Live2DUiState> {
  const seed = await seedBase(api)
  const audit = await startVisionAudit(api, seed)
  const suggestions =
    audit.report?.checks.filter((check) => check.status === 'warning' || check.status === 'needs_user') ?? []
  if (suggestions.length !== 2) {
    throw new Error(`preparation preview seed expected 2 suggestions, got ${suggestions.length}`)
  }
  return asState(seed, 'preparation-preview', 'prepare')
}

async function seedPreparationBlocker(api: ApiClient): Promise<Live2DUiState> {
  const seed = await seedBase(api, await solidPng(512, 896, '#4a6f68'))
  const audit = await startScriptAudit(api, seed)
  const blockers = audit.report?.checks.filter((check) => check.status === 'blocker') ?? []
  if (blockers.length === 0) throw new Error('preparation blocker seed produced no blocker')
  return asState(seed, 'preparation-blocker', 'prepare')
}

async function seedLayerPreview(api: ApiClient): Promise<Live2DUiState> {
  const seed = await seedLayeredBase(api)
  await importPsdCandidate(api, seed.versionId)
  return asState(seed, 'layer-preview', 'layers')
}

async function approveIfRequested(api: ApiClient, runId: string): Promise<void> {
  try {
    await approvePendingTool(api, runId)
  } catch {
    // 运行可能在审批出现前就以失败结束；终态由调用方断言。
  }
}

async function seedLayerFailed(api: ApiClient): Promise<Live2DUiState> {
  const seed = await seedLayeredBase(api)
  const started = await startSeeThroughRun(api, seed.versionId, {
    providerMode: 'hf_space',
    consentHash: SEE_THROUGH_CONSENT_HASH
  })
  await approveIfRequested(api, started.agentRunId)
  const run = await waitForAgentRun(api, started.agentRunId, ['failed', 'cancelled', 'unknown_outcome'])
  if (run.status !== 'failed') {
    throw new Error(`see-through seed expected a failed run, got ${run.status}`)
  }
  await waitFor(
    () => listLayerRuns(api, seed.versionId),
    (runs) => runs.some((entry) => entry.id === started.agentRunId && entry.status === 'failed'),
    { label: 'failed see-through run in layer history', timeoutMs: 30_000 }
  )
  return asState(seed, 'layer-failed', 'layers')
}

async function seedPsdNormal(api: ApiClient): Promise<Live2DUiState> {
  const seed = await seedLayeredBase(api)
  await acceptPsdCandidate(api, seed.versionId)
  await advanceStage(api, seed, 'psd')
  return asState(seed, 'psd-normal', 'psd')
}

async function seedPsdCandidate(api: ApiClient): Promise<Live2DUiState> {
  const seed = await seedLayeredBase(api)
  const layers = await acceptPsdCandidate(api, seed.versionId)
  const layerState = parseLayerState(layers)
  const target = layerState.items.find((item) => item.role === 'body') ?? layerState.items[0]
  if (target === undefined) throw new Error('accepted layer document has no items')
  // 选区 mask 是目标图层的本地像素，尺寸必须等于该图层包围盒。
  const mask = await api.uploadAsset(
    await makePng(target.bbox[2] - target.bbox[0], target.bbox[3] - target.bbox[1]),
    'image/png',
    'selection-mask.png'
  )
  const started = await startLayerAgentRun(api, layers.id, {
    intent: '把身体图层重命名为 UI 候选',
    selectionMaskAssetId: mask.id,
    selectionLayerId: target.id,
    targetLayerIds: [target.id],
    expectedDocumentRowVersion: layers.rowVersion
  })
  await approveIfRequested(api, started.agentRunId)
  const run = await waitForAgentRun(api, started.agentRunId, [
    'completed',
    'failed',
    'cancelled',
    'unknown_outcome'
  ])
  if (run.status !== 'completed') {
    throw new Error(`layer agent run ${started.agentRunId} ended as ${run.status}`)
  }
  await waitFor(
    () => listEditRuns(api, layers.id),
    (runs) =>
      runs.some(
        (entry) =>
          entry.agentRunId === started.agentRunId && entry.proposalSchema === LAYER_AGENT_PROPOSAL_SCHEMA
      ),
    { label: `layer agent candidate for run ${started.agentRunId}`, timeoutMs: 60_000 }
  )
  await advanceStage(api, seed, 'psd')
  return asState(seed, 'psd-candidate', 'psd')
}

interface RigSeed {
  seed: BaseSeed
  rig: Live2DDocumentDto
  rigState: Live2DRigDocumentState
}

async function seedBoundRig(api: ApiClient): Promise<RigSeed> {
  const goldenDir = assertGoldenModelEnvironment()
  const seed = await seedLayeredBase(api)
  const layers = await acceptPsdCandidate(api, seed.versionId)
  const layerState = parseLayerState(layers)
  const body = layerState.items.find((item) => item.role === 'body') ?? layerState.items[0]
  if (body === undefined) throw new Error('accepted layer document has no items')
  const rig = await documentOfKind(api, seed.versionId, 'rig')
  const base = createLive2DRigDocumentState()
  const edited = applyRigOperations(
    base,
    [
      {
        type: 'add_parameter',
        parameter: {
          id: goldenModelParameterId(goldenDir),
          min: 0,
          max: 1,
          defaultValue: 0
        }
      },
      { type: 'add_part', part: { id: 'body-part', layerIds: [body.id], parentId: null } }
    ],
    { actor: 'user', layerItems: layerState.items }
  )
  const bound = markRigBound(edited, layers.contentHash)
  const saved = await patchDocument(api, rig.id, rig.rowVersion, {
    ...bound,
    validation: validateRigDocument(bound, layerState.items)
  })
  await advanceStage(api, seed, 'rig')
  const bindingReadyPsdAssetId = layerState.bindingReadyPsdAssetId
  if (bindingReadyPsdAssetId === null) throw new Error('layers document has no binding-ready PSD')
  const buildStart = await startModelBuild(api, seed.versionId, {
    bindingReadyPsdAssetId,
    canvasTransform: {
      width: layerState.width,
      height: layerState.height,
      offsetX: 0,
      offsetY: 0
    }
  })
  await waitForBuild(api, seed.versionId, buildStart.buildId, 'validation_pending')
  return { seed, rig: saved, rigState: bound }
}

/** 验收态的助手带上一条绑定候选，截图才能覆盖设计里的候选对话。 */
async function seedRigCandidate(api: ApiClient, rigDocument: Live2DDocumentDto): Promise<void> {
  const started = await startRigAgentRun(api, rigDocument.id, {
    intent: '眨眼时左眼闭得比右眼慢一点',
    targetPartIds: ['body-part'],
    expectedDocumentRowVersion: rigDocument.rowVersion
  })
  await approveIfRequested(api, started.agentRunId)
  const run = await waitForAgentRun(api, started.agentRunId, [
    'completed',
    'failed',
    'cancelled',
    'unknown_outcome'
  ])
  if (run.status !== 'completed') {
    throw new Error(`rig agent run ${started.agentRunId} ended as ${run.status}`)
  }
  await waitFor(
    () => listRigAgentRuns(api, rigDocument.id),
    (runs) => runs.some((entry) => entry.status === 'preview_ready'),
    { label: 'rig agent candidate', timeoutMs: 60_000 }
  )
}

async function seedRigStates(api: ApiClient): Promise<Live2DUiState[]> {
  const acceptance = await seedBoundRig(api)
  await seedRigCandidate(api, acceptance.rig)
  const acceptanceState = asState(acceptance.seed, 'rig-acceptance', 'rig')
  const rebindSeed = await seedBoundRig(api)
  const unbound = await patchDocument(api, rebindSeed.rig.id, rebindSeed.rig.rowVersion, {
    ...rebindSeed.rigState,
    needsRebind: true
  })
  if (unbound.state['needsRebind'] !== true) {
    throw new Error('rig rebind seed did not persist needsRebind')
  }
  const rebindState = asState(rebindSeed.seed, 'rig-rebind', 'rig')
  return [acceptanceState, rebindState]
}

/**
 * 状态按阶段独立播种：视觉核对可以只请求当前阶段的截图，
 * 避免无关阶段的前置数据或模型构建阻塞对齐。
 */
export async function seedLive2DUiStates(
  api: ApiClient,
  requested?: readonly Live2DUiStateId[]
): Promise<Live2DUiState[]> {
  const wanted = new Set<Live2DUiStateId>(
    requested ?? [
      'preparation-preview',
      'preparation-blocker',
      'layer-preview',
      'layer-failed',
      'psd-normal',
      'psd-candidate',
      'rig-acceptance',
      'rig-rebind'
    ]
  )
  const states: Live2DUiState[] = []
  if (wanted.has('preparation-preview')) states.push(await seedPreparationPreview(api))
  if (wanted.has('preparation-blocker')) states.push(await seedPreparationBlocker(api))
  if (wanted.has('layer-preview')) states.push(await seedLayerPreview(api))
  if (wanted.has('layer-failed')) states.push(await seedLayerFailed(api))
  if (wanted.has('psd-normal')) states.push(await seedPsdNormal(api))
  if (wanted.has('psd-candidate')) states.push(await seedPsdCandidate(api))
  if (wanted.has('rig-acceptance') || wanted.has('rig-rebind')) {
    const rigStates = await seedRigStates(api)
    states.push(...rigStates.filter((state) => wanted.has(state.id)))
  }
  return states
}

/** 每个状态用真实数据驱动页面，只有目标元素出现后才允许比较截图。 */
export async function waitForLive2DUiState(page: Page, state: Live2DUiState): Promise<void> {
  switch (state.id) {
    case 'preparation-preview':
      await expect(page.getByTestId('preparation-page')).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('suitability-report')).toContainText('审计报告就绪', {
        timeout: 30_000
      })
      await expect(page.getByTestId('suggestion-row')).toHaveCount(2, { timeout: 30_000 })
      return
    case 'preparation-blocker':
      await expect(page.getByTestId('preparation-page')).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('suitability-report')).toContainText('审计报告就绪', {
        timeout: 30_000
      })
      await expect(page.locator('[data-testid="suggestion-row"][data-status="blocker"]').first()).toBeVisible(
        { timeout: 30_000 }
      )
      return
    case 'layer-preview':
      await expect(page.getByTestId('layer-page')).toHaveAttribute('data-state', 'preview_ready', {
        timeout: 30_000
      })
      await expect(page.getByTestId('layer-inventory-count')).toContainText('5 层', {
        timeout: 30_000
      })
      await expect(page.getByTestId('layer-review-count')).toContainText('5 层', {
        timeout: 30_000
      })
      return
    case 'layer-failed':
      await expect(page.getByTestId('layer-page')).toHaveAttribute('data-state', 'failed', {
        timeout: 30_000
      })
      await expect(page.getByTestId('layer-page')).toContainText('分解服务不可用', {
        timeout: 30_000
      })
      return
    case 'psd-normal':
      await expect(page.getByTestId('psd-page')).toHaveAttribute('data-state', 'clean', {
        timeout: 30_000
      })
      await expect(page.getByTestId('psd-canvas')).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('psd-action-accept')).toHaveCount(0)
      return
    case 'psd-candidate':
      await expect(page.getByTestId('psd-page')).toHaveAttribute('data-state', 'clean', {
        timeout: 30_000
      })
      await expect(page.getByTestId('psd-candidate-status')).toContainText('改动待接受', {
        timeout: 30_000
      })
      await expect(page.getByTestId('psd-action-accept')).toBeVisible()
      return
    case 'rig-acceptance':
      await expect(page.getByTestId('rig-page')).toHaveAttribute('data-state', 'ready', {
        timeout: 30_000
      })
      await expect(page.getByTestId('rig-canvas')).toHaveAttribute('data-state', 'ready', {
        timeout: 90_000
      })
      await expect(page.getByTestId('handoff-ready')).toContainText('项必需探针通过', {
        timeout: 60_000
      })
      await expect(page.locator('[data-testid^="rig-candidate-"]').first()).toBeVisible({
        timeout: 30_000
      })
      return
    case 'rig-rebind':
      await expect(page.getByTestId('rig-page')).toHaveAttribute('data-state', 'rebind', {
        timeout: 30_000
      })
      await expect(page.getByTestId('rig-rebind-banner')).toContainText('图层已改，绑定需要重做', {
        timeout: 30_000
      })
      await expect(page.getByTestId('rig-canvas')).toHaveAttribute('data-state', 'ready', {
        timeout: 90_000
      })
      return
  }
}

export function live2dUiHash(state: Live2DUiState): string {
  return `#/characters/${encodeURIComponent(state.characterId)}/live2d?project=${encodeURIComponent(
    state.live2dProjectId
  )}&version=${encodeURIComponent(state.versionId)}&stage=${state.stage}`
}

export async function openLive2DUiState(page: Page, state: Live2DUiState): Promise<void> {
  await page.evaluate((hash) => {
    window.location.hash = hash
  }, live2dUiHash(state))
  await expect(page.getByTestId('live2d-shell')).toHaveAttribute('data-version-id', state.versionId, {
    timeout: 30_000
  })
}

/**
 * 截图前等待字体、图片与两帧布局稳定；来源确认时间、构建 id 与模型画布
 * 每次运行都不同，因此由调用方作为遮罩传入，而不是让基线接受随机像素。
 */
export async function waitForLive2DUiReady(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready
    await Promise.all(
      Array.from(document.images).map(
        (image) =>
          new Promise<void>((resolve) => {
            if (image.complete) {
              resolve()
              return
            }
            image.addEventListener('load', () => resolve(), { once: true })
            image.addEventListener('error', () => resolve(), { once: true })
          })
      )
    )
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
    void document.body.offsetHeight
  })
}

function volatileElements(page: Page, state: Live2DUiState): Locator[] {
  const elements: Locator[] = []
  if (state.stage === 'prepare') {
    elements.push(page.getByTestId('source-art-card').getByText(/^确认 /))
    elements.push(page.getByTestId('suitability-report').getByText(/检测用时 \d+ 秒/))
  }
  if (state.stage === 'rig') {
    elements.push(page.getByTestId('rig-canvas').locator('canvas'))
  }
  if (state.id === 'rig-rebind') {
    elements.push(page.getByTestId('rig-rebind-banner').getByText(/图层在/))
  }
  return elements
}

/**
 * 时间、随机构建 id 与实时模型帧在每次运行都不同；截图时只隐藏这些元素本身，
 * 保留它们占用的布局与底色，基线与无障碍扫描仍覆盖完整页面结构。
 */
export async function setLive2DUiVolatileVisibility(
  page: Page,
  state: Live2DUiState,
  visible: boolean
): Promise<void> {
  for (const locator of volatileElements(page, state)) {
    const count = await locator.count()
    for (let index = 0; index < count; index += 1) {
      await locator.nth(index).evaluate(
        (element, next) => {
          ;(element as HTMLElement).style.visibility = next
        },
        visible ? 'visible' : 'hidden'
      )
    }
  }
}
