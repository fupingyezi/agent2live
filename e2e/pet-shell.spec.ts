import { test, expect } from '@playwright/test'
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { ApiClient } from './helpers/api'
import { launchStudio } from './helpers/app'
import { resizeToBaseline } from './helpers/axe'
import {
  corruptPetModelBundle,
  createImportedPet,
  modelPackagePayload,
  petModelFixtureAvailable,
  waitForPetReady
} from './helpers/pet'
import { petPage } from './support/windows'

const BASELINE_DIR = join(process.cwd(), 'e2e', 'visual-baselines', 'phase3')

test.describe.configure({ mode: 'serial' })

if (!petModelFixtureAvailable()) {
  test.skip('pet-shell: an ignored real Cubism fixture is not available')
}

async function captureVisual(
  page: Awaited<ReturnType<typeof petPage>>,
  name: string,
  omitBackground = false
): Promise<void> {
  mkdirSync(BASELINE_DIR, { recursive: true })
  const target = join(BASELINE_DIR, `${name}.png`)
  await page.screenshot({
    path: target,
    animations: 'disabled',
    scale: 'css',
    omitBackground
  })
  expect(statSync(target).size).toBeGreaterThan(1_000)
  const metadata = await sharp(readFileSync(target)).metadata()
  expect(metadata.width).toBeGreaterThan(100)
  expect(metadata.height).toBeGreaterThan(100)
}

