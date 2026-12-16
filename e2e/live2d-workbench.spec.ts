import { test, expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Live2DEditRunDto } from '../packages/contracts/src/live2d/live2d'
import { ApiClient } from './helpers/api'
import { launchStudio, type StudioHandle } from './helpers/app'
import {
  assertDocument,
  assertGoldenModelEnvironment,
  buildLive2DTestPsd,
  getAgentRun,
  goldenModelParameterId,
  listAudits,
  listBuilds,
  listDocuments,
  listEditRuns,
  listLayerAgentRuns,
  listVersions,
  readAgentEvents,
  seedLive2DChain,
  toolNamesFromEvents,
  waitFor,
  waitForAgentRun,
  waitForBuild
} from './helpers/live2d'

const CORE_PATH = join(process.cwd(), 'apps/desktop/src/renderer/public/live2d/live2dcubismcore.min.js')

const DOMAIN_DEFINITION_PREFIX = 'live2d.'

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

async function runProbesAndHandoff(
  page: Page,
  api: ApiClient,
  projectId: string,
  versionId: string
): Promise<void> {
  const canvas = page.getByTestId('rig-canvas')
  await expect(canvas).toHaveAttribute('data-state', 'ready', { timeout: 90_000 })
  const experienceBar = page.getByTestId('rig-experience-bar')
  await expect(experienceBar).toBeVisible()
  const idle = experienceBar.getByRole('button', { name: /待机/ })
  await expect(idle).toBeEnabled({ timeout: 60_000 })
  await idle.click()

  const handoff = page.getByTestId('rig-complete-action')
  await expect(handoff).toBeEnabled({ timeout: 60_000 })
  await handoff.click()
  await waitFor(
    async () => (await listVersions(api, projectId)).find((entry) => entry.id === versionId) ?? null,
    (version) => version?.stage === 'handoff_ready',
    { label: `version ${versionId} reaching handoff_ready`, timeoutMs: 60_000 }
  )
  await expect(page.getByTestId('rig-page')).toHaveAttribute('data-state', 'delivered', {
    timeout: 30_000
  })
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

const DOMAIN_DEFINITIONS: Record<string, { definitionId: string; tool: string | null }> = {
  'live2d-board-prompt/1': {
    definitionId: 'live2d.preparation.board_prompt',
    tool: null
  },
  'live2d-board-generation/1': {
    definitionId: 'live2d.preparation.board_generate',
    tool: 'live2d.board.generate'
  },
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
    tool: 'orchestration.dispatch'
  },
  'live2d-rig-agent-proposal/1': {
    definitionId: 'live2d.rig.optimize',
    tool: 'orchestration.dispatch'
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

      // 2. 用当前角色板提示词链路生成候选并进入分层。
      const documents = await listDocuments(api, v1)
      const preparation = assertDocument(
        documents.find((document) => document.kind === 'preparation'),
        'preparation'
      )
      const promptInput = page.getByLabel('描述角色板', { exact: true })
      await promptInput.fill('全身正面，透明背景，双手和发饰完整可见')
      await page.getByRole('button', { name: '写提示词', exact: true }).click()
      await page.getByRole('button', { name: '查看提案', exact: true }).click({ timeout: 60_000 })
      const proposal = page.getByRole('dialog', { name: '提示词提案' })
      await expect(proposal).toBeVisible()
      await proposal.getByRole('button', { name: '应用全部', exact: true }).click()

      await page.getByRole('button', { name: '生成角色板', exact: true }).click()
      const generation = page.getByRole('dialog', { name: '生成角色板' })
      await expect(generation).toBeVisible()
      await generation.getByRole('button', { name: '开始生成', exact: true }).click()
      await page.getByRole('button', { name: '接受角色板', exact: true }).click({ timeout: 120_000 })
      const acceptedPreparation = await waitFor(
        async () => (await listDocuments(api, v1)).find((document) => document.id === preparation.id) ?? null,
        (document) =>
          typeof document?.state['boardArtAssetId'] === 'string' &&
          typeof document.state['boardPromptHash'] === 'string',
        { label: 'board candidate acceptance', timeoutMs: 60_000 }
      )
      expect(acceptedPreparation?.state['boardArtAssetId']).toBeTruthy()

      const enterLayers = page.getByRole('button', { name: '进入分层', exact: true })
      await expect(enterLayers).toBeEnabled({ timeout: 30_000 })
      await enterLayers.click()
      await expectVersionStage(api, seed.live2dProjectId, v1, 'layers')

      // 5. 导入固定 PSD：直接写入图层文档并自动进入修层页。
      await page.getByTestId('live2d-stage-layers').click()
      await expect(page.getByTestId('layer-page')).toBeVisible({ timeout: 30_000 })
      await page.locator('input[aria-label="选择 PSD 文件"]').setInputFiles({
        name: 'integration.psd',
        mimeType: 'image/vnd.adobe.photoshop',
        buffer: psd.bytes
      })
      await page.getByRole('button', { name: '上传并解析 PSD', exact: true }).click()
      await expect(page.getByTestId('psd-page')).toBeVisible({ timeout: 120_000 })
      await expect(page.getByTestId('psd-page')).toHaveAttribute('data-state', /clean|dirty/)
      await expectVersionStage(api, seed.live2dProjectId, v1, 'psd')

      const layerDocument = assertDocument(
        (await listDocuments(api, v1)).find((document) => document.kind === 'layers'),
        'layers'
      )

      // 6. 魔棒建立选区、重命名图层并撤销。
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
      await page.getByRole('button', { name: '撤销一步', exact: true }).click()
      await expect(page.getByLabel('重命名图层 face', { exact: true })).toBeVisible({ timeout: 30_000 })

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
        .getByRole('button', { name: '拒绝改动', exact: true })
        .click()
      await page
        .locator(`[data-testid="layer-candidate-${secondLayerEdit.id}"]`)
        .getByRole('button', { name: '接受改动', exact: true })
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
        .getByRole('button', { name: '接受改动', exact: true })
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
      await runProbesAndHandoff(page, api, seed.live2dProjectId, v1)
      await expectVersionStage(api, seed.live2dProjectId, v1, 'handoff_ready')

      const v1Hashes = await documentHashes(api, v1)

      // 10. 切换来源立绘：先取消，再确认创建新版本。
      await page.getByTestId('live2d-topbar-overflow').click()
      await page.getByRole('menuitem', { name: /切换来源立绘/ }).click()
      const switchDialog = page.getByTestId('source-switch-dialog')
      await expect(switchDialog).toBeVisible()
      await page.getByRole('button', { name: '取消', exact: true }).click()
      await expect(switchDialog).toBeHidden()
      expect((await listVersions(api, seed.live2dProjectId)).length).toBe(1)

      await page.getByTestId('live2d-topbar-overflow').click()
      await page.getByRole('menuitem', { name: /切换来源立绘/ }).click()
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
      await page.getByRole('menuitem', { name: /版本历史/ }).click()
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
        'live2d.board.generate',
        'layers.import_psd',
        'orchestration.dispatch'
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
        if (domain.tool !== null) expect(tools).toContain(domain.tool)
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
