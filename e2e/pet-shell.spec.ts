import { test, expect } from '@playwright/test'
import type { ElectronApplication } from '@playwright/test'
import { rmSync } from 'node:fs'
import type { PetWindowState } from '../apps/desktop/src/shared/ipc-contracts'
import {
  PET_WINDOW_PANEL_STACK_HEIGHT,
  PET_WINDOW_PANEL_ZONE_WIDTH,
  PET_WINDOW_STACK_WIDTH,
  PET_WINDOW_TOP_RESERVE
} from '../apps/desktop/src/shared/pet-window-layout'
import { ApiClient } from './helpers/api'
import { launchStudio } from './helpers/app'
import { resizeToBaseline } from './helpers/axe'
import {
  closePetClickTarget,
  corruptPetModelBundle,
  createPetClickTarget,
  createImportedPet,
  modelPackagePayload,
  nativeClickAt,
  nativeMoveAt,
  petBundleExists,
  petModelFixtureAvailable,
  waitForPetReady
} from './helpers/pet'
import { petPage } from './support/windows'

test.describe.configure({ mode: 'serial' })

async function expectVisual(
  page: Awaited<ReturnType<typeof petPage>>,
  name: string,
  omitBackground = false
): Promise<void> {
  await expect(page).toHaveScreenshot(['phase3', `${name}.png`], {
    animations: 'disabled',
    scale: 'css',
    omitBackground,
    maxDiffPixelRatio: 0.015,
    threshold: 0.2
  })
}

async function freezePet(page: Awaited<ReturnType<typeof petPage>>): Promise<void> {
  await page.evaluate(() => window.__agent2liveTest?.pause())
}

async function resumePet(page: Awaited<ReturnType<typeof petPage>>): Promise<void> {
  await page.evaluate(() => window.__agent2liveTest?.resume())
}

async function stabilizeStudioVisual(page: Awaited<ReturnType<typeof petPage>>): Promise<void> {
  await page.locator('[data-visual-volatile="last-started"]').evaluateAll((nodes) => {
    for (const node of nodes) node.textContent = '上次启动 今天 10:42'
  })
}

async function petMetrics(page: Awaited<ReturnType<typeof petPage>>): Promise<{
  modelWidth: number
  modelHeight: number
  viewportWidth: number
  viewportHeight: number
}> {
  return page.getByTestId('pet-ready').evaluate((element) => ({
    modelWidth: Number(element.getAttribute('data-model-width')),
    modelHeight: Number(element.getAttribute('data-model-height')),
    viewportWidth: Number(element.getAttribute('data-viewport-width')),
    viewportHeight: Number(element.getAttribute('data-viewport-height'))
  }))
}

async function expectPetBoundsToMatchMetrics(
  app: ElectronApplication,
  page: Awaited<ReturnType<typeof petPage>>
): Promise<void> {
  const metrics = await petMetrics(page)
  const state = await page.evaluate(() => window.agent2live.getPetWindowState())
  const workArea = await app.evaluate(({ screen }, bounds) => screen.getDisplayMatching(bounds).workArea, {
    x: state.bounds.x,
    y: state.bounds.y,
    width: state.bounds.width,
    height: state.bounds.height
  })
  expect(state.bounds.width).toBe(
    Math.min(
      Math.max(metrics.viewportWidth, PET_WINDOW_STACK_WIDTH) + PET_WINDOW_PANEL_ZONE_WIDTH,
      workArea.width
    )
  )
  expect(state.bounds.height).toBe(
    Math.min(
      Math.max(metrics.viewportHeight + PET_WINDOW_TOP_RESERVE, PET_WINDOW_PANEL_STACK_HEIGHT),
      workArea.height
    )
  )
  expect(metrics.viewportWidth).toBeGreaterThanOrEqual(Math.ceil(metrics.modelWidth))
  expect(metrics.viewportHeight).toBeGreaterThanOrEqual(Math.ceil(metrics.modelHeight))
}

