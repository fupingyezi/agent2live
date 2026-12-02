import { test, expect } from '@playwright/test'
import { ApiClient } from './helpers/api'
import { launchStudio } from './helpers/app'
import { goldenPromptState, makePng } from './helpers/seed'

async function seedActiveArtVersion(api: ApiClient) {
  const character = await api.createCharacter('凛', '银白长发 蓝色眼睛')
  const project = await api.createProject(character.id, '默认造型')
  const input = await api.uploadPromptInput(project.id, await makePng(), { filename: 'identity.png' })
  const state = goldenPromptState(input.submission.materials[0]!.assetId)
  const saved = await api.savePromptDraft(project.id, input.draft.id, state, input.draft.rowVersion)
  const committed = await api.commitPromptDraft(project.id, saved.id, saved.rowVersion)
  const fresh = await api.getProject(project.id)
  const asset = await api.uploadAsset(await makePng(1024, 1024), 'image/png', 'default-art.png')
  await api.createManualArtVersion({
    projectId: project.id,
    assetId: asset.id,
    promptVersionId: committed.version.id,
    expectedProjectRowVersion: fresh.rowVersion
  })
  return { character, project }
}

test('enters the Live2D shell from cockpit and workbench entries and keeps version history reachable', async () => {
  const studio = await launchStudio('agent2live-live2d-shell-')

  try {
    const api = new ApiClient(studio.endpoint)
    const { character, project } = await seedActiveArtVersion(api)
    const page = studio.page

    await page.evaluate((id) => {
      window.location.hash = `#/characters/${encodeURIComponent(id)}`
    }, character.id)
    const projectCard = page.locator('[data-testid="project-card"]').filter({ hasText: '默认造型' })
    await expect(projectCard).toBeVisible({ timeout: 20_000 })
    await projectCard.getByRole('link', { name: 'Live2D', exact: true }).click()

    await expect(page.locator('[data-testid="live2d-entry-create"]')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '创建 Live2D 项目', exact: true }).click()

    const shell = page.locator('[data-testid="live2d-shell"]')
    await expect(shell).toBeVisible({ timeout: 30_000 })
    await page.getByRole('menuitem', { name: /版本历史/ }).click()
    await expect(page.locator('[data-testid="version-history"]')).toBeVisible()
    await expect(page.locator('[data-testid="version-history-row"]')).toHaveCount(1)

    // 工作台入口复用已创建的 Live2D 项目，而不是再次进入创建态。
    await page.evaluate(
      ({ characterId, projectId }) => {
        window.location.hash = `#/characters/${encodeURIComponent(characterId)}/art?project=${encodeURIComponent(projectId)}&view=versions`
      },
      { characterId: character.id, projectId: project.id }
    )
    await expect(page.getByRole('button', { name: '打开分层', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await page.getByRole('button', { name: '打开分层', exact: true }).click()
    await expect(shell).toBeVisible({ timeout: 20_000 })

    await page.evaluate((id) => {
      window.location.hash = `#/characters/${encodeURIComponent(id)}/live2d`
    }, character.id)
    await expect(page.locator('[data-testid="live2d-entry-empty"]')).toBeVisible()
    await expect(page.getByText('尚未选择美术项目')).toBeVisible()
  } finally {
    await studio.close()
  }
})