test('creates, enables, replaces, rolls back, drags, and restores a desktop pet', async () => {
  test.setTimeout(240_000)
  const first = await launchStudio('agent2live-pet-shell-', { keepData: true })
  let second: Awaited<ReturnType<typeof launchStudio>> | null = null
  let firstClosed = false
  try {
    const api = new ApiClient(first.endpoint)
    await resizeToBaseline(first.app, first.page)
    await first.page.getByRole('button', { name: '桌宠', exact: true }).click()
    await expect(first.page.getByRole('list', { name: '桌宠列表' })).toHaveCount(0)
    await expect(first.page.getByText('还没有桌宠')).toBeVisible()

    const packageA = modelPackagePayload('a')
    await first.page.getByRole('button', { name: '导入模型', exact: true }).click()
    const create = first.page.getByRole('dialog', { name: '创建桌宠' })
    await expect(create).toBeVisible()
    await create.locator('input[type="file"]').setInputFiles(packageA)
    await expect(create.getByText('模型包已通过检查')).toBeVisible()
    await create.getByLabel('桌宠名称').fill('紫苑')
    await captureVisual(first.page, 'D-12')
    await create.getByRole('button', { name: '创建桌宠', exact: true }).click()
    await expect(first.page).toHaveURL(/\/pets\/pet_/)

    const petAId = decodeURIComponent(new URL(first.page.url()).hash.split('/').at(-1) ?? '')
    expect(petAId).toMatch(/^pet_/)
    const runtimeA = await api
      .json<{ petId: string; modelUrl: string }>('GET', `/api/v1/pets/${encodeURIComponent(petAId)}/runtime`)
      .catch((error: unknown) => {
        console.error('runtime request failed', error)
        throw error
      })
    expect(runtimeA.body.petId).toBe(petAId)
    expect(runtimeA.body.modelUrl).toMatch(/^agent2live-model:\/\//)
    await expect(first.page.locator('section[data-state="ready"]')).toBeVisible({
      timeout: 30_000
    })
    await expect(first.page.locator('canvas[aria-label="桌宠模型预览"]')).toBeVisible({
      timeout: 30_000
    })
    await captureVisual(first.page, 'D-11')

    await first.page.getByRole('button', { name: '启用桌宠', exact: true }).click()
    const initialEnable = first.page.getByRole('dialog', { name: '启用桌宠' })
    await initialEnable.getByRole('button', { name: '启用', exact: true }).click()

    const pet = await petPage(first.app)
    await waitForPetReady(pet)
    await captureVisual(pet, 'D-01', true)
    const initialBounds = await pet.evaluate(() => window.agent2live.getPetWindowState())
    expect(initialBounds.visible).toBe(true)
    expect(initialBounds.transparent).toBe(true)
    expect(initialBounds.alwaysOnTop).toBe(true)
    expect(initialBounds.bounds.width).toBeGreaterThan(100)
    expect(initialBounds.bounds.height).toBeGreaterThan(100)
    const probe = await pet.evaluate(() => window.__agent2liveProbe)
    expect(probe?.idleStarted).toBe(true)
    expect(probe?.parameterIds).toContain('ParamAngleX')

    const canvas = pet.locator('[data-testid="pet-canvas"]')
    const canvasBox = await canvas.boundingBox()
    expect(canvasBox).not.toBeNull()
    await pet.mouse.move(canvasBox!.x + canvasBox!.width / 2, canvasBox!.y + canvasBox!.height / 2)
    const menu = pet.getByRole('navigation', { name: '桌宠快捷入口' })
    await expect(menu).toHaveAttribute('data-state', 'visible')
    await expect(menu.getByRole('button')).toHaveCount(3)
    for (const name of ['聊天', '任务状态', '完整对话']) {
      await expect(menu.getByRole('button', { name })).toBeVisible()
      await expect(menu.getByRole('button', { name })).toBeDisabled()
    }
    await captureVisual(pet, 'D-02', true)
    await expect
      .poll(() => pet.evaluate(() => window.agent2live.getPetWindowState()))
      .toMatchObject({ clickThrough: false })

    const beforeDrag = await pet.evaluate(() => window.agent2live.getPetWindowState())
    await pet.mouse.move(canvasBox!.x + canvasBox!.width / 2, canvasBox!.y + canvasBox!.height / 2)
    await pet.mouse.down()
    await pet.mouse.move(canvasBox!.x + canvasBox!.width / 2 - 42, canvasBox!.y + canvasBox!.height / 2 - 24)
    await pet.mouse.up()
    await expect
      .poll(
        async () =>
          (
            await api.json<{ items: Array<{ id: string; window: { x: number; y: number } }> }>(
              'GET',
              '/api/v1/pets'
            )
          ).body.items.find((candidate) => candidate.id === petAId)?.window
      )
      .not.toEqual({ x: beforeDrag.bounds.x, y: beforeDrag.bounds.y })

    const savedA = (
      await api.json<{
        items: Array<{
          id: string
          enabled: boolean
          window: { x: number; y: number; displayId: number; scale: number; clickThrough: boolean }
        }>
      }>('GET', '/api/v1/pets')
    ).body.items.find((candidate) => candidate.id === petAId)
    expect(savedA?.enabled).toBe(true)

    await first.page.evaluate((id) => {
      window.location.hash = `#/pets/${encodeURIComponent(id)}`
    }, petAId)
    const clickThrough = first.page.getByRole('switch', { name: '鼠标穿透' })
    await clickThrough.click()
    await expect
      .poll(() => pet.evaluate(() => window.agent2live.getPetWindowState()))
      .toMatchObject({ clickThrough: true })
    await expect
      .poll(async () => {
        const pets = (
          await api.json<{ items: Array<{ id: string; window: { clickThrough: boolean } }> }>(
            'GET',
            '/api/v1/pets'
          )
        ).body.items
        return pets.find((candidate) => candidate.id === petAId)?.window.clickThrough
      })
      .toBe(true)
    await expect(clickThrough).toHaveAttribute('aria-checked', 'true')
    await clickThrough.click()
    await expect(clickThrough).toHaveAttribute('aria-checked', 'false')
    await expect
      .poll(async () => {
        const pets = (
          await api.json<{ items: Array<{ id: string; window: { clickThrough: boolean } }> }>(
            'GET',
            '/api/v1/pets'
          )
        ).body.items
        return pets.find((candidate) => candidate.id === petAId)?.window.clickThrough
      })
      .toBe(false)
    await expect
      .poll(() => pet.evaluate(() => window.agent2live.getPetWindowState()))
      .toMatchObject({ clickThrough: false })

    const packageB = modelPackagePayload('b')
    const petB = await createImportedPet(api, '白芷', packageB)
    corruptPetModelBundle(first.dataDir, packageB.bytes, petB.imported.importId)

    await first.page.evaluate(() => {
      window.location.hash = '#/pets'
    })
    await expect(first.page.getByRole('list', { name: '桌宠列表' })).toBeVisible()
    await expect(first.page.getByRole('listitem')).toHaveCount(2)
    await captureVisual(first.page, 'D-10')

    await first.page.getByRole('button', { name: '启用 白芷' }).click()
    const replace = first.page.getByRole('dialog', { name: '替换当前桌宠' })
    await expect(replace).toBeVisible()
    await captureVisual(first.page, 'D-14')
    await replace.getByRole('button', { name: '启用', exact: true }).click()

    await expect(pet.getByRole('alert')).toContainText('角色加载失败', { timeout: 30_000 })
    await expect(canvas).toHaveAttribute('data-model-ready', 'true')
    await captureVisual(pet, 'D-09', true)
    const listAfterFailure = (
      await api.json<{ items: Array<{ id: string; enabled: boolean }> }>('GET', '/api/v1/pets')
    ).body.items
    expect(listAfterFailure.find((candidate) => candidate.id === petAId)?.enabled).toBe(true)
    expect(listAfterFailure.find((candidate) => candidate.id === petB.pet.id)?.enabled).toBe(false)

    await first.close()
    firstClosed = true
    second = await launchStudio('agent2live-pet-shell-', {
      dataDir: first.dataDir,
      keepData: true,
      openPet: true
    })
    const restored = await petPage(second.app)
    await waitForPetReady(restored)
    const restoredState = await restored.evaluate(() => window.agent2live.getPetWindowState())
    expect(restoredState.visible).toBe(true)
    expect(restoredState.bounds.x).toBe(savedA?.window.x)
    expect(Math.abs(restoredState.bounds.y - (savedA?.window.y ?? 0))).toBeLessThanOrEqual(40)
    expect(
      (await new ApiClient(second.endpoint).json<{ petId: string }>('GET', '/api/v1/pets/active/runtime'))
        .body.petId
    ).toBe(petAId)
  } finally {
    if (second !== null) await second.close()
    if (!firstClosed) await first.close().catch(() => undefined)
    rmSync(first.dataDir, { recursive: true, force: true })
  }
})
