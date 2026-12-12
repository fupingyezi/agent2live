// @vitest-environment jsdom
import React from 'react'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import { PsdViewToolbar, type PsdViewToolbarProps } from '../PsdViewToolbar'

const moduleUrl = import.meta.url

const toolbarCss = readFileSync(new URL('../../../../views/PsdView/PsdView.module.scss', moduleUrl), 'utf8')

afterEach(() => {
  cleanup()
})

function toolbarProps(overrides: Partial<PsdViewToolbarProps> = {}): PsdViewToolbarProps {
  return {
    tool: 'wand',
    onToolChange: vi.fn(),
    booleanOp: 'replace',
    onBooleanOpChange: vi.fn(),
    tolerance: 24,
    onToleranceChange: vi.fn(),
    contiguous: true,
    onContiguousChange: vi.fn(),
    hasSelection: false,
    canSelect: true,
    moving: false,
    onSelectAll: vi.fn(),
    onClear: vi.fn(),
    onInvert: vi.fn(),
    onExpand: vi.fn(),
    onContract: vi.fn(),
    onNudge: vi.fn(),
    onCommitMove: vi.fn(),
    onCancelMove: vi.fn(),
    status: null,
    ...overrides
  }
}

describe('PsdViewToolbar', () => {
  it('renders tool names without shortcut suffixes in one toolbar', () => {
    render(<PsdViewToolbar {...toolbarProps()} />)

    for (const name of ['魔棒', '套索', '多边形', '矩形', '加选', '减选', '交集', '反选']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: '魔棒 W' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '扩边 2px' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '收边 2px' })).toBeInTheDocument()
    expect(screen.getByLabelText('容差')).toHaveValue('24')
    expect(screen.getByRole('button', { name: '连续' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('psd-selection-state')).toHaveTextContent('未建立选区')
  })

  it('marks the active tool with aria-pressed and keeps every tool keyboard focusable', () => {
    render(<PsdViewToolbar {...toolbarProps({ tool: 'polygon' })} />)

    for (const name of ['魔棒', '套索', '多边形', '矩形']) {
      const button = screen.getByRole('button', { name })
      button.focus()
      expect(document.activeElement).toBe(button)
      expect(button).toHaveAttribute('aria-pressed', name === '多边形' ? 'true' : 'false')
    }
  })

  it('switches tools with W, L, P and M shortcuts from focused controls', () => {
    const onToolChange = vi.fn()
    render(<PsdViewToolbar {...toolbarProps({ onToolChange })} />)

    const wand = screen.getByRole('button', { name: '魔棒' })
    wand.focus()
    fireEvent.keyDown(wand, { key: 'm' })
    fireEvent.keyDown(wand, { key: 'l' })
    fireEvent.keyDown(wand, { key: 'p' })
    fireEvent.keyDown(wand, { key: 'w' })

    expect(onToolChange.mock.calls.map((call) => call[0])).toEqual(['rect', 'lasso', 'polygon', 'wand'])
  })

  it('ignores shortcuts typed into the tolerance field', () => {
    const onToolChange = vi.fn()
    render(<PsdViewToolbar {...toolbarProps({ onToolChange })} />)

    fireEvent.keyDown(screen.getByLabelText('容差'), { key: 'm' })
    expect(onToolChange).not.toHaveBeenCalled()
  })

  it('toggles a boolean combination off again to start a new selection', async () => {
    const user = userEvent.setup()
    const onBooleanOpChange = vi.fn()
    const { rerender } = render(<PsdViewToolbar {...toolbarProps({ onBooleanOpChange, booleanOp: 'add' })} />)

    await user.click(screen.getByRole('button', { name: '加选' }))
    expect(onBooleanOpChange).toHaveBeenLastCalledWith('replace')

    rerender(<PsdViewToolbar {...toolbarProps({ onBooleanOpChange, booleanOp: 'replace' })} />)
    await user.click(screen.getByRole('button', { name: '交集' }))
    expect(onBooleanOpChange).toHaveBeenLastCalledWith('intersect')
  })

  it('changes tolerance, contiguous mode and forwards edge operations from the single toolbar row', async () => {
    const user = userEvent.setup()
    const props = toolbarProps({ hasSelection: true, moving: true })
    render(<PsdViewToolbar {...props} />)

    fireEvent.change(screen.getByLabelText('容差'), { target: { value: '30' } })
    fireEvent.blur(screen.getByLabelText('容差'))
    expect(props.onToleranceChange).toHaveBeenCalledWith(30)

    await user.click(screen.getByRole('button', { name: '连续' }))
    expect(props.onContiguousChange).toHaveBeenCalledWith(false)

    await user.click(screen.getByRole('button', { name: '扩边 2px' }))
    expect(props.onExpand).toHaveBeenCalledWith(2)
    await user.click(screen.getByRole('button', { name: '收边 2px' }))
    expect(props.onContract).toHaveBeenCalledWith(2)
    await user.click(screen.getByRole('button', { name: '反选' }))
    expect(props.onInvert).toHaveBeenCalledTimes(1)

    expect(screen.queryByRole('button', { name: '全选' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '应用选区移动' })).not.toBeInTheDocument()
  })

  it('keeps secondary selection actions in the panel layout', async () => {
    const user = userEvent.setup()
    const props = toolbarProps({ hasSelection: true, moving: true, layout: 'panel' })
    render(<PsdViewToolbar {...props} />)

    await user.click(screen.getByRole('button', { name: '全选' }))
    await user.click(screen.getByRole('button', { name: '清除选区' }))
    await user.click(screen.getByRole('button', { name: '应用选区移动' }))
    await user.click(screen.getByRole('button', { name: '取消选区移动' }))
    expect(props.onSelectAll).toHaveBeenCalledTimes(1)
    expect(props.onClear).toHaveBeenCalledTimes(1)
    expect(props.onCommitMove).toHaveBeenCalledTimes(1)
    expect(props.onCancelMove).toHaveBeenCalledTimes(1)
  })

  it('keeps the selection status out of the wrapping control row', () => {
    render(
      <PsdViewToolbar
        {...toolbarProps({
          hasSelection: true,
          status: '已建立选区 · 选区 12,480 px · bbox 637,301–698,352'
        })}
      />
    )

    const controls = screen.getByRole('toolbar', { name: '选区工具' })
    const status = screen.getByTestId('psd-toolbar-status')
    expect(within(controls).queryByTestId('psd-selection-state')).toBeNull()
    expect(status).toHaveTextContent('已建立选区')
    expect(status).toHaveTextContent('选区 12,480 px')
    expect(status).toHaveTextContent('bbox 637,301–698,352')
  })

  it('keeps horizontal overflow scrollable without showing a scrollbar', () => {
    expect(toolbarCss).toMatch(/\.selectionToolbar\s*\{[^}]*overflow-x: auto;/s)
    expect(toolbarCss).toMatch(/\.selectionToolbar\s*\{[^}]*scrollbar-width: none;/s)
    expect(toolbarCss).toMatch(/\.selectionToolbar::-webkit-scrollbar\s*\{[^}]*display: none;/s)
  })
})
