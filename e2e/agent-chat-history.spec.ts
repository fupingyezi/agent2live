import { test, expect, type Page } from '@playwright/test'
import { ApiClient } from './helpers/api'
import { launchStudio, type StudioHandle } from './helpers/app'
import {
  buildLive2DTestPsd,
  importPsd,
  listDocuments,
  seedLive2DChain,
  waitFor,
  waitForAgentRun
} from './helpers/live2d'

interface SessionMessageDto {
  id: string
  role: string
  source?: string
  text: string
}

interface SessionDto {
  messages: SessionMessageDto[]
}

interface LayerAgentStartDto {
  agentRunId: string
  sessionId: string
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

async function openPsdStage(
  page: Page,
  seed: { characterId: string; live2dProjectId: string },
  versionId: string
): Promise<void> {
  await page.evaluate(
    ({ characterId, projectId, version }) => {
      window.location.hash = `#/characters/${encodeURIComponent(characterId)}/live2d?project=${encodeURIComponent(
        projectId
      )}&version=${encodeURIComponent(version)}&stage=psd`
    },
    { characterId: seed.characterId, projectId: seed.live2dProjectId, version: versionId }
  )
  await expect(page.getByTestId('psd-page')).toBeVisible({ timeout: 30_000 })
}

async function seedLayerWorkspace(api: ApiClient): Promise<{
  seed: Awaited<ReturnType<typeof seedLive2DChain>>
  versionId: string
}> {
  const seed = await seedLive2DChain(api)
  const imported = await importPsd(api, seed.firstVersionId, buildLive2DTestPsd())
  await waitForAgentRun(api, imported.agentRunId, ['completed'])
  await waitFor(
    async () => listDocuments(api, seed.firstVersionId),
    (documents) => documents.some((document) => document.kind === 'layers'),
    { label: 'layers document after psd import', timeoutMs: 60_000 }
  )
  return { seed, versionId: seed.firstVersionId }
}

async function selectBodyLayer(page: Page): Promise<void> {
  const body = page.getByRole('button', { name: '选择图层 body', exact: true })
  if ((await body.count()) === 0) {
    await page.getByRole('button', { name: '选择图层 face', exact: true }).click()
    return
  }
  await body.click()
}

async function readSession(api: ApiClient, sessionId: string): Promise<SessionDto> {
  return (await api.json<SessionDto>('GET', `/api/v1/agent-sessions/${encodeURIComponent(sessionId)}`)).body
}

test.describe('Agent chat history projection', () => {
  test.setTimeout(240_000)

  test('keeps two identical messages distinct and survives reload', async () => {
    let studio: StudioHandle | null = null
    try {
      studio = await launchStudio('agent2live-agent-history-dedupe-', {
        env: { AGENT2LIVE_MOCK_DELAY_MS: '0' }
      })
      const page = studio.page
      page.setDefaultTimeout(20_000)
      const api = new ApiClient(studio.endpoint)
      const { seed, versionId } = await seedLayerWorkspace(api)
      await openPsdStage(page, seed, versionId)
      await selectBodyLayer(page)

      const intent = '把身体图层重命名为历史去重测试'
      const input = page.getByLabel('优化意图', { exact: true })
      const start = page.getByRole('button', { name: '开始 AI 优化', exact: true })
      await input.fill(intent)
      await expect(start).toBeEnabled({ timeout: 30_000 })
      const first = await capturePost<LayerAgentStartDto>(page, '/layer-agent-runs', () => start.click())
      await waitForAgentRun(api, first.agentRunId, ['completed'])

      await expect(page.getByText(intent, { exact: true })).toHaveCount(1, { timeout: 30_000 })
      await input.fill(intent)
      await expect(start).toBeEnabled({ timeout: 30_000 })
      const second = await capturePost<LayerAgentStartDto>(page, '/layer-agent-runs', () => start.click())
      expect(second.sessionId).toBe(first.sessionId)
      await waitForAgentRun(api, second.agentRunId, ['completed'])

      const session = await waitFor(
        () => readSession(api, first.sessionId),
        (value) =>
          value.messages.filter((message) => message.role === 'assistant' && message.text.length > 0)
            .length >= 2,
        { label: 'two persisted assistant replies', timeoutMs: 60_000 }
      )
      const users = session.messages.filter(
        (message) => message.role === 'user' && message.source === 'input'
      )
      expect(users.map((message) => message.text)).toEqual([intent, intent])
      expect(new Set(users.map((message) => message.id)).size).toBe(2)

      await expect(page.getByText(intent, { exact: true })).toHaveCount(2, { timeout: 30_000 })
      await page.reload()
      await expect(page.getByTestId('psd-page')).toBeVisible({ timeout: 30_000 })
      await page.getByLabel('历史').click()
      await page.getByRole('button', { name: intent, exact: true }).click()
      await expect(page.getByText(intent, { exact: true })).toHaveCount(2, { timeout: 30_000 })
    } finally {
      await studio?.close()
    }
  })

  test('aborts the old run subscription when switching sessions mid-run', async () => {
    let studio: StudioHandle | null = null
    try {
      studio = await launchStudio('agent2live-agent-history-switch-', {
        env: { AGENT2LIVE_MOCK_DELAY_MS: '1200' }
      })
      const page = studio.page
      page.setDefaultTimeout(20_000)
      const api = new ApiClient(studio.endpoint)
      const { seed, versionId } = await seedLayerWorkspace(api)
      await openPsdStage(page, seed, versionId)
      await selectBodyLayer(page)

      const intent = '运行中切换会话测试'
      const input = page.getByLabel('优化意图', { exact: true })
      const start = page.getByRole('button', { name: '开始 AI 优化', exact: true })
      await input.fill(intent)
      await expect(start).toBeEnabled({ timeout: 30_000 })
      const started = await capturePost<LayerAgentStartDto>(page, '/layer-agent-runs', () => start.click())
      await page.getByLabel('新对话').click()
      await waitForAgentRun(api, started.agentRunId, ['completed'])
      const session = await waitFor(
        () => readSession(api, started.sessionId),
        (value) => value.messages.some((message) => message.role === 'assistant' && message.text.length > 0),
        { label: 'assistant reply persisted for switched session', timeoutMs: 60_000 }
      )
      expect(session.messages.some((message) => message.role === 'user' && message.text === intent)).toBe(
        true
      )
      await expect(page.getByText(intent, { exact: true })).toHaveCount(0)
      await page.getByLabel('历史').click()
      await expect(page.locator('[data-chat-history-row][aria-current="page"]')).toContainText('新对话')
    } finally {
      await studio?.close()
    }
  })
})
