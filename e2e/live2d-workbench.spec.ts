import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Live2DEditRunDto } from '../packages/contracts/src/live2d'
import type { Live2DAuditDto } from '../packages/contracts/src/live2d-preparation'
import { ApiClient } from './helpers/api'
import { launchStudio, type StudioHandle } from './helpers/app'
import {
  approvePendingTool,
  assertDocument,
  assertGoldenModelEnvironment,
  buildGoldenModelZip,
  buildLive2DTestPsd,
  buildMaliciousModelZip,
  getAgentRun,
  goldenModelParameterId,
  listAudits,
  listBuilds,
  listDocuments,
  listEditRuns,
  listLayerAgentRuns,
  listLayerCandidates,
  listVersions,
  readAgentEvents,
  decideAudit,
  LIVE2D_TEST_TARGET,
  markPreparationReady,
  patchDocument,
  seedLive2DChain,
  startAudit,
  waitForAudit,
  setVersionStage,
  toolNamesFromEvents,
  waitFor,
  waitForAgentRun,
  waitForBuild
} from './helpers/live2d'

const CORE_PATH = join(process.cwd(), 'apps/desktop/src/renderer/public/live2d/live2dcubismcore.min.js')

const DOMAIN_DEFINITION_PREFIX = 'live2d.'

interface PendingCheck {
  id: string
  status: string
}

