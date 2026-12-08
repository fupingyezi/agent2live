import React, { useState } from 'react'
import { readFileSync } from 'node:fs'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Button, ButtonGroup, Icon, Link, Toggle, ToggleGroup, type EmptyProps } from '../src'

const moduleUrl = import.meta.url

const buttonCss = readFileSync(
  new URL('../src/components/actions/Button/Button.module.scss', moduleUrl),
  'utf8'
)

describe('Actions', () => {
  it('renders five icon sizes without a background container', () => {
    for (const size of [14, 16, 18, 22, 26] as const) {
      const { unmount } = render(
        <Icon size={size} label={`${size} 图标`}>
          <svg viewBox="0 0 24 24" />
        </Icon>
      )
      const icon = screen.getByRole('img', { name: `${size} 图标` })
      expect(icon).toHaveAttribute('data-size', String(size))
      expect(icon).not.toHaveStyle({ background: 'rgb(0, 0, 0)' })
      unmount()
    }
  })

  it('exposes interactive icons as unboxed semantic buttons', async () => {
    const onClick = vi.fn()
    render(
      <Icon interactive label="关闭面板" onClick={onClick}>
        <svg viewBox="0 0 24 24" />
      </Icon>
    )

    const button = screen.getByRole('button', { name: '关闭面板' })
    expect(button).toHaveAttribute('data-size', '16')
    expect(button.querySelector('svg')?.parentElement).toBe(button)
    await userEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('separates the interactive target from the glyph and exposes pressed state', () => {
    render(
      <Icon interactive label="历史消息" size={26} glyphSize={16} strokeWidth={1.7} pressed>
        <svg viewBox="0 0 24 24" />
      </Icon>
    )

    const button = screen.getByRole('button', { name: '历史消息' })
    expect(button).toHaveAttribute('data-size', '26')
    expect(button).toHaveAttribute('data-glyph-size', '16')
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(button.style.getPropertyValue('--a2l-icon-size')).toBe('26px')
    expect(button.style.getPropertyValue('--a2l-icon-glyph-size')).toBe('16px')
    expect(button.style.getPropertyValue('--a2l-icon-stroke-width')).toBe('1.7')
  })

  it('renders designed button variants at 32px height', () => {
    render(
      <>
        <Button variant="primary">主按钮</Button>
        <Button variant="secondary">次按钮</Button>
        <Button variant="quiet">文字按钮</Button>
        <Button variant="danger">危险按钮</Button>
      </>
    )

    expect(buttonCss).toContain('min-height: 32px')
    expect(buttonCss).toContain('font-size: var(--a2l-text-label-size)')
    expect(buttonCss).toContain('border-radius: var(--a2l-radius-sm)')
    expect(screen.getByRole('button', { name: '主按钮' })).toHaveAttribute('data-variant', 'primary')
    expect(screen.getByRole('button', { name: '次按钮' })).toHaveAttribute('data-variant', 'secondary')
    expect(screen.getByRole('button', { name: '文字按钮' })).toHaveAttribute('data-variant', 'quiet')
    expect(screen.getByRole('button', { name: '危险按钮' })).toHaveAttribute('data-variant', 'danger')
  })

  it('renders compact text actions for inline chat controls', () => {
    render(
      <Button size="sm" variant="secondary">
        允许
      </Button>
    )

    const button = screen.getByRole('button', { name: '允许' })
    expect(button).toHaveAttribute('data-size', 'sm')
    expect(button.className).toContain('small')
  })

  it('renders icon actions without an empty label beside the glyph', () => {
    render(
      <Button
        size="icon"
        aria-label="停止"
        leadingIcon={<svg data-testid="stop-glyph" viewBox="0 0 24 24" />}
      />
    )

    const button = screen.getByRole('button', { name: '停止' })
    expect(button).toHaveAttribute('data-size', 'icon')
    expect(button.querySelectorAll(':scope > span')).toHaveLength(1)
    expect(button.querySelector('[data-testid="stop-glyph"]')).not.toBeNull()
  })

  it('supports full-width command rows', () => {
    render(<Button block>重绘选区里的眼睛</Button>)

    const button = screen.getByRole('button', { name: '重绘选区里的眼睛' })
    expect(button).toHaveAttribute('data-block', 'true')
    expect(button.className).toContain('block')
  })

  it('prevents repeated busy actions', async () => {
    const onClick = vi.fn()
    render(
      <Button busy busyLabel="保存中…" onClick={onClick}>
        保存
      </Button>
    )
    const button = screen.getByRole('button', { name: '保存中…' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveAttribute('data-state', 'busy')
    await userEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('opens standalone links with a safe new-tab relationship', () => {
    render(
      <Link href="https://example.com/docs" variant="standalone" external>
        文档
      </Link>
    )
    const link = screen.getByRole('link', { name: '文档' })
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('exposes pressed state for icon and text toggles', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [pressed, setPressed] = useState(false)
      return (
        <Toggle pressed={pressed} onPressedChange={setPressed}>
          自动保存
        </Toggle>
      )
    }
    render(<Harness />)
    const toggle = screen.getByRole('button', { name: '自动保存' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
  })

  it('groups actions with one shared border and internal separators', () => {
    render(
      <ButtonGroup label="编辑动作" mode="text">
        <Button variant="quiet">编辑</Button>
        <Button variant="quiet">预览</Button>
        <Button variant="quiet">导出</Button>
      </ButtonGroup>
    )
    const group = screen.getByRole('group', { name: '编辑动作' })
    expect(group).toHaveAttribute('data-mode', 'text')
    expect(screen.getAllByRole('button')).toHaveLength(3)
  })

  it('switches one ToggleGroup item at a time', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [value, setValue] = useState('model')
      return (
        <ToggleGroup
          ariaLabel="视图"
          value={value}
          onValueChange={setValue}
          options={[
            { id: 'model', label: '模型' },
            { id: 'layers', label: '图层' },
            { id: 'params', label: '参数' }
          ]}
        />
      )
    }
    render(<Harness />)
    expect(screen.getByRole('button', { name: '模型' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: '图层' }))
    expect(screen.getByRole('button', { name: '模型' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: '图层' })).toHaveAttribute('aria-pressed', 'true')
  })
})
