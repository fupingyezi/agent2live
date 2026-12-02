import React from 'react'
import { readFileSync } from 'node:fs'
import { fireEvent, render, screen } from '@testing-library/react'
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
import { Grid, Resizable, Stack } from '../src'

const moduleUrl = import.meta.url

class FakePointerEvent extends MouseEvent {
  readonly pointerId: number

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
  }
}

Object.defineProperty(window, 'PointerEvent', {
  configurable: true,
  value: FakePointerEvent
})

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

  it('uses four-pixel spacing multiples for stack gaps', () => {
    render(
      <Stack gap={2} data-testid="stack">
        <span>一</span>
        <span>二</span>
      </Stack>
    )
    expect(screen.getByTestId('stack')).toHaveAttribute('data-gap', '2')
    expect(screen.getByTestId('stack')).toHaveStyle({ '--stack-gap': '8px' })
  })

  it('renders twelve grid columns with an eight-pixel gap', () => {
    render(<Grid data-testid="grid" />)
    expect(screen.getByTestId('grid')).toHaveAttribute('data-columns', '12')
    expect(screen.getByTestId('grid')).toHaveStyle({ '--grid-gap': '8px' })
  })

  it('shows scrollbars only when content overflows', () => {
    render(<ScrollArea aria-label="版本列表">内容</ScrollArea>)
    const css = readFileSync(
      new URL('../src/components/layout/ScrollArea/ScrollArea.module.scss', moduleUrl),
      'utf8'
    )
    expect(css).toContain('overflow: auto')
    expect(css).not.toContain('overflow: scroll')
    expect(css).toContain('scrollbar-width: thin')
  })

  it('resizes with pointer movement and clamps at min and max', () => {
    const onResizeEnd = vi.fn()
    render(
      <Resizable defaultSize={300} min={240} max={480} onResizeEnd={onResizeEnd}>
        画布
      </Resizable>
    )
    const separator = screen.getByRole('separator', { name: '调整分栏宽度' })
    fireEvent.pointerDown(separator, { clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(separator, { clientX: 500, pointerId: 1 })
    expect(separator.parentElement).toHaveAttribute('data-size', '480')
    fireEvent.pointerUp(separator, { clientX: 500, pointerId: 1 })
    expect(onResizeEnd).toHaveBeenLastCalledWith(480)
  })

  it('persists split width through the resize callback', () => {
    const onResizeEnd = vi.fn()
    render(
      <Resizable defaultSize={300} min={240} max={480} onResizeEnd={onResizeEnd}>
        画布
      </Resizable>
    )
    const separator = screen.getByRole('separator', { name: '调整分栏宽度' })
    fireEvent.pointerDown(separator, { clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(separator, { clientX: 140, pointerId: 1 })
    fireEvent.pointerUp(separator, { clientX: 140, pointerId: 1 })
    expect(onResizeEnd).toHaveBeenLastCalledWith(340)
  })

  it('resizes from the keyboard with ArrowLeft and ArrowRight', () => {
    const onResizeEnd = vi.fn()
    render(
      <Resizable defaultSize={300} min={240} max={480} onResizeEnd={onResizeEnd}>
        画布
      </Resizable>
    )
    const separator = screen.getByRole('separator', { name: '调整分栏宽度' })
    fireEvent.keyDown(separator, { key: 'ArrowRight' })
    expect(onResizeEnd).toHaveBeenLastCalledWith(310)
    fireEvent.keyDown(separator, { key: 'ArrowLeft' })
    expect(onResizeEnd).toHaveBeenLastCalledWith(300)
  })
})