function pendingChecks(audit: Live2DAuditDto): PendingCheck[] {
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

async function latestAudit(api: ApiClient, versionId: string): Promise<Live2DAuditDto | null> {
  const audits = await listAudits(api, versionId)
  return (
    [...audits].sort((left, right) => {
      const leftAt = typeof left.createdAt === 'number' ? left.createdAt : 0
      const rightAt = typeof right.createdAt === 'number' ? right.createdAt : 0
      return rightAt - leftAt
    })[0] ?? null
  )
}

async function waitForAuditCount(api: ApiClient, versionId: string, count: number): Promise<Live2DAuditDto> {
  return waitFor(
    async () => {
      const audits = await listAudits(api, versionId)
      return audits.length >= count ? (audits[0] ?? null) : null
    },
    (audit) => audit?.status === 'preview_ready',
    { label: `audit ${count} reaching preview_ready`, timeoutMs: 120_000 }
  ).then((audit) => audit!)
}

async function waitForAgentCompleted(api: ApiClient, runId: string) {
  const run = await waitForAgentRun(api, runId, ['completed', 'failed', 'cancelled', 'unknown_outcome'])
  if (run.status !== 'completed') {
    throw new Error(`agent run ${runId} ended as ${run.status} (${run.errorCode ?? 'no error code'})`)
  }
  return run
}

async function waitForEditRun(
  api: ApiClient,
  documentId: string,
  agentRunId: string
): Promise<Live2DEditRunDto> {
  return waitFor(
    async () => (await listEditRuns(api, documentId)).find((run) => run.agentRunId === agentRunId) ?? null,
    (run) => run !== null,
    { label: `edit run for agent run ${agentRunId}`, timeoutMs: 120_000 }
  ).then((run) => run!)
}

function capturePost<T>(page: Page, urlPart: string, action: () => Promise<void>): Promise<T> {
  const response = page.waitForResponse(
    (candidate) => candidate.request().method() === 'POST' && candidate.url().includes(urlPart),
    { timeout: 60_000 }
  )
  return action().then(async () => {
    const resolved = await response
    if (!resolved.ok()) {
      throw new Error(`POST ${urlPart} failed with ${resolved.status()}: ${await resolved.text()}`)
    }
    return (await resolved.json()) as T
  })
}

async function openLive2D(
  page: Page,
  seed: { characterId: string; live2dProjectId: string },
  versionId: string,
  stage: 'prepare' | 'layers' | 'psd' | 'rig'
): Promise<void> {
  await page.evaluate(
    ({ characterId, projectId, version, targetStage }) => {
      window.location.hash = `#/characters/${encodeURIComponent(characterId)}/live2d?project=${encodeURIComponent(
        projectId
      )}&version=${encodeURIComponent(version)}&stage=${targetStage}`
    },
    {
      characterId: seed.characterId,
      projectId: seed.live2dProjectId,
      version: versionId,
      targetStage: stage
    }
  )
  await expect(page.getByTestId('live2d-shell')).toHaveAttribute('data-version-id', versionId, {
    timeout: 30_000
  })
}

/** 准备页操作栏只保留主操作；审计、计划、使用原立绘与撤销重做从来源卡溢出菜单进入。 */
async function preparationMenuAction(page: Page, name: string): Promise<void> {
  await page.getByTestId('preparation-overflow').click()
  await page.getByRole('group', { name: '更多准备操作' }).getByRole('button', { name, exact: true }).click()
}

async function openPreparationSettings(page: Page): Promise<void> {
  await preparationMenuAction(page, '准备设置')
  await expect(page.getByRole('dialog', { name: '准备设置' })).toBeVisible({ timeout: 30_000 })
}

async function closePreparationSettings(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog', { name: '准备设置' })
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toBeHidden()
}

async function decideAllPending(
  page: Page,
  api: ApiClient,
  versionId: string,
  audit: Live2DAuditDto
): Promise<void> {
  const section = page.getByTestId('suitability-report')
  const expand = section.getByRole('button', { name: '查看完整报告' })
  if ((await expand.count()) > 0) await expand.click()
  let current = audit
  for (let guard = 0; guard < 20; guard += 1) {
    const pending = pendingChecks(current)
    if (pending.length === 0) return
    const check = pending[0]!
    const row = section.locator('[data-testid="check-row"]').filter({ hasText: check.id }).first()
    await expect(row).toBeVisible({ timeout: 30_000 })
    await row.getByRole('textbox').fill(`集成链确认 ${check.id}`)
    await row.getByRole('button', { name: check.status === 'warning' ? '确认警告' : '接受风险' }).click()
    current = (await waitFor(
      async () => latestAudit(api, versionId),
      (candidate) =>
        candidate !== null &&
        candidate.decisions.length > audit.decisions.length &&
        !pendingChecks(candidate).some((entry) => entry.id === check.id),
      { label: `decision for ${check.id}`, timeoutMs: 30_000 }
    )) as Live2DAuditDto
  }
  throw new Error('audit decisions did not settle after 20 rounds')
}

async function runProbesAndHandoff(
  page: Page,
  api: ApiClient,
  projectId: string,
  versionId: string,
  buildId: string
): Promise<void> {
  const canvas = page.getByTestId('rig-canvas')
  await expect(canvas).toHaveAttribute('data-state', 'ready', { timeout: 90_000 })
  const acceptance = page.getByTestId('handoff-ready')
  await expect(acceptance).toContainText('项必需探针通过', { timeout: 60_000 })
  await acceptance.getByText('体验探针', { exact: true }).click()
  await expect(acceptance.getByTestId('rig-probe-idle')).toBeVisible({ timeout: 60_000 })

  const submit = page.getByRole('button', { name: '提交体验验收' })
  await expect(submit).toBeEnabled({ timeout: 60_000 })
  await submit.click()
  const validated = await waitFor(
    async () => {
      const builds = await listBuilds(api, versionId)
      return builds.find((build) => build.id === buildId) ?? null
    },
    (build) => build?.stageValidation['schemaVersion'] === 'live2d-stage-validation/1',
    { label: `stage validation for build ${buildId}`, timeoutMs: 60_000 }
  )
  expect(validated?.stageValidation['modelLoaded']).toBe(true)
  expect(validated?.stageValidation['idlePassed']).toBe(true)

  const handoff = page.getByRole('button', { name: '标记交付就绪', exact: true })
  await expect(handoff).toBeEnabled({ timeout: 60_000 })
  await handoff.click()
  await waitFor(
    async () => (await listVersions(api, projectId)).find((entry) => entry.id === versionId) ?? null,
    (version) => version?.stage === 'handoff_ready',
    { label: `version ${versionId} reaching handoff_ready`, timeoutMs: 60_000 }
  )
  await expect(page.getByTestId('handoff-ready')).toContainText('已标记交付就绪', { timeout: 30_000 })
}

async function completePreparationViaAudit(
  api: ApiClient,
  seed: { artProjectId: string },
  version: { id: string; sourceArtVersionId: string }
): Promise<void> {
  const artVersions = await api.getArtVersions(seed.artProjectId)
  const source = artVersions.items.find((item) => item.id === version.sourceArtVersionId)
  if (source === undefined) throw new Error('version source art is missing')
  const started = await startAudit(api, version.id, {
    subjectAssetId: source.artworkAssetId,
    target: LIVE2D_TEST_TARGET
  })
  let audit = await waitForAudit(api, version.id, started.auditId, 'preview_ready')
  for (let guard = 0; guard < 20; guard += 1) {
    const pending = pendingChecks(audit)
    if (pending.length === 0) break
    const check = pending[0]!
    audit = await decideAudit(
      api,
      version.id,
      audit.id,
      check.status === 'warning' ? 'acknowledge_warnings' : 'accept_risk',
      [check.id],
      `导入版本准备确认 ${check.id}`
    )
  }
  const preparation = (await listDocuments(api, version.id)).find(
    (document) => document.kind === 'preparation'
  )
  if (preparation === undefined) throw new Error('import version has no preparation document')
  // 模型包导入不消费分层用立绘；完成准备时显式声明直接使用来源立绘。
  const ready = await patchDocument(api, preparation.id, preparation.rowVersion, {
    ...preparation.state,
    useSourceDirectly: true
  })
  await markPreparationReady(api, version.id, audit.id, ready.rowVersion)
}

async function expectVersionStage(
  api: ApiClient,
  projectId: string,
  versionId: string,
  stage: string
): Promise<void> {
  await waitFor(
    async () => (await listVersions(api, projectId)).find((version) => version.id === versionId) ?? null,
    (version) => version?.stage === stage,
    { label: `version ${versionId} reaching ${stage}`, timeoutMs: 60_000 }
  )
}

async function documentHashes(api: ApiClient, versionId: string): Promise<Record<string, string>> {
  const documents = await listDocuments(api, versionId)
  return Object.fromEntries(documents.map((document) => [document.kind, document.contentHash]))
}

const DOMAIN_DEFINITIONS: Record<string, { definitionId: string; tool: string }> = {
  'live2d-preparation-ready-art/1': {
    definitionId: 'live2d.preparation.ready_art',
    tool: 'image.generate'
  },
  'live2d-layer-document/1': {
    definitionId: 'live2d.layers.import_psd',
    tool: 'layers.import_psd'
  },
  'live2d-layer-agent-proposal/1': {
    definitionId: 'live2d.layers.optimize',
    tool: 'document.read'
  },
  'live2d-rig-agent-proposal/1': {
    definitionId: 'live2d.rig.optimize',
    tool: 'rig.read_state'
  }
}

test.describe('Live2D document workbench chain', () => {
  test.setTimeout(600_000)

  test('runs the full document chain with mock providers, fake binder and golden model', async () => {
    if (!existsSync(CORE_PATH)) {
      throw new Error(`Cubism Core is missing at ${CORE_PATH}; install it locally before running this gate`)
    }
    const goldenDir = assertGoldenModelEnvironment()
    const goldenParameter = goldenModelParameterId(goldenDir)
    const psd = buildLive2DTestPsd()
    const goldenZip = buildGoldenModelZip(goldenDir)
    const maliciousZip = buildMaliciousModelZip()

    let studio: StudioHandle | null = null
    try {
      studio = await launchStudio('agent2live-live2d-workbench-')
      const page = studio.page
      page.setDefaultTimeout(20_000)
      page.setDefaultNavigationTimeout(30_000)
      const api = new ApiClient(studio.endpoint)
      const seed = await seedLive2DChain(api)
      const v1 = seed.firstVersionId

      // 1. 打开 v1 并确认三份文档入口。
      await openLive2D(page, seed, v1, 'prepare')
      await expect(page.getByTestId('preparation-page')).toBeVisible({ timeout: 30_000 })

      // 2. 脚本审计 + 模拟视觉审计 + 决策。
      await page.getByRole('button', { name: '重新检测', exact: true }).click()
      const scriptAudit = await waitForAuditCount(api, v1, 1)
      expect(scriptAudit.report).not.toBeNull()
      await expect(page.getByTestId('suitability-report')).toBeVisible()

      await preparationMenuAction(page, '视觉审计')
      const consent = page.getByRole('dialog', { name: '视觉审计需要发送图像' })
      await expect(consent).toBeVisible()
      await consent.getByLabel('同意发送图像进行视觉审计').click()
      await consent.getByRole('button', { name: '同意并开始视觉审计' }).click()
      const visualAudit = await waitForAuditCount(api, v1, 2)
      expect(visualAudit.report?.checks.some((check) => check.status === 'needs_user')).toBe(true)
      await expect(page.getByTestId('suitability-report')).toContainText('审计报告就绪', {
        timeout: 30_000
      })
      await decideAllPending(page, api, v1, visualAudit)
      await expect(page.getByTestId('suitability-report')).toContainText('待决策 0 项', { timeout: 30_000 })

      // 3. 在准备设置抽屉里编辑规格并撤销/重做。
      const documents = await listDocuments(api, v1)
      const preparation = assertDocument(
        documents.find((document) => document.kind === 'preparation'),
        'preparation'
      )
      await openPreparationSettings(page)
      const settings = page.getByRole('dialog', { name: '准备设置' })
      await expect(settings.getByRole('img', { name: '角色板' })).toBeVisible({ timeout: 30_000 })
      const anchor = settings.getByLabel('身份锚点 1', { exact: true })
      await expect(anchor).toBeVisible({ timeout: 30_000 })
      const editedText = `${await anchor.inputValue()} 集成链编辑`
      await anchor.fill(editedText)
      await settings.getByRole('button', { name: '保存准备规格', exact: true }).click()
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.id === preparation.id) ?? null,
        (document) => JSON.stringify(document?.state).includes('集成链编辑'),
        { label: 'preparation prompt save', timeoutMs: 30_000 }
      )
      await closePreparationSettings(page)
      await preparationMenuAction(page, '撤销')
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.id === preparation.id) ?? null,
        (document) => !JSON.stringify(document?.state).includes('集成链编辑'),
        { label: 'preparation undo', timeoutMs: 30_000 }
      )
      await preparationMenuAction(page, '重做')
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.id === preparation.id) ?? null,
        (document) => JSON.stringify(document?.state).includes('集成链编辑'),
        { label: 'preparation redo', timeoutMs: 30_000 }
      )

      // 4. 生成准备计划，再生成并接受一张分层用立绘候选。
      await preparationMenuAction(page, '生成准备计划')
      const generateReadyArt = page.getByRole('button', { name: '生成角色板', exact: true })
      await expect(generateReadyArt).toBeEnabled({ timeout: 60_000 })
      const readyArtStart = capturePost<{ items: Array<{ agentRunId: string; candidateIndex: number }> }>(
        page,
        '/ready-art-runs',
        () => generateReadyArt.click()
      )
      const readyArtRuns = await readyArtStart
      expect(readyArtRuns.items.length).toBeGreaterThanOrEqual(2)
      for (const item of readyArtRuns.items) {
        await approvePendingTool(api, item.agentRunId)
      }
      for (const item of readyArtRuns.items) {
        await waitForAgentCompleted(api, item.agentRunId)
      }
      const readyArtEdits = await waitFor(
        async () => listEditRuns(api, preparation.id),
        (runs) =>
          runs.filter(
            (run) => run.proposalSchema === 'live2d-preparation-ready-art/1' && run.status === 'preview_ready'
          ).length >= readyArtRuns.items.length,
        { label: 'ready-art edit runs', timeoutMs: 120_000 }
      )
      await openPreparationSettings(page)
      const readyArtSettings = page.getByRole('dialog', { name: '准备设置' })
      const cards = readyArtSettings.getByTestId('edit-run-card')
      await expect(cards).toHaveCount(readyArtEdits.filter((run) => run.status === 'preview_ready').length, {
        timeout: 30_000
      })
      await cards.first().getByRole('button', { name: '接受候选', exact: true }).click()
      await expect(readyArtSettings.getByTestId('edit-run-card')).toHaveCount(1, { timeout: 30_000 })
      const acceptedPrep = await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.id === preparation.id) ?? null,
        (document) => typeof document?.state['layerReadyArtAssetId'] === 'string',
        { label: 'ready-art acceptance', timeoutMs: 60_000 }
      )
      expect(acceptedPrep?.state['layerReadyArtAssetId']).toBeTruthy()
      const remainingCard = readyArtSettings
        .getByTestId('edit-run-card')
        .filter({ hasText: '分层用立绘候选' })
      if ((await remainingCard.count()) > 0) {
        await remainingCard.first().getByRole('button', { name: '拒绝候选', exact: true }).click()
      }
      await closePreparationSettings(page)
      await preparationMenuAction(page, '使用原立绘')
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.id === preparation.id) ?? null,
        (document) => document?.state['useSourceDirectly'] === true,
        { label: 'use source directly', timeoutMs: 30_000 }
      )
      const complete = page.getByRole('button', { name: '完成准备', exact: true })
      await expect(complete).toBeEnabled({ timeout: 30_000 })
      await complete.click()
      await expectVersionStage(api, seed.live2dProjectId, v1, 'layers')

      // 5. 导入固定 PSD 并采用图层候选。
      await page.getByTestId('live2d-stage-layers').click()
      await expect(page.getByTestId('layer-page')).toBeVisible({ timeout: 30_000 })
      await page.locator('input[aria-label="选择 PSD 文件"]').setInputFiles({
        name: 'integration.psd',
        mimeType: 'image/vnd.adobe.photoshop',
        buffer: psd.bytes
      })
      await page.getByRole('button', { name: '上传并解析 PSD', exact: true }).click()
      const psdImport = await waitFor(
        async () => listLayerCandidates(api, v1),
        (items) =>
          items.filter(
            (item) => item.proposalSchema === 'live2d-layer-document/1' && item.status === 'preview_ready'
          ).length === 1,
        { label: 'PSD import candidate', timeoutMs: 120_000 }
      )
      expect(psdImport.length).toBeGreaterThan(0)
      await page
        .locator('[data-testid^="layer-candidate-"]')
        .filter({ hasText: '采用这套图层' })
        .first()
        .getByRole('button', { name: '采用这套图层', exact: true })
        .click()
      await expect(page.getByTestId('psd-page')).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId('psd-page')).toHaveAttribute('data-state', /clean|dirty/)

      const layerDocument = assertDocument(
        (await listDocuments(api, v1)).find((document) => document.kind === 'layers'),
        'layers'
      )

      // 6. 魔棒建立选区、重命名图层并撤销/重做。
      const canvas = page.getByTestId('psd-canvas')
      await expect(canvas).toBeVisible({ timeout: 30_000 })
      await expect(async () => {
        const box = await canvas.boundingBox()
        if (box === null) throw new Error('PSD canvas has no layout box')
        await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } })
        await expect(page.getByText('已建立选区', { exact: true })).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 30_000 })

      await page.getByRole('button', { name: '选择图层 face', exact: true }).click()
      const renameFace = page.getByLabel('重命名图层 face', { exact: true })
      await renameFace.fill('face-renamed')
      await renameFace.press('Enter')
      await expect(page.getByLabel('重命名图层 face-renamed', { exact: true })).toBeVisible({
        timeout: 30_000
      })
      await page.getByRole('button', { name: '提交修改', exact: true }).click()
      await expect(page.getByTestId('psd-page')).toHaveAttribute('data-state', 'clean', {
        timeout: 30_000
      })
      await page.getByTestId('document-undo').click()
      await expect(page.getByLabel('重命名图层 face', { exact: true })).toBeVisible({ timeout: 30_000 })
      await page.getByTestId('document-redo').click()
      await expect(page.getByLabel('重命名图层 face-renamed', { exact: true })).toBeVisible({
        timeout: 30_000
      })

      // 7. 应用一条图层 AI 候选，并拒绝一条过期候选。
      if ((await page.getByText('已建立选区', { exact: true }).count()) === 0) {
        const box = await canvas.boundingBox()
        if (box !== null) await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } })
        await expect(page.getByText('已建立选区', { exact: true })).toBeVisible({ timeout: 10_000 })
      }
      const layerIntent = page.getByLabel('优化意图', { exact: true })
      await layerIntent.fill('把身体图层重命名为第一版候选')
      const startLayerAgent = page.getByRole('button', { name: '开始 AI 优化', exact: true })
      await expect(startLayerAgent).toBeEnabled({ timeout: 30_000 })
      const firstLayerRun = await capturePost<{ agentRunId: string }>(page, '/layer-agent-runs', () =>
        startLayerAgent.click()
      )
      await waitForAgentCompleted(api, firstLayerRun.agentRunId)
      const firstLayerEdit = await waitForEditRun(api, layerDocument.id, firstLayerRun.agentRunId)

      await page.getByRole('button', { name: '选择图层 mouth', exact: true }).click()
      const renameMouth = page.getByLabel('重命名图层 mouth', { exact: true })
      await renameMouth.fill('mouth-renamed')
      await renameMouth.press('Enter')
      await expect(page.getByLabel('重命名图层 mouth-renamed', { exact: true })).toBeVisible({
        timeout: 30_000
      })
      await page.getByRole('button', { name: '提交修改', exact: true }).click()
      await expect(page.getByTestId('psd-page')).toHaveAttribute('data-state', 'clean', {
        timeout: 30_000
      })
      await waitFor(
        async () => listLayerAgentRuns(api, layerDocument.id),
        (runs) =>
          (runs.find((run) => run.id === firstLayerEdit.id)?.baseContentHash ?? '') !==
          layerDocument.contentHash,
        { label: 'first layer candidate becoming stale', timeoutMs: 30_000 }
      )

      await layerIntent.fill('把身体图层重命名为第二版候选')
      await expect(startLayerAgent).toBeEnabled({ timeout: 30_000 })
      const secondLayerRun = await capturePost<{ agentRunId: string }>(page, '/layer-agent-runs', () =>
        startLayerAgent.click()
      )
      await waitForAgentCompleted(api, secondLayerRun.agentRunId)
      const secondLayerEdit = await waitForEditRun(api, layerDocument.id, secondLayerRun.agentRunId)
      await page
        .locator(`[data-testid="layer-candidate-${firstLayerEdit.id}"]`)
        .getByRole('button', { name: '拒绝候选', exact: true })
        .click()
      await page
        .locator(`[data-testid="layer-candidate-${secondLayerEdit.id}"]`)
        .getByRole('button', { name: '接受候选', exact: true })
        .click()
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.kind === 'layers') ?? null,
        (document) => JSON.stringify(document?.state).includes('AI 优化图层'),
        { label: 'layer AI candidate acceptance', timeoutMs: 60_000 }
      )

      // 8. 编辑绑定结构、重新绑定、绑定 AI 候选并撤销/重做。
      await page.getByTestId('live2d-stage-rig').click()
      await expect(page.getByTestId('rig-page')).toBeVisible({ timeout: 30_000 })
      await page.locator('summary').filter({ hasText: '绑定结构' }).click()
      await page.getByLabel('新参数 id', { exact: true }).fill(goldenParameter)
      await page.getByLabel('新参数最小值', { exact: true }).fill('0')
      await page.getByLabel('新参数最大值', { exact: true }).fill('2')
      await page.getByLabel('新参数默认值', { exact: true }).fill('0')
      await page.getByRole('button', { name: '添加参数', exact: true }).click()
      await expect(page.getByTestId(`rig-parameter-${goldenParameter}`)).toBeVisible({ timeout: 30_000 })

      const layerState = (await listDocuments(api, v1)).find((document) => document.kind === 'layers')
        ?.state as Record<string, unknown> | undefined
      const bodyItem = Array.isArray(layerState?.['items'])
        ? (layerState['items'] as Array<Record<string, unknown>>).find((item) => item['role'] === 'body')
        : undefined
      const bodyName = typeof bodyItem?.['name'] === 'string' ? bodyItem['name'] : 'AI 优化图层'
      await page.getByLabel('新部件 id', { exact: true }).fill('body-part')
      await page.getByLabel(`新部件图层 ${bodyName}`, { exact: true }).check()
      await page.getByRole('button', { name: '添加部件', exact: true }).click()
      await expect(page.getByTestId('rig-part-body-part')).toBeVisible({ timeout: 30_000 })
      await page.getByTestId('rig-rebind-footer-action').click()
      await expect(page.getByText('绑定与当前图层内容一致')).toBeVisible({
        timeout: 30_000
      })

      const maxField = page.getByLabel(`${goldenParameter} 最大值`, { exact: true })
      await maxField.fill('3')
      await page.getByRole('button', { name: `保存参数 ${goldenParameter}`, exact: true }).click()
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.kind === 'rig') ?? null,
        (document) => JSON.stringify(document?.state).includes('"max":3'),
        { label: 'rig parameter save', timeoutMs: 30_000 }
      )
      await page.getByTestId('document-undo').click()
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.kind === 'rig') ?? null,
        (document) => !JSON.stringify(document?.state).includes('"max":3'),
        { label: 'rig undo', timeoutMs: 30_000 }
      )
      await page.getByTestId('document-redo').click()
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.kind === 'rig') ?? null,
        (document) => JSON.stringify(document?.state).includes('"max":3'),
        { label: 'rig redo', timeoutMs: 30_000 }
      )

      const rigDocument = assertDocument(
        (await listDocuments(api, v1)).find((document) => document.kind === 'rig'),
        'rig'
      )
      await page.getByLabel('绑定意图', { exact: true }).fill('修正目标参数的范围')
      await page.getByLabel('目标部件 body-part', { exact: true }).check()
      const startRigAgent = page.getByRole('button', { name: '开始 AI 绑定建议', exact: true })
      await expect(startRigAgent).toBeEnabled({ timeout: 30_000 })
      const rigRun = await capturePost<{ agentRunId: string }>(page, '/rig-agent-runs', () =>
        startRigAgent.click()
      )
      await waitForAgentCompleted(api, rigRun.agentRunId)
      const rigEdit = await waitForEditRun(api, rigDocument.id, rigRun.agentRunId)
      await page
        .locator(`[data-testid="rig-candidate-${rigEdit.id}"]`)
        .getByRole('button', { name: '接受候选', exact: true })
        .click()
      await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.kind === 'rig') ?? null,
        (document) => JSON.stringify(document?.state).includes('"min":-1'),
        { label: 'rig AI acceptance', timeoutMs: 60_000 }
      )

      // 9. 构建黄金模型、Studio 验收并标记交付就绪。
      const startBuild = page.getByRole('button', { name: '开始构建', exact: true })
      await expect(startBuild).toBeEnabled({ timeout: 30_000 })
      await startBuild.click()
      const buildsAfterStart = await waitFor(
        async () => listBuilds(api, v1),
        (builds) => builds.length > 0 && builds[0]?.status !== 'queued',
        { label: 'fake binder build start', timeoutMs: 60_000 }
      )
      const binderBuild = buildsAfterStart[0]!
      const pendingBuild = await waitForBuild(api, v1, binderBuild.id, 'validation_pending')
      expect(pendingBuild.sourceKind).toBe('binder')
      await runProbesAndHandoff(page, api, seed.live2dProjectId, v1, binderBuild.id)
      await expectVersionStage(api, seed.live2dProjectId, v1, 'handoff_ready')

      const v1Hashes = await documentHashes(api, v1)

      // 10. 切换来源立绘：先取消，再确认创建新版本。
      await page.getByTestId('live2d-topbar-overflow').click()
      await page.getByTestId('live2d-switch-source').click()
      const switchDialog = page.getByTestId('source-switch-dialog')
      await expect(switchDialog).toBeVisible()
      await page.getByRole('button', { name: '取消', exact: true }).click()
      await expect(switchDialog).toBeHidden()
      expect((await listVersions(api, seed.live2dProjectId)).length).toBe(1)

      await page.getByTestId('live2d-topbar-overflow').click()
      await page.getByTestId('live2d-switch-source').click()
      await expect(page.getByTestId('source-switch-dialog')).toBeVisible()
      await page.getByRole('button', { name: '创建新的 Live2D 版本', exact: true }).click()
      const versions = await waitFor(
        async () => listVersions(api, seed.live2dProjectId),
        (items) => items.length === 2,
        { label: 'second Live2D version', timeoutMs: 60_000 }
      )
      const v2 = versions.find((version) => version.id !== v1)!
      expect(v2.sourceArtVersionId).toBe(seed.secondArtVersionId)
      await expect(page.getByTestId('live2d-shell')).toHaveAttribute('data-version-id', v2.id, {
        timeout: 30_000
      })

      // 11. 打开 v1 历史，确认自己的文档与构建仍在。
      await page.getByTestId('live2d-topbar-overflow').click()
      await page.getByTestId('live2d-toggle-history').click()
      await expect(page.getByTestId('version-history')).toBeVisible()
      await page.locator(`[data-testid="version-history-row"][data-version-id="${v1}"]`).click()
      await expect(page.getByTestId('live2d-shell')).toHaveAttribute('data-version-id', v1, {
        timeout: 30_000
      })
      await expect(page.getByTestId('rig-page')).toBeVisible({ timeout: 30_000 })
      expect(await documentHashes(api, v1)).toEqual(v1Hashes)
      const v1Builds = await listBuilds(api, v1)
      expect(v1Builds.some((build) => build.id === binderBuild.id && build.status === 'handoff_ready')).toBe(
        true
      )

      // 12. 每个 AI 步骤都绑定 agentRunId，契约输出与事件来自共享 Harness。
      const v1Documents = await listDocuments(api, v1)
      const editRuns: Live2DEditRunDto[] = []
      for (const document of v1Documents) {
        editRuns.push(...(await listEditRuns(api, document.id)))
      }
      expect(editRuns.length).toBeGreaterThanOrEqual(5)
      const allowedTools = new Set([
        'image.inspect',
        'image.generate',
        'layers.import_psd',
        'document.read',
        'rig.read_state'
      ])
      for (const editRun of editRuns) {
        const run = await expectCompletedProposal(api, editRun.agentRunId)
        const domain = DOMAIN_DEFINITIONS[editRun.proposalSchema]
        if (domain === undefined) throw new Error(`unexpected proposal schema: ${editRun.proposalSchema}`)
        // 13. 候选来自领域定义与领域作用域，而不是 UI 组装的通用运行。
        expect(run.definitionId).toBe(domain.definitionId)
        expect(run.definitionId.startsWith(DOMAIN_DEFINITION_PREFIX)).toBe(true)
        expect(run.scope.kind).toBe('live2dDocument')
        expect(run.scope.id).toBe(editRun.documentId)
        const output = run.output as Record<string, unknown>
        expect(output['proposalSchema']).toBe(editRun.proposalSchema)
        expect(output['proposalHash']).toBe(editRun.proposalHash)
        const events = await readAgentEvents(api, editRun.agentRunId)
        expect(events.some((event) => event.kind === 'proposal')).toBe(true)
        const tools = toolNamesFromEvents(events)
        expect(tools).toContain(domain.tool)
        expect(tools.every((tool) => allowedTools.has(tool))).toBe(true)
        if (editRun.proposalSchema === 'live2d-preparation-ready-art/1') {
          const decided = events.find((event) => event.kind === 'tool.call.decided')
          expect(['allow', 'require_approval']).toContain(decided?.payload['outcome'])
        }
      }
      const audits = await listAudits(api, v1)
      let sawVisual = false
      for (const audit of audits) {
        const run = await expectCompletedProposal(api, audit.agentRunId)
        expect(run.definitionId.startsWith(DOMAIN_DEFINITION_PREFIX)).toBe(true)
        const events = await readAgentEvents(api, audit.agentRunId)
        expect(events.some((event) => event.kind === 'proposal')).toBe(true)
        expect(toolNamesFromEvents(events)).toContain('image.inspect')
        if (run.definitionId === 'live2d.preparation.audit.model') sawVisual = true
      }
      expect(sawVisual).toBe(true)

      // 14. 在独立版本上用模型包导入完成交付，不经过 PSD2Live。
      await completePreparationViaAudit(api, seed, v2)
      let currentV2 = (await listVersions(api, seed.live2dProjectId)).find((version) => version.id === v2.id)!
      for (const stage of ['psd', 'rig'] as const) {
        currentV2 = await setVersionStage(api, currentV2.id, stage, currentV2.rowVersion)
      }
      expect(currentV2.stage).toBe('rig')
      await openLive2D(page, seed, v2.id, 'rig')
      await expect(page.getByTestId('rig-page')).toBeVisible({ timeout: 30_000 })

      await page.getByText('高级预览', { exact: true }).click()
      const importSection = page.getByTestId('external-model-import')
      await page.locator('input[aria-label="选择模型包"]').setInputFiles({
        name: 'malicious.zip',
        mimeType: 'application/zip',
        buffer: maliciousZip
      })
      const importButton = importSection.getByRole('button', { name: '导入模型包', exact: true })
      await expect(importButton).toBeEnabled({ timeout: 30_000 })
      await importButton.click()
      await expect(
        importSection.getByText(
          /模型文件包含缺失或越界的引用|MODEL_REFERENCE_INVALID|archive path|not contained/
        )
      ).toBeVisible({ timeout: 30_000 })
      expect(await listBuilds(api, v2.id)).toHaveLength(0)

      await page.locator('input[aria-label="选择模型包"]').setInputFiles({
        name: 'golden-model.zip',
        mimeType: 'application/zip',
        buffer: goldenZip
      })
      await expect(importButton).toBeEnabled({ timeout: 30_000 })
      const imported = await capturePost<{ buildId: string }>(page, '/model-imports', () =>
        importButton.click()
      )
      const externalBuild = await waitForBuild(api, v2.id, imported.buildId, 'validation_pending')
      expect(externalBuild.sourceKind).toBe('external_import')
      expect(externalBuild.bindingReadyPsdAssetId).toBeNull()
      expect((await listBuilds(api, v2.id)).every((build) => build.sourceKind === 'external_import')).toBe(
        true
      )

      await runProbesAndHandoff(page, api, seed.live2dProjectId, v2.id, imported.buildId)
      await expectVersionStage(api, seed.live2dProjectId, v2.id, 'handoff_ready')

      // 恶意归档没有任何构建，黄金包与 Binder 构建共享验收与交付语义。
      expect(await listBuilds(api, v2.id)).toHaveLength(1)
    } finally {
      if (studio !== null) await studio.close()
    }
  })
})

async function expectCompletedProposal(api: ApiClient, runId: string) {
  const run = await getAgentRun(api, runId)
  expect(run.status).toBe('completed')
  const output = run.output as Record<string, unknown> | null
  expect(output?.['kind']).toBe('proposal')
  return run
}