async function findTransparentPetPoint(
  page: Awaited<ReturnType<typeof petPage>>
): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(() => {
    const candidates = [
      [2, 64],
      [2, 128],
      [window.innerWidth - 3, 64],
      [window.innerWidth - 3, 128],
      [2, window.innerHeight - 64],
      [window.innerWidth - 2, window.innerHeight - 2]
    ] as const
    for (const [x, y] of candidates) {
      if (window.__agent2liveTest?.hitTest(x, y) === false) return { x, y }
    }
    return null
  })
  if (point === null) throw new Error('pet model has no transparent point for click-through test')
  return point
}

async function findModelPetPoint(
  page: Awaited<ReturnType<typeof petPage>>
): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(() => {
    for (let row = 1; row < 10; row += 1) {
      for (let column = 1; column < 10; column += 1) {
        const x = Math.round((window.innerWidth * column) / 10)
        const y = Math.round((window.innerHeight * row) / 10)
        if (window.__agent2liveTest?.hitTest(x, y) === true) return { x, y }
      }
    }
    return null
  })
  if (point === null) throw new Error('pet model has no interactive point')
  return point
}

type StudioHandle = Awaited<ReturnType<typeof launchStudio>>
type PetPage = Awaited<ReturnType<typeof petPage>>

async function createPetForShell(
  first: StudioHandle,
  api: ApiClient
): Promise<{ petAId: string; packageA: ReturnType<typeof modelPackagePayload> }> {
  const packageA = modelPackagePayload('a')
  await first.page.getByRole('button', { name: '导入模型', exact: true }).click()
  const create = first.page.getByRole('dialog', { name: '创建桌宠' })
  await expect(create).toBeVisible()
  await create.locator('input[type="file"]').setInputFiles(packageA)
  await expect(create.getByText('模型包已通过检查')).toBeVisible()
  await create.getByLabel('桌宠名称').fill('紫苑')
  await expectVisual(first.page, 'D-12')
  await create.getByRole('button', { name: '创建桌宠', exact: true }).click()
  await expect(first.page).toHaveURL(/\/pets\/pet_/)

  const petAId = decodeURIComponent(new URL(first.page.url()).hash.split('/').at(-1) ?? '')
  expect(petAId).toMatch(/^pet_/)
  expect(petBundleExists(first.dataDir, packageA.bytes)).toBe(true)
  const runtimeA = await api.json<{ petId: string; modelUrl: string }>(
    'GET',
    `/api/v1/pets/${encodeURIComponent(petAId)}/runtime`
  )
  expect(runtimeA.body.petId).toBe(petAId)
  expect(runtimeA.body.modelUrl).toMatch(/^agent2live-model:\/\//)
  await expect(first.page.locator('section[data-state="ready"]')).toBeVisible({ timeout: 30_000 })
  await expect(first.page.locator('canvas[aria-label="桌宠模型预览"]')).toBeVisible({
    timeout: 30_000
  })
  await expectVisual(first.page, 'D-11')
  return { petAId, packageA }
}

async function enablePetForShell(
  first: StudioHandle,
  api: ApiClient
): Promise<{ pet: PetPage; initialBounds: PetWindowState }> {
  await first.page.getByRole('button', { name: '启用桌宠', exact: true }).click()
  await first.page
    .getByRole('dialog', { name: '启用桌宠' })
    .getByRole('button', { name: '启用', exact: true })
    .click()
  const pet = await petPage(first.app)
  await waitForPetReady(pet)
  await freezePet(pet)
  await expectVisual(pet, 'D-01', true)
  const initialBounds = await pet.evaluate(() => window.agent2live.getPetWindowState())
  expect(initialBounds.visible).toBe(true)
  expect(initialBounds.transparent).toBe(true)
  expect(initialBounds.alwaysOnTop).toBe(true)
  const workArea = await first.app.evaluate(({ screen }, bounds) => {
    const area = screen.getDisplayMatching(bounds).workArea
    return { x: area.x, y: area.y, width: area.width, height: area.height }
  }, initialBounds.bounds)
  expect(workArea.x + workArea.width - (initialBounds.bounds.x + initialBounds.bounds.width)).toBe(20)
  const bottomMargin = workArea.y + workArea.height - (initialBounds.bounds.y + initialBounds.bounds.height)
  expect(bottomMargin).toBeGreaterThanOrEqual(0)
  expect(bottomMargin).toBeLessThanOrEqual(20)
  const probe = await pet.evaluate(() => window.__agent2liveProbe)
  expect(probe?.idleStarted).toBe(true)
  expect(probe?.parameterIds).toContain('ParamAngleX')
  await expectPetBoundsToMatchMetrics(first.app, pet)
  return { pet, initialBounds }
}

async function verifyHoverAndPassthrough(
  first: StudioHandle,
  pet: PetPage,
  initialBounds: PetWindowState
): Promise<void> {
  const modelPoint = await findModelPetPoint(pet)
  nativeMoveAt({
    x: initialBounds.bounds.x + modelPoint.x,
    y: initialBounds.bounds.y + modelPoint.y
  })
  const menu = pet.getByRole('navigation', { name: '桌宠快捷入口' })
  await expect(menu).toHaveAttribute('data-state', 'visible')
  await expect(menu.getByRole('button')).toHaveCount(3)
  for (const name of ['聊天', '任务状态', '完整对话']) {
    await expect(menu.getByRole('button', { name })).toBeVisible()
    await expect(menu.getByRole('button', { name })).toBeDisabled()
  }
  await expect
    .poll(() => pet.evaluate(() => window.agent2live.getPetWindowState()))
    .toMatchObject({ clickThrough: false })
  await expectVisual(pet, 'D-02', true)

  const before = await pet.evaluate(() => window.agent2live.getPetWindowState())
  const transparent = await findTransparentPetPoint(pet)
  const screenPoint = { x: before.bounds.x + transparent.x, y: before.bounds.y + transparent.y }
  nativeMoveAt(screenPoint)
  await pet.waitForTimeout(75)
  await expect
    .poll(() => pet.evaluate(() => window.agent2live.getPetWindowState()))
    .toMatchObject({ clickThrough: true })
  const target = await createPetClickTarget(first.app, before.bounds)
  try {
    await first.app.evaluate(({ BrowserWindow }) => {
      const petWindow = BrowserWindow.getAllWindows().find((window) =>
        window.webContents.getURL().includes('/pet/')
      )
      petWindow?.setAlwaysOnTop(true, 'floating')
      petWindow?.moveTop()
    })
    await pet.evaluate(() => window.agent2live.setPetInteractive(false))
    await first.page.waitForTimeout(100)
    nativeClickAt(screenPoint)
    await expect.poll(() => target.page.evaluate(() => document.hasFocus())).toBe(true)
    await target.page.mouse.click(50, 50)
    await expect(target.page.locator('body')).toHaveAttribute('data-clicked', 'true')
  } finally {
    await closePetClickTarget(first.app, target.id)
  }
}

interface SavedPetWindow {
  enabled: boolean
  window: { x: number; y: number; displayId: number; scale: number; clickThrough: boolean }
}

async function dragAndSyncWindow(
  first: StudioHandle,
  api: ApiClient,
  pet: PetPage,
  petAId: string
): Promise<SavedPetWindow | undefined> {
  await resumePet(pet)
  const modelPoint = await findModelPetPoint(pet)
  const before = await pet.evaluate(() => window.agent2live.getPetWindowState())
  await pet.mouse.move(modelPoint.x, modelPoint.y)
  await pet.mouse.move(modelPoint.x, modelPoint.y)
  await pet.mouse.down()
  await pet.mouse.move(modelPoint.x - 42, modelPoint.y - 24)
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
    .not.toEqual({ x: before.bounds.x, y: before.bounds.y })

  const saved = (
    await api.json<{ items: Array<SavedPetWindow & { id: string }> }>('GET', '/api/v1/pets')
  ).body.items.find((candidate) => candidate.id === petAId)
  expect(saved?.enabled).toBe(true)

  await first.page.evaluate((id) => {
    window.location.hash = `#/pets/${encodeURIComponent(id)}`
  }, petAId)
  const clickThrough = first.page.getByRole('switch', { name: '鼠标穿透' })
  await clickThrough.click()
  await expect
    .poll(() => pet.evaluate(() => window.agent2live.getPetWindowState()))
    .toMatchObject({ clickThrough: true })
  await clickThrough.click()
  await expect(clickThrough).toHaveAttribute('aria-checked', 'false')
  await expect
    .poll(() => pet.evaluate(() => window.agent2live.getPetWindowState()))
    .toMatchObject({ clickThrough: false })
  return saved
}

async function verifyScaledGeometry(
  first: StudioHandle,
  api: ApiClient,
  pet: PetPage,
  petAId: string,
  initialBounds: PetWindowState
): Promise<void> {
  const list = (
    await api.json<{
      items: Array<{
        id: string
        rowVersion: number
        window: { x: number; y: number; displayId: number; scale: number; clickThrough: boolean }
      }>
    }>('GET', '/api/v1/pets')
  ).body.items
  const current = list.find((candidate) => candidate.id === petAId)!
  const scaled = { ...current.window, scale: 1.5 }
  const updated = await api.json<{ rowVersion: number }>(
    'PATCH',
    `/api/v1/pets/${encodeURIComponent(petAId)}`,
    {
      headers: { 'if-match': `"${current.rowVersion}"` },
      body: { window: scaled }
    }
  )
  await first.page.evaluate((config) => window.agent2live.syncPetWindow(config), scaled)
  await expect
    .poll(async () => (await petMetrics(pet)).viewportWidth)
    .toBeGreaterThan(initialBounds.bounds.width)
  await expectPetBoundsToMatchMetrics(first.app, pet)

  const restored = { ...scaled, scale: 1 }
  await api.json('PATCH', `/api/v1/pets/${encodeURIComponent(petAId)}`, {
    headers: { 'if-match': `"${updated.body.rowVersion}"` },
    body: { window: restored }
  })
  await first.page.evaluate((config) => window.agent2live.syncPetWindow(config), restored)
  await waitForPetReady(pet)
  await expectPetBoundsToMatchMetrics(first.app, pet)
}

async function verifyFailedReplacement(
  first: StudioHandle,
  api: ApiClient,
  pet: PetPage,
  petAId: string
): Promise<string> {
  const packageB = modelPackagePayload('b')
  const petB = await createImportedPet(api, '白芷', packageB)
  corruptPetModelBundle(first.dataDir, packageB.bytes, petB.imported.importId)
  await first.page.evaluate(() => {
    window.location.hash = '#/pets'
  })
  await expect(first.page.getByRole('list', { name: '桌宠列表' })).toBeVisible()
  await expect(first.page.getByRole('listitem')).toHaveCount(2)
  await stabilizeStudioVisual(first.page)
  await expectVisual(first.page, 'D-10')

  await first.page.getByRole('button', { name: '启用 白芷' }).click()
  const replace = first.page.getByRole('dialog', { name: '替换当前桌宠' })
  await expect(replace).toBeVisible()
  await stabilizeStudioVisual(first.page)
  await expectVisual(first.page, 'D-14')
  await replace.getByRole('button', { name: '启用', exact: true }).click()

  await expect(pet.getByRole('alert')).toContainText('角色加载失败', { timeout: 30_000 })
  await expect(pet.getByTestId('pet-canvas')).toHaveAttribute('data-model-ready', 'true')
  await freezePet(pet)
  await expectVisual(pet, 'D-09', true)
  const pets = (await api.json<{ items: Array<{ id: string; enabled: boolean }> }>('GET', '/api/v1/pets'))
    .body.items
  expect(pets.find((candidate) => candidate.id === petAId)?.enabled).toBe(true)
  expect(pets.find((candidate) => candidate.id === petB.pet.id)?.enabled).toBe(false)
  return petB.pet.id
}

test('shows a compact recovery card when no pet model is available', async () => {
  const studio = await launchStudio('agent2live-pet-empty-', { openPet: true })
  try {
    const pet = await petPage(studio.app)
    const alert = pet.getByRole('alert')
    await expect(alert).toContainText('角色加载失败')
    await expect(alert.getByRole('button', { name: '重试' })).toBeVisible()
    await expect(alert.getByRole('button', { name: '打开 Studio' })).toBeVisible()
    await expect(pet.getByRole('navigation', { name: '桌宠快捷入口' })).toHaveCount(0)
    const state = await pet.evaluate(() => window.agent2live.getPetWindowState())
    expect(state.visible).toBe(true)
    expect(state.bounds.width).toBe(320)
    expect(state.bounds.height).toBe(112)
    await alert.getByRole('button', { name: '打开 Studio' }).click()
    await expect.poll(() => studio.page.evaluate(() => document.hasFocus())).toBe(true)
  } finally {
    await studio.close()
  }
})

test('shows the compact recovery state after the first model launch fails', async () => {
  test.skip(!petModelFixtureAvailable(), 'real Cubism fixture is unavailable')
  const studio = await launchStudio('agent2live-pet-first-fail-', { keepData: true })
  try {
    const api = new ApiClient(studio.endpoint)
    const packageA = modelPackagePayload('first-fail')
    const failed = await createImportedPet(api, '失败模型', packageA)
    corruptPetModelBundle(studio.dataDir, packageA.bytes, failed.imported.importId)

    await studio.page.getByRole('button', { name: '桌宠', exact: true }).click()
    await studio.page.getByRole('button', { name: '启用 失败模型' }).click()
    await studio.page
      .getByRole('dialog', { name: '启用桌宠' })
      .getByRole('button', { name: '启用', exact: true })
      .click()

    const pet = await petPage(studio.app)
    const alert = pet.getByRole('alert')
    await expect(alert).toContainText('角色加载失败', { timeout: 30_000 })
    await expect(alert.getByRole('button', { name: '重试' })).toBeVisible()
    await expect(alert.getByRole('button', { name: '打开 Studio' })).toBeVisible()
    await expect(pet.getByRole('navigation', { name: '桌宠快捷入口' })).toHaveCount(0)
    const state = await pet.evaluate(() => window.agent2live.getPetWindowState())
    expect(state.bounds.width).toBe(320)
    expect(state.bounds.height).toBe(112)
    expect(
      (await api.json<{ items: Array<{ enabled: boolean }> }>('GET', '/api/v1/pets')).body.items
    ).toEqual([expect.objectContaining({ enabled: false })])
  } finally {
    await studio.close()
  }
})

test('creates, enables, replaces, rolls back, drags, and restores a desktop pet', async () => {
  test.skip(!petModelFixtureAvailable(), 'real Cubism fixture is unavailable')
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
    const { petAId } = await createPetForShell(first, api)
    const { pet, initialBounds } = await enablePetForShell(first, api)
    await verifyHoverAndPassthrough(first, pet, initialBounds)
    const savedA = await dragAndSyncWindow(first, api, pet, petAId)
    await verifyScaledGeometry(first, api, pet, petAId, initialBounds)
    await verifyFailedReplacement(first, api, pet, petAId)

    await first.close()
    firstClosed = true
    // 不注入 AGENT2LIVE_OPEN_PET，验证真实启动路径会自动恢复已启用的桌宠。
    second = await launchStudio('agent2live-pet-shell-', {
      dataDir: first.dataDir,
      keepData: true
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
    if (process.env.AGENT2LIVE_E2E_KEEP_DATA !== '1') {
      rmSync(first.dataDir, { recursive: true, force: true })
    }
  }
})
