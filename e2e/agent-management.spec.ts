import { test, expect } from '@playwright/test'
import { launchStudio } from './helpers/app'

test('navigates tool, agent, and settings management surfaces', async () => {
  const studio = await launchStudio('agent2live-agent-management-')
  try {
    const page = studio.page
    await expect(page.locator('[data-testid="studio-ready"]')).toBeVisible()

    await page.getByRole('button', { name: '工具与技能', exact: true }).click()
    await expect(page.getByTestId('tools-and-skills-page')).toBeVisible()
    await expect(page.getByRole('heading', { name: '工具与技能', level: 1 })).toBeVisible()
    const resourceTabs = page.getByRole('tablist', { name: '资源类型' })
    await expect(resourceTabs.getByRole('tab')).toHaveCount(3)
    await resourceTabs.getByRole('tab', { name: 'MCP 服务' }).click()
    await expect(resourceTabs.getByRole('tab', { name: 'MCP 服务' })).toHaveAttribute('aria-selected', 'true')

    await page.reload()
    await expect(page.locator('[data-testid="studio-ready"]')).toBeVisible({ timeout: 20_000 })
    await expect(
      page.getByRole('tablist', { name: '资源类型' }).getByRole('tab', { name: 'MCP 服务' })
    ).toHaveAttribute('aria-selected', 'true')

    await page.getByRole('button', { name: '模型与智能体', exact: true }).click()
    await expect(page.getByTestId('models-and-agents-page')).toBeVisible()
    await expect(page.getByRole('tab', { name: '服务商' })).toHaveAttribute('aria-selected', 'true')
    await page.getByRole('tab', { name: '智能体' }).click()
    await expect(page.getByRole('tab', { name: '智能体' })).toHaveAttribute('aria-selected', 'true')

    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByTestId('settings-page')).toBeVisible()
    await expect(page.getByRole('link', { name: /关于/ })).toBeVisible()
    await expect(page.getByRole('link', { name: /权限管理/ })).toBeVisible()

    await page.evaluate(() => {
      window.location.hash = '#/settings/providers'
    })
    await expect.poll(() => page.url()).toContain('/agents?tab=models')
    await expect(page.getByRole('heading', { name: '模型与智能体', level: 1 })).toBeVisible()

    await page.setViewportSize({ width: 800, height: 900 })
    await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('button')).toHaveCount(5)
    await expect(page.getByText('工作台', { exact: true })).toHaveCount(0)
  } finally {
    await studio.close()
  }
})
