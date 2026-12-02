import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { ApiClient } from './helpers/api'
import { launchStudio } from './helpers/app'
import { resizeToBaseline } from './helpers/axe'
import { goldenPromptState, makePng } from './helpers/seed'
import { studioPage } from './support/windows'

type StudioPage = Awaited<ReturnType<typeof studioPage>>

async function expectSharedNavigation(studio: StudioPage): Promise<void> {
  const nav = studio.getByRole('navigation', { name: '主导航' })
  await expect(nav).toHaveCSS('width', '64px')

  const brand = studio.getByTestId('studio-nav-brand')
  await expect(brand).toHaveCSS('width', '32px')
  await expect(brand).toHaveCSS('height', '32px')
  expect(await brand.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

  const items = nav.getByRole('button')
  await expect(items).toHaveCount(5)
  for (const name of ['角色', '桌宠', 'Agent', '模型库', '设置']) {
    const item = studio.getByRole('button', { name, exact: true })
    await expect(item).toHaveCSS('width', '50px')
    await expect(item).toHaveCSS('height', '50px')
  }
  await expect(studio.getByRole('button', { name: '桌宠', exact: true })).toBeDisabled()
  await expect(studio.getByRole('button', { name: 'Agent', exact: true })).toBeDisabled()
  await expect(studio.getByRole('button', { name: '模型库', exact: true })).toBeDisabled()

  const icons = studio.getByTestId('studio-nav-icons').locator('svg')
  await expect(icons).toHaveCount(5)
  for (const icon of await icons.all()) {
    await expect(icon).toHaveCSS('width', '24px')
    await expect(icon).toHaveCSS('height', '24px')
  }
}

test('creates a character and art project, streams events, and survives reload', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent2live-studio-shell-'))
  const app = await electron.launch({
    args: ['apps/desktop/out/main/index.js'],
    env: { ...process.env, AGENT2LIVE_DATA_DIR: dataDir, AGENT2LIVE_E2E: '1' }
  })

  try {
    const studio = await studioPage(app)
    await expect(studio.locator('[data-testid="studio-ready"]')).toBeVisible()
    await expect(studio.locator('[data-testid="studio-global-status"]')).toContainText('实时已连接', {
      timeout: 20_000
    })
    await expect(
      studio.locator('[data-testid="studio-global-status"]').locator('[data-state="success"]')
    ).toHaveCount(1)
    await expect(studio.locator('[data-testid="studio-breadcrumb"]')).toContainText('角色')
    await expect(studio.getByTestId('studio-page-topbar')).toHaveCount(1)
    await expect(studio.getByTestId('studio-page-topbar')).toHaveCSS('height', '56px')
    const overviewSearch = studio.getByRole('search').locator('[data-control-shell]')
    await expect(overviewSearch).toHaveCSS('background-color', 'rgb(244, 247, 245)')
    await expect(overviewSearch).toHaveCSS('box-shadow', 'none')
    await expectSharedNavigation(studio)
    const characterNav = studio.getByRole('button', { name: '角色', exact: true })
    await expect(characterNav).toHaveAttribute('aria-current', 'page')
    await expect(characterNav).toHaveCSS('background-color', 'rgb(239, 250, 247)')

    const providerNav = studio.getByRole('button', { name: '设置', exact: true })
    await providerNav.focus()
    await expect(providerNav).toBeFocused()
    await providerNav.press('Enter')
    await expect(studio.getByRole('heading', { name: '模型供应商', level: 1 })).toBeVisible()
    await expect(providerNav).toHaveAttribute('aria-current', 'page')
    await expect(providerNav).toHaveCSS('background-color', 'rgb(239, 250, 247)')
    await expect(studio.getByTestId('studio-page-topbar')).toHaveCount(0)
    await studio.getByRole('button', { name: '角色', exact: true }).click()

    const accent = await studio.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--a2l-color-accent').trim()
    )
    expect(accent).toBe('#1f826f')

    await studio.getByRole('link', { name: '新建角色', exact: true }).click()
    await expect(studio.getByRole('heading', { name: '新建角色', level: 1 })).toBeVisible()
    await expect(studio.getByTestId('studio-page-topbar')).toHaveCount(0)
    await studio.getByLabel('角色名称').fill('凛')
    await studio.getByLabel('角色简介').fill('黑发、冷静、带一点疏离感的年轻剑士。')
    await studio.getByRole('button', { name: '创建并生成' }).click()

    await expect(studio.locator('[data-testid="character-created"]')).toBeVisible({
      timeout: 30_000
    })
    await studio.getByTestId('open-art-workbench').click()
    await expect(studio.locator('[data-testid="art-workbench"]')).toBeVisible({ timeout: 30_000 })
    await expect(studio.getByTestId('wb3-topbar')).toContainText('提示词工作台')
    await expect(studio.locator('[data-testid="wb3-prompt-editor"]')).toBeVisible({
      timeout: 20_000
    })
    await expect(studio.getByTestId('wb3-topbar')).toBeVisible()
    await expect(studio.getByTestId('wb3-topbar')).toHaveCSS('height', '60px')
    await expect(studio.getByTestId('wb3-topbar')).toContainText('提示词工作台')
    await expect.poll(() => studio.url()).toContain('project=artp_')
    const projectUrl = studio.url()

    await studio.reload()
    await expect(studio.locator('[data-testid="studio-ready"]')).toBeVisible()
    await expect(studio.locator('[data-testid="studio-global-status"]')).toContainText('实时已连接', {
      timeout: 20_000
    })
    await expect(studio.locator('[data-testid="art-workbench"]')).toBeVisible()
    expect(studio.url()).toBe(projectUrl)

    const characterId = decodeURIComponent(
      new URL(projectUrl).hash.replace(/^#/, '').split('/').filter(Boolean)[1] ?? ''
    )
    await studio.evaluate((id) => {
      window.location.hash = `#/characters/${encodeURIComponent(id)}`
    }, characterId)
    const projectCard = studio.locator('[data-testid="project-card"]').filter({ hasText: '默认造型' })
    await expect(projectCard.locator('[data-testid="art-progress"]')).toHaveAttribute('data-percent', '50')
    await expect(projectCard.getByRole('link', { name: '打开工作台', exact: true })).toBeVisible()
    await expect(projectCard.getByRole('link', { name: 'Live2D', exact: true })).toBeVisible()
    await expect(studio.locator('[data-testid="backup-panel"]')).toBeVisible()
    await expect(studio.locator('[data-testid="backup-empty"]')).toBeVisible()
    await expect(studio.getByTestId('open-art-workbench')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('initializes a character from reference images', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent2live-studio-references-'))
  const uploadDir = mkdtempSync(join(tmpdir(), 'agent2live-studio-references-upload-'))
  const first = join(uploadDir, 'identity.png')
  const second = join(uploadDir, 'style.png')
  const third = join(uploadDir, 'outfit.png')
  await sharp({
    create: {
      width: 256,
      height: 384,
      channels: 4,
      background: { r: 196, g: 154, b: 168, alpha: 1 }
    }
  })
    .png()
    .toFile(first)
  await sharp({
    create: {
      width: 256,
      height: 384,
      channels: 4,
      background: { r: 92, g: 144, b: 130, alpha: 1 }
    }
  })
    .png()
    .toFile(second)
  await sharp({
    create: {
      width: 256,
      height: 384,
      channels: 4,
      background: { r: 136, g: 116, b: 158, alpha: 1 }
    }
  })
    .png()
    .toFile(third)

  const app = await electron.launch({
    args: ['apps/desktop/out/main/index.js'],
    env: { ...process.env, AGENT2LIVE_DATA_DIR: dataDir, AGENT2LIVE_E2E: '1' }
  })

  try {
    const studio = await studioPage(app)
    await expect(studio.locator('[data-testid="studio-ready"]')).toBeVisible()
    await resizeToBaseline(app, studio)
    await studio.getByRole('link', { name: '新建角色', exact: true }).click()
    await studio.getByLabel('角色名称').fill('霜')
    await studio.getByLabel('角色简介').fill('银白长发、绿色眼睛，安静但会主动替人遮雨的剑士。')
    await studio.getByLabel('上传参考图').setInputFiles([first, second, third])

    const cards = studio.locator('[data-testid="character-reference-card"]')
    await expect(cards).toHaveCount(3)

    const styleCard = studio.locator('[data-testid="character-reference-card"][data-file-name="style.png"]')
    const hoverActions = styleCard.getByTestId('reference-hover-actions')
    await expect(hoverActions).toHaveCSS('opacity', '0')
    await styleCard.getByRole('button', { name: '编辑' }).focus()
    await expect(hoverActions).toHaveCSS('opacity', '1')
    await expect(styleCard.getByRole('button', { name: '预览', exact: true })).toBeVisible()
    await expect(styleCard.getByRole('button', { name: '编辑', exact: true })).toBeVisible()
    await styleCard.getByRole('button', { name: '编辑', exact: true }).click()

    let editor = studio.getByRole('dialog', { name: '参考图' })
    await expect(editor).toBeVisible()
    await expect(editor.locator('[data-testid="studio-page-topbar"]')).toHaveAttribute('data-tone', 'editor')
    await expect(editor.getByRole('heading', { name: '参考图设置' })).toBeVisible()
    await expect(editor.getByRole('button', { name: '裁切' })).toBeDisabled()
    await expect(editor.getByRole('button', { name: '去背景' })).toBeDisabled()
    const editorImage = editor.getByRole('img', { name: 'style.png' })
    await expect
      .poll(() => editorImage.evaluate((image) => (image as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0)
    await expect(editor).toContainText('256 × 384')

    await editor.getByRole('button', { name: '服装', exact: true }).click()
    await editor.getByRole('button', { name: '严格照做', exact: true }).click()
    await editor.getByLabel('备注').fill('只参考袖口轮廓')
    await editor.getByRole('button', { name: '取消', exact: true }).click()
    await expect(editor).toHaveCount(0)
    await expect(styleCard).toHaveAttribute('data-role', 'other')
    await expect(styleCard).toHaveAttribute('data-strength', 'balanced')

    await styleCard.getByRole('button', { name: '编辑', exact: true }).click()
    editor = studio.getByRole('dialog', { name: '参考图' })
    await expect(editor.getByRole('button', { name: '服装', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    await expect(editor.getByRole('button', { name: '主要参考', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await expect(editor.getByLabel('备注')).toHaveValue('')

    await editor.getByRole('button', { name: '服装', exact: true }).click()
    await editor.getByRole('button', { name: '严格照做', exact: true }).click()
    await editor.getByLabel('备注').fill('只参考袖口轮廓')
    await editor.getByRole('button', { name: '完成', exact: true }).click()
    await expect(editor).toHaveCount(0)

    await expect(styleCard).toHaveAttribute('data-file-name', 'style.png')
    await expect(styleCard).toHaveAttribute('data-role', 'outfit_reference')
    await expect(styleCard).toHaveAttribute('data-strength', 'strict')
    await expect(styleCard).toContainText('服装')

    await styleCard.getByRole('button', { name: /移除参考图/ }).click()
    await expect(cards).toHaveCount(2)
    await expect(cards.nth(0)).toHaveAttribute('data-file-name', 'identity.png')

    await studio.getByRole('button', { name: '创建并生成', exact: true }).click()

    await expect(studio.locator('[data-testid="character-created"]')).toBeVisible({
      timeout: 30_000
    })
    await studio.getByTestId('open-art-workbench').click()
    await expect(studio.locator('[data-testid="art-workbench"]')).toBeVisible({ timeout: 30_000 })
    await expect(studio.locator('[data-testid="wb3-prompt-editor"]')).toBeVisible({ timeout: 20_000 })
    await expect(studio.locator('[data-testid="wb3-reference-thumb"]')).toHaveCount(2)
    await expect(studio.locator('[data-testid="wb3-reference-thumb"]').first()).toContainText('身份')
    await expect(studio.locator('[data-testid="wb3-reference-thumb"]').nth(1)).toContainText('参考')
  } finally {
    await app.close()
  }
})

test('restores the character overview from projects and active art versions', async () => {
  test.setTimeout(120_000)
  const studio = await launchStudio('agent2live-overview-')

  try {
    const api = new ApiClient(studio.endpoint)
    const withoutProject = await api.createCharacter('灯', '还没有美术项目的角色。')
    const awaitingArt = await api.createCharacter('砚', '已经有项目，但还没有立绘。')
    await api.createProject(awaitingArt.id, '默认造型', '等待首张立绘。')
    const featured = await api.createCharacter('霜', '银白长发、绿色眼睛，安静但会主动替人遮雨的剑士。')
    const featuredProject = await api.createProject(featured.id, '默认造型', '已有一张主参考图。')

    const referenceBytes = await makePng(320, 480, '#d8ebe2')
    const input = await api.uploadPromptInput(featuredProject.id, referenceBytes, {
      filename: 'overview-reference.png'
    })
    const referenceAssetId = input.submission.materials[0]!.assetId
    const draft = await api.savePromptDraft(
      featuredProject.id,
      input.draft.id,
      goldenPromptState(referenceAssetId),
      input.draft.rowVersion
    )
    const committed = await api.commitPromptDraft(featuredProject.id, draft.id, draft.rowVersion)
    const artAsset = await api.uploadAsset(
      await makePng(512, 768, '#b8d7cc'),
      'image/png',
      'overview-art.png'
    )
    const artwork = await api.createManualArtVersion({
      projectId: featuredProject.id,
      assetId: artAsset.id,
      promptVersionId: committed.version.id,
      expectedProjectRowVersion: committed.artProject.rowVersion
    })
    expect(artwork.artProject.activeVersionId).toBe(artwork.artVersion.id)

    await studio.page.reload()
    await expect(studio.page.locator('[data-testid="studio-ready"]')).toBeVisible()
    const hero = studio.page.locator('[data-testid="character-overview-hero"]')
    await expect(hero).toHaveAttribute('data-character-id', featured.id)
    await expect(hero).toContainText(featured.title)

    const cards = studio.page.locator('[data-testid="character-card"]')
    await expect(cards).toHaveCount(3)
    await expect(cards.nth(0)).toHaveAttribute('data-character-id', featured.id)
    await expect(cards.nth(1)).toHaveAttribute('data-character-id', awaitingArt.id)
    await expect(cards.nth(2)).toHaveAttribute('data-character-id', withoutProject.id)

    const featuredCard = studio.page.locator(
      `[data-testid="character-card"][data-character-id="${featured.id}"]`
    )
    const featuredImage = featuredCard.locator('img')
    await expect(featuredImage).toHaveAttribute('data-asset-id', artAsset.id)
    await expect
      .poll(() => featuredImage.evaluate((image) => (image as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0)

    const awaitingCard = studio.page.locator(
      `[data-testid="character-card"][data-character-id="${awaitingArt.id}"]`
    )
    await expect(awaitingCard).toContainText('还没有立绘')
    await expect(awaitingCard).toContainText('「这里还空着呀。」写一句话试试。')
    const awaitingEmptyArt = awaitingCard.getByRole('img', { name: '等待立绘的看板娘' })
    await expect(awaitingEmptyArt).toBeVisible()
    await expect
      .poll(() => awaitingEmptyArt.evaluate((image) => (image as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0)
    const withoutProjectCard = studio.page.locator(
      `[data-testid="character-card"][data-character-id="${withoutProject.id}"]`
    )
    await expect(withoutProjectCard).toContainText('尚未开始')
    await expect(withoutProjectCard).toContainText('从一句话开始，不用先准备素材')
    const withoutProjectEmptyArt = withoutProjectCard.getByRole('img', {
      name: '等待立绘的看板娘'
    })
    await expect(withoutProjectEmptyArt).toBeVisible()
    await expect
      .poll(() => withoutProjectEmptyArt.evaluate((image) => (image as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0)

    for (const character of [withoutProject, featured, awaitingArt]) {
      await expect(studio.page.getByRole('button', { name: `删除角色 ${character.title}` })).toBeEnabled()
    }

    await studio.page.getByRole('button', { name: `删除角色 ${featured.title}` }).click()
    const deleteDialog = studio.page.getByRole('dialog', { name: '删除角色？' })
    await expect(deleteDialog).toBeVisible()
    await expect(deleteDialog).toContainText(`「${featured.title}」`)
    await expect(deleteDialog).toContainText('美术项目')
    await deleteDialog.getByRole('button', { name: '删除', exact: true }).click()
    await expect(cards).toHaveCount(2)
    await expect(
      studio.page.locator(`[data-testid="character-card"][data-character-id="${featured.id}"]`)
    ).toHaveCount(0)
    await expect(hero).toHaveAttribute('data-character-id', awaitingArt.id)
    await expect(api.getProject(featuredProject.id)).rejects.toMatchObject({
      status: 410,
      problem: { error: { code: 'RESOURCE_DELETED', details: { resource: 'artProject' } } }
    })
    await expect(api.getCharacter(featured.id)).rejects.toMatchObject({
      status: 410,
      problem: { error: { code: 'RESOURCE_DELETED', details: { resource: 'character' } } }
    })
  } finally {
    await studio.close()
  }
})

test('creates a default art project and prompt draft from text-only setup', async () => {
  test.setTimeout(120_000)
  const studio = await launchStudio('agent2live-text-bootstrap-')

  try {
    await studio.page.getByRole('link', { name: '新建角色', exact: true }).click()
    await studio.page.getByLabel('角色名称').fill('霁')
    await studio.page
      .getByLabel('角色简介')
      .fill('住在旧城钟楼里的年轻抄写员，说话轻，习惯把重要的事写进页边。')
    await studio.page.getByLabel('补充说明').fill('围巾始终可见，画面保持低饱和。')
    await studio.page.reload()
    await expect(studio.page.getByLabel('角色名称')).toHaveValue('霁')
    await expect(studio.page.getByLabel('角色简介')).toHaveValue(
      '住在旧城钟楼里的年轻抄写员，说话轻，习惯把重要的事写进页边。'
    )
    await expect(studio.page.getByRole('button', { name: '创建并生成' })).toBeVisible()
    await studio.page.getByRole('button', { name: '创建并生成' }).click()

    await expect(studio.page.locator('[data-testid="character-created"]')).toBeVisible({
      timeout: 30_000
    })
    await expect(studio.page.locator('[data-testid="text-warning"]')).toContainText(
      '没有配置 DeepSeek 文本模型'
    )
    await expect(studio.page.locator('[data-testid="ai-warning"]')).toHaveCount(0)
    await studio.page.getByTestId('open-art-workbench').click()
    await expect(studio.page.locator('[data-testid="art-workbench"]')).toBeVisible({
      timeout: 30_000
    })
    await expect.poll(() => studio.page.url()).toContain('/art?project=artp_')
    await expect(studio.page.locator('[data-testid="wb3-prompt-editor"]')).toBeVisible({
      timeout: 20_000
    })
    await expect(studio.page.locator('[data-testid="wb3-prompt-editor"]')).toContainText('霁')
    await expect(studio.page.getByText('新建美术项目', { exact: true })).toHaveCount(0)
    await expect.poll(() => studio.page.url()).toContain('textWarning=no-text-provider')

    await studio.page.getByTestId('wb3-open-references').click()
    const referenceGallery = studio.page.getByRole('dialog', { name: '参考图' })
    await expect(referenceGallery).toBeVisible()
    await expect(referenceGallery.locator('[data-testid="prompt-reference-editor"]')).toBeVisible()
  } finally {
    await studio.close()
  }
})

test('optimizes creation prompts before starting reference reverse', async () => {
  test.setTimeout(120_000)
  const studio = await launchStudio('agent2live-optimize-bootstrap-')

  try {
    const textProvider = {
      id: 'conn_deepseek_e2e',
      label: 'DeepSeek',
      kind: 'chat',
      adapter: 'mock',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      enabled: true,
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 0, maxPromptChars: 20_000, supportsVision: false }
      },
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          kind: 'chat',
          adapter: 'openai-compatible',
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            chat: { maxImages: 0, maxPromptChars: 20_000, supportsVision: false }
          }
        }
      ],
      hasSecret: true,
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
      rowVersion: 1
    }
    const visionProvider = {
      ...textProvider,
      id: 'conn_zhipu_e2e',
      label: '智谱',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-5.3-flash',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 6, maxPromptChars: 20_000, supportsVision: true }
      },
      models: [
        {
          id: 'glm-5.3-flash',
          name: 'GLM-5.3 Flash',
          kind: 'chat',
          adapter: 'openai-compatible',
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            chat: { maxImages: 6, maxPromptChars: 20_000, supportsVision: true }
          }
        }
      ]
    }
    let submittedState: (Record<string, unknown> & { blocks: Array<Record<string, unknown>> }) | null = null

    await studio.page.route('**/api/v1/providers', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue()
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [textProvider, visionProvider] })
      })
    })
    await studio.page.route('**/api/v1/art-projects/*/prompt-drafts/*/sync', async (route) => {
      const body = route.request().postDataJSON() as {
        state: Record<string, unknown> & {
          blocks: Array<Record<string, unknown>>
        }
      }
      submittedState = body.state
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ jobId: 'job_sync_e2e' })
      })
    })
    await studio.page.route('**/api/v1/jobs/job_sync_e2e', async (route) => {
      expect(submittedState).not.toBeNull()
      const source = submittedState!.blocks[0]!
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'job_sync_e2e',
          type: 'prompt.sync',
          status: 'succeeded',
          attempts: 1,
          maxAttempts: 2,
          progress: 100,
          errorCode: null,
          result: {
            state: {
              ...submittedState,
              fullPrompt: '钟楼抄写员霁，轻声道白，低饱和画面，围巾始终可见。',
              blocks: [
                ...submittedState!.blocks,
                {
                  ...source,
                  id: 'ai.optimized.style',
                  label: '优化画面',
                  text: '低饱和画面，围巾始终可见',
                  locked: false,
                  source: 'ai-suggestion',
                  requirementRefs: [],
                  materialRefs: [],
                  evidence: []
                }
              ]
            },
            conflicts: [],
            warnings: []
          },
          cancelRequested: false,
          createdAt: '2026-11-16T00:00:00.000Z',
          updatedAt: '2026-11-16T00:00:00.000Z'
        })
      })
    })
    await studio.page.route('**/api/v1/art-projects/*/prompt-reverse', async (route) => {
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          jobId: 'job_reverse_e2e',
          baseDraftRevision: 1,
          baseDraftRowVersion: 2
        })
      })
    })

    await studio.page.getByRole('link', { name: '新建角色', exact: true }).click()
    await studio.page.getByLabel('角色名称').fill('霁')
    await studio.page
      .getByLabel('角色简介')
      .fill('住在旧城钟楼里的年轻抄写员，说话轻，习惯把重要的事写进页边。')
    await studio.page.getByLabel('补充说明').fill('围巾始终可见，画面保持低饱和。')
    await studio.page.getByLabel('上传参考图').setInputFiles({
      name: 'jii.png',
      mimeType: 'image/png',
      buffer: await makePng()
    })
    await expect(studio.page.locator('[data-testid="character-reference-card"]')).toHaveCount(1)
    await studio.page.getByRole('button', { name: '创建并生成' }).click()

    await expect(studio.page.locator('[data-testid="character-created"]')).toBeVisible({
      timeout: 30_000
    })
    const routeQuery = new URLSearchParams(new URL(studio.page.url()).hash.split('?')[1] ?? '')
    const projectId = routeQuery.get('project')
    expect(projectId).toMatch(/^artp_/)
    const workspace = await new ApiClient(studio.endpoint).json<{
      latestSubmission: { materials: Array<{ role: string }> }
      activeDraft: {
        state: {
          fullPrompt: string
          blocks: Array<{ id: string; text: string }>
        }
      }
    }>('GET', `/api/v1/art-projects/${projectId}/prompt`)
    expect(workspace.body.latestSubmission.materials).toHaveLength(1)
    expect(routeQuery.get('textWarning')).toBeNull()
    expect(routeQuery.get('aiWarning')).toBeNull()
    expect(routeQuery.get('aiKind')).toBe('reverse')
    expect(routeQuery.get('aiJob')).toBe('job_reverse_e2e')

    expect(workspace.body.activeDraft.state.fullPrompt).toBe(
      '钟楼抄写员霁，轻声道白，低饱和画面，围巾始终可见。'
    )
    expect(
      workspace.body.activeDraft.state.blocks.find((block) => block.id === 'ai.optimized.style')?.text
    ).toContain('低饱和画面')
  } finally {
    await studio.close()
  }
})

