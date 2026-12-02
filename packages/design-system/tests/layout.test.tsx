import React from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Button } from '../src/components/actions/Button'
import { ActionBar } from '../src/components/layout/ActionBar'
import { AppFrame } from '../src/components/layout/AppFrame'
import { NavigationRail } from '../src/components/layout/NavigationRail'
import { PageHeader } from '../src/components/layout/PageHeader'
import { ScrollArea } from '../src/components/layout/ScrollArea'
import { SectionHeader } from '../src/components/layout/SectionHeader'
import { Toolbar } from '../src/components/layout/Toolbar'
import { WorkbenchLayout } from '../src/patterns/WorkbenchLayout'

describe('layout components', () => {
  it('renders page and section headers with actions', () => {
    render(
      <PageHeader
        eyebrow="Studio"
        title="角色"
        description="管理角色母体"
        actions={<Button>新建角色</Button>}
      />
    )
    expect(screen.getByRole('heading', { level: 1, name: '角色' })).toBeVisible()
    expect(screen.getByText('Studio')).toBeVisible()
    expect(screen.getByRole('button', { name: '新建角色' })).toBeVisible()
    render(
      <SectionHeader
        title="美术项目"
        description="独立演进"
        actions={<Button variant="quiet">排序</Button>}
      />
    )
    expect(screen.getByRole('heading', { level: 2, name: '美术项目' })).toBeVisible()
  })

  it('composes toolbar, action bar, and scroll area', async () => {
    const onClick = vi.fn()
    render(
      <>
        <Toolbar>
          <Button variant="quiet">筛选</Button>
        </Toolbar>
        <ScrollArea aria-label="版本列表">
          <p>版本 A</p>
        </ScrollArea>
        <ActionBar status="已保存">
          <Button onClick={onClick}>下一步</Button>
        </ActionBar>
      </>
    )
    expect(screen.getByRole('toolbar')).toBeInTheDocument()
    expect(screen.getByLabelText('版本列表')).toHaveAttribute('tabindex', '0')
    expect(screen.getByRole('status')).toHaveTextContent('已保存')
    await userEvent.click(screen.getByRole('button', { name: '下一步' }))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('exposes the navigation rail as buttons with current state', async () => {
    const onSelect = vi.fn()
    render(
      <AppFrame
        navigation={
          <NavigationRail
            label="主导航"
            brand={<img data-testid="navigation-brand" alt="" src="data:image/png;base64,AA==" />}
            items={[
              {
                id: 'characters',
                label: '角色',
                icon: <img data-testid="character-icon" alt="" src="data:image/png;base64,AA==" />,
                active: true,
                onSelect
              },
              {
                id: 'settings',
                label: '设置',
                icon: <img data-testid="settings-icon" alt="" src="data:image/png;base64,AA==" />,
                onSelect
              }
            ]}
          />
        }
      >
        <p>页面</p>
      </AppFrame>
    )
    const nav = screen.getByRole('navigation', { name: '主导航' })
    expect(nav).toBeInTheDocument()
    expect(screen.getByTestId('navigation-brand')).toBeInTheDocument()
    expect(screen.getByTestId('character-icon')).toBeInTheDocument()
    expect(screen.getByTestId('settings-icon')).toBeInTheDocument()
    const settings = screen.getByRole('button', { name: /设置/ })
    expect(screen.getByRole('button', { name: /角色/ })).toHaveAttribute('aria-current', 'page')
    await userEvent.click(settings)
    expect(onSelect).toHaveBeenCalledWith('settings')
  })

  it('renders all workbench slots and collapses the inspector', () => {
    const { rerender } = render(
      <WorkbenchLayout
        context={<p>上下文</p>}
        inspector={<p>Inspector</p>}
        topbar={<p>顶栏</p>}
        actionBar={<p>操作条</p>}
      >
        <p>画布</p>
      </WorkbenchLayout>
    )
    expect(screen.getByText('上下文')).toBeVisible()
    expect(screen.getByText('Inspector')).toBeVisible()
    expect(screen.getByText('操作条')).toBeVisible()
    rerender(
      <WorkbenchLayout inspectorCollapsed context={<p>上下文</p>} inspector={<p>Inspector</p>}>
        <p>画布</p>
      </WorkbenchLayout>
    )
    expect(screen.queryByText('Inspector')).not.toBeInTheDocument()
  })

  it('marks the workbench layout variant for the shell styles', () => {
    render(
      <WorkbenchLayout layout="cards">
        <p>画布</p>
      </WorkbenchLayout>
    )
    expect(screen.getByTestId('workbench-layout')).toHaveAttribute('data-layout', 'cards')
  })
})
