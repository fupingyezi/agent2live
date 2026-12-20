import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Breadcrumb, Button, Menu, Pagination, Steps, TabList, Tabs } from '../src'

describe('navigation', () => {
  it('keeps breadcrumb first and last items while collapsing the middle', () => {
    render(
      <Breadcrumb
        label="当前位置"
        items={[
          { id: 'characters', label: '角色', href: '/' },
          { id: 'character', label: '凛', href: '/characters/1' },
          { id: 'live2d', label: 'Live2D', href: '/characters/1/live2d' },
          { id: 'layers', label: '图层', href: '/characters/1/live2d/layers' },
          { id: 'current', label: '分层' }
        ]}
      />
    )
    const nav = screen.getByRole('navigation', { name: '当前位置' })
    expect(within(nav).getByRole('link', { name: '角色' })).toBeVisible()
    expect(within(nav).getByText('分层')).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByText('…')).toBeVisible()
    expect(within(nav).queryByText('Live2D')).not.toBeInTheDocument()
  })

  it('marks the active tab with one underline and arrow-key navigation', async () => {
    const onValueChange = vi.fn()
    render(
      <Tabs
        label="工作台视图"
        items={[
          { id: 'references', label: '参考图', content: <p>参考图内容</p> },
          { id: 'candidates', label: '候选', content: <p>候选内容</p> }
        ]}
        defaultValue="references"
        onValueChange={onValueChange}
      />
    )
    const references = screen.getByRole('tab', { name: '参考图' })
    const candidates = screen.getByRole('tab', { name: '候选' })
    expect(references).toHaveAttribute('aria-selected', 'true')
    references.focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(onValueChange).toHaveBeenLastCalledWith('candidates')
    expect(candidates).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('候选内容')
  })

  it('moves the underline to the active tab bounds', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const role = this.getAttribute('role')
      const isList = role === 'tablist'
      const isCandidate = role === 'tab' && this.textContent === '候选'
      const isReference = role === 'tab' && this.textContent === '参考图'
      const left = isList ? 100 : isCandidate ? 236 : isReference ? 116 : 0
      const width = isList ? 320 : isCandidate ? 64 : isReference ? 72 : 0
      const top = isList || isReference || isCandidate ? 20 : 0
      const height = isList || isReference || isCandidate ? 40 : 0

      return {
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({})
      }
    })

    render(
      <Tabs
        label="工作台视图"
        defaultValue="references"
        items={[
          { id: 'references', label: '参考图' },
          { id: 'candidates', label: '候选' }
        ]}
      />
    )
    const tabList = screen.getByRole('tablist', { name: '工作台视图' })
    expect(tabList.style.getPropertyValue('--tab-indicator-left')).toBe('16px')
    expect(tabList.style.getPropertyValue('--tab-indicator-width')).toBe('72px')

    await userEvent.click(screen.getByRole('tab', { name: '候选' }))
    await waitFor(() => {
      expect(tabList.style.getPropertyValue('--tab-indicator-left')).toBe('136px')
      expect(tabList.style.getPropertyValue('--tab-indicator-width')).toBe('64px')
    })
  })

  it('jumps to the first and last enabled tabs with Home and End', async () => {
    const onValueChange = vi.fn()
    const Harness: React.FC = () => {
      const [value, setValue] = React.useState('overview')
      return (
        <TabList
          label="章节"
          value={value}
          onValueChange={(next) => {
            onValueChange(next)
            setValue(next)
          }}
          items={[
            { id: 'overview', label: '概览' },
            { id: 'notes', label: '备注', disabled: true },
            { id: 'details', label: '详情' }
          ]}
        />
      )
    }
    render(<Harness />)

    screen.getByRole('tab', { name: '概览' }).focus()
    await userEvent.keyboard('{End}')
    expect(onValueChange).toHaveBeenLastCalledWith('details')
    expect(screen.getByRole('tab', { name: '详情' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '详情' })).toHaveFocus()

    await userEvent.keyboard('{Home}')
    expect(onValueChange).toHaveBeenLastCalledWith('overview')
    expect(screen.getByRole('tab', { name: '概览' })).toHaveFocus()
  })

  it('renders the segmented variant with size and stable test ids', () => {
    render(
      <TabList
        label="制作阶段"
        variant="segmented"
        size="sm"
        value="layers"
        onValueChange={() => {}}
        items={[
          { id: 'prepare', label: '立绘准备', testId: 'stage-prepare' },
          { id: 'layers', label: '分层', testId: 'stage-layers' }
        ]}
      />
    )

    const tablist = screen.getByRole('tablist', { name: '制作阶段' })
    expect(tablist).toHaveAttribute('data-variant', 'segmented')
    expect(tablist).toHaveAttribute('data-size', 'sm')
    expect(screen.getByTestId('stage-prepare')).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByTestId('stage-layers')).toHaveAttribute('aria-selected', 'true')
  })

  it('renders tablist controls without an empty panel', async () => {
    const Harness: React.FC = () => {
      const [value, setValue] = React.useState('overview')
      return (
        <TabList
          label="章节"
          value={value}
          onValueChange={setValue}
          items={[
            { id: 'overview', label: '概览' },
            { id: 'details', label: '详情' }
          ]}
        />
      )
    }

    render(<Harness />)
    const overview = screen.getByRole('tab', { name: '概览' })
    const details = screen.getByRole('tab', { name: '详情' })
    expect(overview).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument()

    overview.focus()
    await userEvent.keyboard('{ArrowRight}')

    expect(details).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument()
  })

  it('opens a menu and closes it through exit before unmount', async () => {
    const onOpenProject = vi.fn()
    render(
      <Menu
        label="更多"
        trigger={<Button>更多</Button>}
        groups={[
          {
            id: 'primary',
            items: [
              { id: 'info', label: '项目信息', onSelect: onOpenProject },
              { id: 'delete', label: '删除', tone: 'danger', onSelect: vi.fn() }
            ]
          }
        ]}
      />
    )
    const trigger = screen.getByRole('button', { name: '更多' })
    await userEvent.click(trigger)
    expect(screen.getByRole('menu', { name: '更多' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: '删除' })).toHaveAttribute('data-tone', 'danger')
    const panel = screen.getByRole('dialog', { name: '更多' })
    await userEvent.click(screen.getByRole('menuitem', { name: '项目信息' }))
    expect(onOpenProject).toHaveBeenCalledOnce()
    expect(panel).toHaveAttribute('data-state', 'exit')
    fireEvent.animationEnd(panel)
    expect(screen.queryByRole('dialog', { name: '更多' })).not.toBeInTheDocument()
  })

  it('restores menu trigger focus after exit', async () => {
    render(<Menu label="更多" trigger={<Button>更多操作</Button>} groups={[]} />)
    const trigger = screen.getByRole('button', { name: '更多操作' })
    await userEvent.click(trigger)
    const panel = screen.getByRole('dialog', { name: '更多' })
    await userEvent.keyboard('{Escape}')
    expect(panel).toHaveAttribute('data-state', 'exit')
    fireEvent.animationEnd(panel)
    expect(trigger).toHaveFocus()
  })

  it('renders one solid current page and collapses middle pagination', async () => {
    const onPageChange = vi.fn()
    render(<Pagination page={4} pageCount={10} label="版本分页" onPageChange={onPageChange} />)
    expect(screen.getByRole('button', { name: '第 4 页' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByText('…')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(onPageChange).toHaveBeenCalledWith(5)
  })

  it('does not make workflow steps interactive', () => {
    render(
      <Steps
        label="制作步骤"
        items={[
          { id: 'prep', label: '立绘准备', status: 'complete' },
          { id: 'layers', label: '分层', status: 'current' },
          { id: 'rig', label: '绑定与交付', status: 'upcoming' }
        ]}
      />
    )
    const steps = screen.getByRole('list', { name: '制作步骤' })
    expect(within(steps).getAllByRole('listitem')).toHaveLength(3)
    expect(within(steps).queryByRole('button')).not.toBeInTheDocument()
    expect(within(steps).getByText('分层').closest('[data-state="current"]')).not.toBeNull()
  })
})

describe('pointer menu', () => {
  it('opens at the pointer position and selects an item then closes', async () => {
    const onDelete = vi.fn()
    const onOpenChange = vi.fn()
    render(
      <Menu
        label="图层操作"
        position={{ x: 24, y: 48 }}
        onOpenChange={onOpenChange}
        groups={[
          {
            id: 'layer',
            items: [{ id: 'remove', label: '删除图层', tone: 'danger', onSelect: onDelete }]
          }
        ]}
      />
    )
    const menu = screen.getByRole('menu', { name: '图层操作' })
    expect(menu).toBeVisible()
    expect(menu.parentElement).toHaveStyle({ left: '24px', top: '48px' })
    const item = screen.getByRole('menuitem', { name: '删除图层' })
    expect(item).toHaveAttribute('data-tone', 'danger')
    expect(item).toHaveFocus()
    await userEvent.click(item)
    expect(onDelete).toHaveBeenCalledOnce()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('closes on Escape and on outside pointerdown', async () => {
    const onOpenChange = vi.fn()
    render(
      <Menu
        label="图层操作"
        position={{ x: 10, y: 10 }}
        onOpenChange={onOpenChange}
        groups={[
          {
            id: 'layer',
            items: [
              { id: 'locked', label: '锁定图层', disabled: true, onSelect: vi.fn() },
              { id: 'remove', label: '删除图层', onSelect: vi.fn() }
            ]
          }
        ]}
      />
    )
    expect(screen.getByRole('menuitem', { name: '删除图层' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
    fireEvent.pointerDown(document.body)
    expect(onOpenChange).toHaveBeenCalledTimes(2)
    fireEvent.pointerDown(screen.getByRole('menu', { name: '图层操作' }))
    expect(onOpenChange).toHaveBeenCalledTimes(2)
  })

  it('renders nothing without a position', () => {
    const { container } = render(<Menu label="图层操作" position={null} onOpenChange={vi.fn()} groups={[]} />)
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