test('recovers when prompt input submission fails after project creation', async () => {
  test.setTimeout(120_000)
  const studio = await launchStudio('agent2live-bootstrap-recovery-')

  try {
    await studio.page.route('**/api/v1/art-projects/*/prompt-inputs', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          type: 'about:blank',
          title: '模拟输入提交失败',
          status: 503,
          code: 'TEST_BOOTSTRAP_FAILED'
        })
      })
    })

    await studio.page.getByRole('link', { name: '新建角色', exact: true }).click()
    await studio.page.getByLabel('角色名称').fill('岚')
    await studio.page.getByLabel('角色简介').fill('用于验证创建失败后的恢复入口。')
    await studio.page.getByRole('button', { name: '创建并生成' }).click()

    await expect(studio.page.getByRole('alert')).toContainText('HTTP 503')
    await expect(studio.page.getByRole('link', { name: '进入角色卡片' })).toBeVisible()
    await expect(studio.page.getByRole('link', { name: '打开默认造型' })).toBeVisible()
    await expect(studio.page.getByRole('button', { name: '重新提交输入' })).toBeVisible()

    await studio.page.unroute('**/api/v1/art-projects/*/prompt-inputs')
    await studio.page.getByRole('button', { name: '重新提交输入' }).click()
    await expect(studio.page.locator('[data-testid="character-created"]')).toBeVisible({
      timeout: 30_000
    })
    await studio.page.getByTestId('open-art-workbench').click()
    await expect(studio.page.locator('[data-testid="art-workbench"]')).toBeVisible({
      timeout: 30_000
    })
    await expect(studio.page.locator('[data-testid="wb3-prompt-editor"]')).toBeVisible({
      timeout: 20_000
    })
  } finally {
    await studio.close()
  }
})

