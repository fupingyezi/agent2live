import React, { useState } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Button, ConfirmModal, Drawer, Modal, Popover, Tooltip, type EmptyProps } from '../src'

describe('overlays', () => {
  it('traps focus, closes on Escape, and restores trigger focus', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [open, setOpen] = useState(false)
      return (
        <>
          <Button onClick={() => setOpen(true)}>打开</Button>
          <Modal open={open} onOpenChange={setOpen} title="设置" description="修改本地配置">
            <Button>保存</Button>
          </Modal>
        </>
      )
    }
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开' })
    await userEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '设置' })
    await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'open'))
    expect(screen.getByRole('button', { name: '关闭' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveAttribute('data-state', 'exit')
    fireEvent.animationEnd(dialog)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('portals the modal outside pointer-events containers', () => {
    render(
      <div style={{ pointerEvents: 'none', opacity: 0 }}>
        <Modal open onOpenChange={() => undefined} title="编辑后重发">
          内容
        </Modal>
      </div>
    )
    const dialog = screen.getByRole('dialog', { name: '编辑后重发' })
    expect(dialog.parentElement).toBe(document.body)
  })

  it('keeps a modal mounted through exit', async () => {
    const onChange = vi.fn()
    render(
      <Modal open onOpenChange={onChange} title="删除项目">
        内容
      </Modal>
    )
    const dialog = screen.getByRole('dialog', { name: '删除项目' })
    fireEvent.mouseDown(dialog)
    expect(onChange).toHaveBeenCalledWith(false)
  })

  it('does not confirm while busy', async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(
      <ConfirmModal open title="删除项目" busy destructive onConfirm={onConfirm} onCancel={onCancel}>
        此操作不可撤销。
      </ConfirmModal>
    )
    expect(screen.getByRole('button', { name: '处理中…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    await userEvent.keyboard('{Escape}')
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('keeps drawer focus trapped until exit completes', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [open, setOpen] = useState(false)
      return (
        <>
          <Button onClick={() => setOpen(true)}>打开抽屉</Button>
          <Drawer open={open} onOpenChange={setOpen} title="版本详情">
            <Button>内部操作</Button>
          </Drawer>
        </>
      )
    }
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开抽屉' })
    await userEvent.click(trigger)
    const drawer = screen.getByRole('dialog', { name: '版本详情' })
    expect(screen.getByRole('button', { name: '关闭' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(drawer).toHaveAttribute('data-state', 'exit')
    expect(screen.getByRole('button', { name: '内部操作', hidden: true })).toBeInTheDocument()
    fireEvent.animationEnd(drawer)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('keeps drawer focus trapped while the exit animation is visible', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [open, setOpen] = useState(false)
      return (
        <>
          <Button onClick={() => setOpen(true)}>打开抽屉</Button>
          <Drawer open={open} onOpenChange={setOpen} title="版本详情">
            <Button>内部操作</Button>
          </Drawer>
        </>
      )
    }
    render(<Harness />)
    await userEvent.click(screen.getByRole('button', { name: '打开抽屉' }))
    const drawer = screen.getByRole('dialog', { name: '版本详情' })
    const internalAction = screen.getByRole('button', { name: '内部操作' })
    internalAction.focus()

    await userEvent.keyboard('{Escape}')
    expect(drawer).toHaveAttribute('data-state', 'exit')
    fireEvent.keyDown(drawer, { key: 'Tab' })

    expect(screen.getByRole('button', { name: '关闭', hidden: true })).toHaveFocus()
  })

  it('renders a non-modal drawer without a backdrop or focus trap', async () => {
    const onOpenChange = vi.fn()
    const onPageClick = vi.fn()
    render(
      <>
        <button type="button" onClick={onPageClick}>
          页面按钮
        </button>
        <Drawer open modal={false} onOpenChange={onOpenChange} title="版本历史" side="right">
          <p>内容</p>
        </Drawer>
      </>
    )
    const dialog = screen.getByRole('dialog', { name: '版本历史' })
    expect(dialog).toHaveAttribute('aria-modal', 'false')
    expect(dialog.parentElement).toBe(document.body)
    await userEvent.click(screen.getByRole('button', { name: '页面按钮' }))
    expect(onPageClick).toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('reopens a popover during exit without stale hidden state', async () => {
    render(
      <Popover trigger={<Button>更多操作</Button>} label="更多操作">
        <p>菜单内容</p>
      </Popover>
    )
    const trigger = screen.getByRole('button', { name: '更多操作' })
    await userEvent.click(trigger)
    const popover = screen.getByRole('dialog', { name: '更多操作' })
    fireEvent.pointerDown(document.body)
    expect(popover).toHaveAttribute('data-state', 'exit')
    expect(popover).toHaveAttribute('aria-hidden', 'true')
    await userEvent.click(trigger)
    expect(popover).toHaveAttribute('data-state', 'enter')
    expect(popover).not.toHaveAttribute('aria-hidden')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
  })

  it('keeps pointer events disabled during popover exit', async () => {
    render(
      <>
        <Popover trigger={<Button>更多操作</Button>} label="更多操作">
          <p>菜单内容</p>
        </Popover>
        <button type="button">外部按钮</button>
      </>
    )
    const trigger = screen.getByRole('button', { name: '更多操作' })
    await userEvent.click(trigger)
    const popover = screen.getByRole('dialog', { name: '更多操作' })
    fireEvent.pointerDown(screen.getByRole('button', { name: '外部按钮' }))
    expect(popover).toHaveAttribute('data-state', 'exit')
    expect(popover).toHaveStyle({ pointerEvents: 'none' })
    fireEvent.animationEnd(popover)
    expect(screen.queryByRole('dialog', { name: '更多操作' })).not.toBeInTheDocument()
  })

  it('keeps tooltip mounted through its departure transition', async () => {
    render(
      <Tooltip label="查看参考图">
        <button type="button">参考</button>
      </Tooltip>
    )
    const trigger = screen.getByRole('button', { name: '参考' })
    await userEvent.hover(trigger)
    const tooltip = screen.getByRole('tooltip')
    await userEvent.unhover(trigger)
    expect(tooltip).toBeInTheDocument()
    expect(tooltip).toHaveAttribute('data-state', 'exit')
    fireEvent.animationEnd(tooltip)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })
})
