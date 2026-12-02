// @vitest-environment jsdom
import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Button } from '@agent2live/ui-kit'
import {
  AppFrame,
  InspectorSection,
  NavigationRail,
  ReviewFooter,
  StageRail,
  WorkbenchLayout
} from '@studio/components'

afterEach(() => {
  cleanup()
})

describe('Studio composition patterns', () => {
  it('exposes the navigation rail as buttons with current state', async () => {
    const onSelect = vi.fn()
    render(
      <AppFrame
        navigation={
          <NavigationRail
            label="主导航"
            items={[
              { id: 'characters', label: '角色', icon: <span>角</span>, active: true, onSelect },
              { id: 'settings', label: '设置', icon: <span>设</span>, onSelect }
            ]}
          />
        }
      >
        <p>页面</p>
      </AppFrame>
    )
    const settings = screen.getByRole('button', { name: /设置/ })
    expect(screen.getByRole('button', { name: /角色/ })).toHaveAttribute('aria-current', 'page')
    await userEvent.click(settings)
    expect(onSelect).toHaveBeenCalledWith('settings')
  })

  it('marks the current stage with text and shape', () => {
    render(
      <StageRail
        steps={[
          { id: 'brief', label: '角色设定', status: 'complete' },
          { id: 'prompt', label: '提示词', status: 'current' },
          { id: 'art', label: '立绘', status: 'blocked' }
        ]}
      />
    )
    const current = screen.getByText('提示词').closest('li')
    expect(current).toHaveAttribute('aria-current', 'step')
    expect(current).toHaveTextContent('●')
    expect(screen.getByText('立绘').closest('li')).toHaveTextContent('!')
  })

  it('composes inspector content in a workbench layout', () => {
    render(
      <WorkbenchLayout
        context={<p>上下文</p>}
        inspector={
          <InspectorSection title="参考图" description="按顺序排列">
            <p>sha256:abc</p>
          </InspectorSection>
        }
      >
        <p>画布</p>
      </WorkbenchLayout>
    )
    expect(screen.getByRole('heading', { level: 2, name: '参考图' })).toBeVisible()
    expect(screen.getByText('sha256:abc')).toBeVisible()
  })

  it('collapses the workbench inspector and marks its layout variant', () => {
    const { rerender } = render(
      <WorkbenchLayout inspector={<p>Inspector</p>} inspectorCollapsed layout="cards">
        <p>画布</p>
      </WorkbenchLayout>
    )
    expect(screen.getByTestId('workbench-layout')).toHaveAttribute('data-layout', 'cards')
    expect(screen.queryByText('Inspector')).not.toBeInTheDocument()
    rerender(
      <WorkbenchLayout inspector={<p>Inspector</p>}>
        <p>画布</p>
      </WorkbenchLayout>
    )
    expect(screen.getByText('Inspector')).toBeVisible()
  })

  it('leaves final actions to the caller', () => {
    render(
      <ReviewFooter
        summary="3 个素材，1 个主参考"
        secondary={<Button variant="quiet">返回</Button>}
        primary={<Button>接受版本</Button>}
      />
    )
    expect(screen.getByText('3 个素材，1 个主参考')).toBeVisible()
    expect(screen.getByRole('button', { name: '返回' })).toBeVisible()
    expect(screen.getByRole('button', { name: '接受版本' })).toBeVisible()
  })
})