test('hands off from creation confirmation to the just-created character card', async () => {
  test.setTimeout(120_000)
  const studio = await launchStudio('agent2live-created-handoff-')

  try {
    await studio.page.getByRole('link', { name: '新建角色', exact: true }).click()
    await studio.page.getByLabel('角色名称').fill('澜')
    await studio.page.getByLabel('角色简介').fill('在海边灯塔守夜的年轻记录员。')
    await studio.page.getByLabel('补充说明').fill('外套口袋里的蓝色笔记本始终可见。')
    await studio.page.getByLabel('上传参考图').setInputFiles([
      {
        name: 'identity.png',
        mimeType: 'image/png',
        buffer: await makePng(240, 320, '#9ec9bb')
      },
      {
        name: 'style.png',
        mimeType: 'image/png',
        buffer: await makePng(240, 320, '#a9bfda')
      }
    ])
    await studio.page.getByRole('button', { name: '创建并生成' }).click()

    await expect(studio.page.locator('[data-testid="character-created"]')).toBeVisible({
      timeout: 30_000
    })
    await expect.poll(() => studio.page.url()).toContain('/created?project=artp_')
    await expect(studio.page.locator('[data-testid="studio-page-topbar"]')).toHaveAttribute(
      'data-tone',
      'completion'
    )
    await expect(studio.page.locator('[data-testid="studio-page-topbar"]')).toContainText('角色新建完成')
    await expect(studio.page.locator('[data-testid="studio-page-topbar"]')).toContainText('版本 v1 已创建')
    await expect(studio.page.locator('[data-testid="character-created-summary"]')).toContainText('澜')
    await expect(
      studio.page.locator('[data-testid="character-created-references"] [data-testid="created-reference"]')
    ).toHaveCount(2)
    await expect(studio.page.locator('[data-testid="character-created-references"]')).toContainText(
      '身份参考'
    )
    await expect(studio.page.locator('[data-testid="character-created-references"]')).toContainText(
      '补充参考'
    )
    await expect(studio.page.locator('[data-testid="character-created-prompt"]')).toContainText(
      '海边灯塔守夜的年轻记录员'
    )

    await studio.page.reload()
    await expect(studio.page.locator('[data-testid="character-created"]')).toBeVisible({
      timeout: 20_000
    })
    await expect(studio.page.locator('[data-testid="character-created-prompt"]')).toContainText(
      '外套口袋里的蓝色笔记本始终可见'
    )

    await studio.page.getByTestId('open-character-card').click()
    await expect.poll(() => studio.page.url()).toMatch(/\/characters\/chr_[^/]+$/)
    await expect(studio.page.locator('[data-testid="character-just-created"]')).toContainText('刚创建')
    await expect(studio.page.locator('[data-testid="character-artwork-empty"]')).toContainText('还没有出图')
    await expect(studio.page.locator('[data-testid="character-draft-status"]')).toContainText('2 张参考图')

    await studio.page.getByTestId('open-art-workbench').click()
    await expect(studio.page.locator('[data-testid="art-workbench"]')).toBeVisible({
      timeout: 20_000
    })
    await expect.poll(() => studio.page.url()).toContain('project=artp_')
  } finally {
    await studio.close()
  }
})
