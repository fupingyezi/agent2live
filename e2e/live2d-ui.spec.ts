import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { ApiClient } from './helpers/api'
import { launchStudio, type StudioHandle } from './helpers/app'
import { resizeToBaseline, scanAxe } from './helpers/axe'
import { assertGoldenModelEnvironment } from './helpers/live2d'
import {
  openLive2DUiState,
  seedLive2DUiStates,
  setLive2DUiVolatileVisibility,
  waitForLive2DUiReady,
  waitForLive2DUiState,
  type Live2DUiState,
  type Live2DUiStateId
} from './helpers/live2d-ui'

const CORE_PATH = join(process.cwd(), 'apps/desktop/src/renderer/public/live2d/live2dcubismcore.min.js')

const BASELINE_VIEWPORT = { width: 1440, height: 900 }

const NARROW_VIEWPORT = { width: 1280, height: 800 }

const ALL_STATE_IDS: readonly Live2DUiStateId[] = [
  'preparation-preview',
  'preparation-blocker',
  'layer-preview',
  'layer-failed',
  'psd-normal',
  'psd-candidate',
  'rig-acceptance',
  'rig-rebind'
]

/**
 * 准备页种子仍停留在旧审计流程，默认视觉门先覆盖已完成对齐的 02-04；
 * 准备状态保留在 ALL_STATE_IDS 中，可用 AGENT2LIVE_UI_STATES 显式运行。
 */
const DEFAULT_STATE_IDS: readonly Live2DUiStateId[] = [
  'layer-preview',
  'layer-failed',
  'psd-normal',
  'psd-candidate',
  'rig-acceptance',
  'rig-rebind'
]

/** 视觉核对可按阶段筛选状态；未设置时运行默认六态。 */
function requestedStateIds(): Live2DUiStateId[] {
  const raw = process.env['AGENT2LIVE_UI_STATES']?.trim() ?? ''
  if (raw.length === 0) return []
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value): value is Live2DUiStateId => (ALL_STATE_IDS as readonly string[]).includes(value))
}

async function expectSingleChrome(page: Page, state: Live2DUiState): Promise<void> {
  await expect(page.getByTestId('live2d-project-topbar')).toHaveCount(1)
  await expect(page.getByTestId('workbench-layout')).toHaveCount(1)
  await expect(page.getByTestId('workbench-actions')).toHaveCount(1)
  await expect(page.getByTestId('workbench-layout').getByRole('main')).toHaveCount(1)
  if (state.stage === 'psd') {
    if (state.id === 'psd-candidate') {
      await expect(page.getByTestId('psd-candidate-badge')).toBeVisible()
    } else {
      await expect(page.getByTestId('psd-gate-summary')).toBeVisible()
    }
    await expect(page.getByTestId('live2d-stage-gate-strip')).toHaveCount(0)
  } else if (state.stage === 'rig') {
    await expect(page.getByTestId('live2d-stage-gate-strip')).toHaveCount(1)
    await expect(page.getByTestId('live2d-stage-gate-strip')).toBeVisible()
  } else {
    await expect(page.getByTestId('live2d-stage-gate-strip')).toHaveCount(0)
  }
}

async function expectNoPageHorizontalScroll(page: Page): Promise<void> {
  await expect(page.locator('body')).not.toHaveCSS('overflow-x', 'scroll')
  const overflow = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    viewportWidth: window.innerWidth
  }))
  expect(overflow.documentWidth).toBeLessThanOrEqual(overflow.viewportWidth + 1)
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth + 1)
}

async function expectKeyboardAccess(page: Page, state: Live2DUiState): Promise<void> {
  const actions = page.getByTestId('workbench-actions')
  const actionButtons = actions.getByRole('button')
  const count = await actionButtons.count()
  let focusable = 0
  for (let index = 0; index < count; index += 1) {
    const button = actionButtons.nth(index)
    if (!(await button.isVisible()) || !(await button.isEnabled())) continue
    await button.focus()
    await expect(button).toBeFocused()
    focusable += 1
  }
  expect(focusable).toBeGreaterThan(0)

  const back = page.getByTestId('live2d-back')
  await back.focus()
  await expect(back).toBeFocused()
  const overflow = page.getByTestId('live2d-topbar-overflow')
  await overflow.focus()
  await expect(overflow).toBeFocused()
  await overflow.click()
  const history = page.getByRole('menuitem', { name: /版本历史/ })
  const source = page.getByRole('menuitem', { name: /切换来源立绘/ })
  await expect(history).toBeVisible()
  await history.focus()
  await expect(history).toBeFocused()
  await source.focus()
  await expect(source).toBeFocused()
  await page.keyboard.press('Escape')
  if (await source.isVisible()) await overflow.click()
  await expect(source).toBeHidden()

  if (state.stage === 'psd') {
    const toolbar = page.getByRole('toolbar', { name: '选区工具' })
    for (const name of ['魔棒 W', '套索 L', '多边形 P', '矩形 M']) {
      const tool = toolbar.getByRole('button', { name, exact: true })
      await tool.focus()
      await expect(tool).toBeFocused()
    }
    const lasso = toolbar.getByRole('button', { name: '套索 L', exact: true })
    await lasso.focus()
    await page.keyboard.press('p')
    await expect(toolbar.getByRole('button', { name: '多边形 P', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await page.keyboard.press('m')
    await expect(toolbar.getByRole('button', { name: '矩形 M', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await toolbar.getByRole('button', { name: '魔棒 W', exact: true }).focus()
    await page.keyboard.press('w')
    await expect(toolbar.getByRole('button', { name: '魔棒 W', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  }
}

async function blurActiveElement(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })
  await page.mouse.move(0, 0)
}

test.describe('Live2D UI acceptance', () => {
  test.setTimeout(1_200_000)

  test('captures six aligned stage states and keeps 1280x800 layouts reachable', async () => {
    if (!existsSync(CORE_PATH)) {
      throw new Error(`Cubism Core is missing at ${CORE_PATH}; install it locally before running this gate`)
    }
    const requestedStates = requestedStateIds()
    const includesRig =
      requestedStates.length === 0 ||
      requestedStates.includes('rig-acceptance') ||
      requestedStates.includes('rig-rebind')
    if (includesRig) assertGoldenModelEnvironment()
    // 分层失败态需要一个立即拒绝连接的分解地址，真实外部服务与网络时序都不能进入基线。
    const previousSpaceUrl = process.env['AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL']
    process.env['AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL'] = 'http://127.0.0.1:1'
    let studio: StudioHandle | null = null
    try {
      studio = await launchStudio('agent2live-live2d-ui-')
      const page = studio.page
      page.setDefaultTimeout(20_000)
      const api = new ApiClient(studio.endpoint)
      const states = await seedLive2DUiStates(
        api,
        requestedStates.length === 0 ? DEFAULT_STATE_IDS : requestedStates
      )
      if (requestedStates.length === 0) {
        expect(states.map((state) => state.id)).toEqual(DEFAULT_STATE_IDS)
      } else {
        expect(states.map((state) => state.id).sort()).toEqual([...requestedStates].sort())
      }

      for (const state of states) {
        await openLive2DUiState(page, state)
        await waitForLive2DUiState(page, state)
        await resizeToBaseline(studio.app, page, BASELINE_VIEWPORT)
        await waitForLive2DUiReady(page)
        await blurActiveElement(page)
        await expectSingleChrome(page, state)
        await expectNoPageHorizontalScroll(page)

        await setLive2DUiVolatileVisibility(page, state, false)
        await expect(page).toHaveScreenshot(['phase2-ui', `${state.id}-1440x900.png`], {
          fullPage: false,
          animations: 'disabled',
          scale: 'css'
        })
        await setLive2DUiVolatileVisibility(page, state, true)

        const axe = await scanAxe(page, state.id)
        expect(
          axe.violations.filter(
            (violation) => violation.impact === 'serious' || violation.impact === 'critical'
          )
        ).toEqual([])
        await expectKeyboardAccess(page, state)

        await resizeToBaseline(studio.app, page, NARROW_VIEWPORT)
        await expectSingleChrome(page, state)
        await expectNoPageHorizontalScroll(page)
        await expect(page.getByTestId('workbench-actions')).toBeInViewport()
      }
    } finally {
      if (previousSpaceUrl === undefined) delete process.env['AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL']
      else process.env['AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL'] = previousSpaceUrl
      if (studio !== null) await studio.close()
    }
  })
})
