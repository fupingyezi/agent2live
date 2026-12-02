import React, { useState } from 'react'
import { readFileSync } from 'node:fs'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  Checkbox,
  Field,
  FileDropZone,
  Input,
  Modal,
  NumberInput,
  RadioGroup,
  SearchField,
  Select,
  Slider,
  Switch,
  Textarea,
  TextField,
  type EmptyProps
} from '../src'

const moduleUrl = import.meta.url

const inputCss = readFileSync(new URL('../src/components/forms/Input/Input.module.scss', moduleUrl), 'utf8')

const selectCss = readFileSync(
  new URL('../src/components/forms/Select/Select.module.scss', moduleUrl),
  'utf8'
)

describe('forms', () => {
  it('associates labels descriptions and animated errors', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [error, setError] = useState<string | undefined>('请输入角色名称')
      return (
        <>
          <button type="button" onClick={() => setError(undefined)}>
            清除错误
          </button>
          <Field label="角色名称" description="最多 100 个字符" error={error}>
            <Input />
          </Field>
        </>
      )
    }
    render(<Harness />)
    const input = screen.getByLabelText('角色名称')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input.getAttribute('aria-describedby')).toContain('error')
    expect(screen.getByRole('alert')).toHaveTextContent('请输入角色名称')

    await userEvent.click(screen.getByRole('button', { name: '清除错误' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('请输入角色名称')).toBeInTheDocument()
    expect(input.getAttribute('aria-describedby')).toContain('description')
  })

  it('renders Input and TextField at the shared 32px control height', () => {
    render(
      <>
        <Input aria-label="名称" prefix={<span>@</span>} suffix={<span>cm</span>} />
        <TextField aria-label="别名" defaultValue="凛" />
      </>
    )

    expect(inputCss).toContain('min-height: 32px')
    expect(inputCss).toContain('border-radius: var(--a2l-radius-sm)')
    expect(screen.getByRole('textbox', { name: '名称' })).toBeVisible()
    expect(screen.getByText('@')).toBeVisible()
    expect(screen.getByText('cm')).toBeVisible()
    expect(screen.getByRole('textbox', { name: '别名' })).toHaveValue('凛')
  })

  it('keeps textarea counters inside the control', async () => {
    const onValueChange = vi.fn()
    render(
      <Textarea
        aria-label="简介"
        maxLength={40}
        showCount
        onValueChange={onValueChange}
        defaultValue="黑发"
      />
    )
    const textarea = screen.getByRole('textbox', { name: '简介' })
    await userEvent.type(textarea, '银瞳')
    expect(onValueChange).toHaveBeenLastCalledWith('黑发银瞳')
    expect(screen.getByTestId('textarea-counter')).toHaveTextContent('4 / 40')
    expect(textarea.closest('[data-control-shell]')).not.toBeNull()
  })

  it('commits NumberInput values only after blur', async () => {
    const onValueChange = vi.fn()
    render(
      <NumberInput
        aria-label="权重"
        defaultValue={1}
        min={0}
        max={2}
        step={0.05}
        unit="x"
        onValueChange={onValueChange}
      />
    )
    const input = screen.getByRole('textbox', { name: '权重' })
    await userEvent.clear(input)
    await userEvent.type(input, '3')
    expect(onValueChange).not.toHaveBeenCalled()
    await userEvent.tab()
    expect(onValueChange).toHaveBeenLastCalledWith(2)
    expect(input).toHaveValue('2')
    expect(screen.getByText('x')).toBeVisible()
  })

  it('opens Select above or below its trigger and retains disabled reasons', async () => {
    const onValueChange = vi.fn()
    render(
      <Select aria-label="角色" defaultValue="identity" placement="top" onValueChange={onValueChange}>
        <optgroup label="常用">
          <option value="identity">身份参考</option>
          <option value="style" disabled data-reason="当前模型不支持">
            风格参考
          </option>
        </optgroup>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: '角色' })
    expect(trigger).toHaveTextContent('身份参考')
    await userEvent.click(trigger)
    const menu = screen.getByRole('listbox', { name: '角色' })
    expect(menu).toHaveAttribute('data-placement', 'top')
    expect(screen.getByText('常用')).toBeVisible()
    const disabled = screen.getByRole('option', { name: /风格参考/ })
    expect(disabled).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('当前模型不支持')).toBeVisible()
    expect(onValueChange).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('option', { name: '身份参考' }))
    expect(onValueChange).toHaveBeenCalledWith('identity')
    expect(menu).toHaveAttribute('data-state', 'exit')
    fireEvent.animationEnd(menu)
    expect(screen.queryByRole('listbox', { name: '角色' })).not.toBeInTheDocument()
  })

  it('opens auto placement below its trigger', async () => {
    render(
      <Select aria-label="默认角色">
        <option value="identity">身份参考</option>
      </Select>
    )

    await userEvent.click(screen.getByRole('combobox', { name: '默认角色' }))

    expect(screen.getByRole('listbox', { name: '默认角色' })).toHaveAttribute('data-placement', 'bottom')
  })

  it('promotes the Select listbox out of the Modal content scroller', async () => {
    render(
      <Modal open title="生成设置" onOpenChange={vi.fn()}>
        <Select aria-label="生成方式">
          <option value="candidate">候选生成</option>
        </Select>
      </Modal>
    )
    const dialog = screen.getByRole('dialog', { name: '生成设置' })

    await userEvent.click(screen.getByRole('combobox', { name: '生成方式' }))
    const listbox = screen.getByRole('listbox', { name: '生成方式' })

    expect(listbox).toHaveAttribute('popover', 'manual')
    expect(listbox.parentElement).toBe(dialog)
    expect(selectCss).toContain('position: fixed')
    expect(selectCss).toContain('overscroll-behavior: contain')
  })

  it('supports checkbox indeterminate and radio roving focus', async () => {
    const onCheckedChange = vi.fn()
    render(
      <>
        <Checkbox aria-label="部分选择" checked={false} indeterminate onCheckedChange={onCheckedChange}>
          部分选择
        </Checkbox>
        <RadioGroup
          ariaLabel="方向"
          value="left"
          onValueChange={vi.fn()}
          options={[
            { value: 'left', label: '左' },
            { value: 'right', label: '右' },
            { value: 'center', label: '中' }
          ]}
        />
      </>
    )
    const checkbox = screen.getByRole('checkbox', { name: '部分选择' })
    expect(checkbox).toBePartiallyChecked()
    await userEvent.click(checkbox)
    expect(onCheckedChange).toHaveBeenCalledWith(true)

    const left = screen.getByRole('radio', { name: '左' })
    const right = screen.getByRole('radio', { name: '右' })
    left.focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(right).toHaveFocus()
  })

  it('updates slider values while dragging but commits on release', () => {
    const onValueChange = vi.fn()
    const onValueCommit = vi.fn()
    render(
      <Slider
        aria-label="不透明度"
        defaultValue={0.5}
        min={0}
        max={1}
        step={0.05}
        onValueChange={onValueChange}
        onValueCommit={onValueCommit}
      />
    )
    const slider = screen.getByRole('slider', { name: '不透明度' })
    fireEvent.change(slider, { target: { value: '0.65' } })
    expect(onValueChange).toHaveBeenLastCalledWith(0.65)
    expect(onValueCommit).not.toHaveBeenCalled()
    fireEvent.pointerUp(slider)
    expect(onValueCommit).toHaveBeenLastCalledWith(0.65)
  })

  it('shows search shortcuts and clear controls', async () => {
    const onValueChange = vi.fn()
    render(
      <SearchField
        aria-label="搜索角色"
        clearLabel="清除搜索"
        shortcut="⌘K"
        defaultValue="凛"
        onValueChange={onValueChange}
      />
    )
    expect(screen.getByText('⌘K')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '清除搜索' }))
    expect(onValueChange).toHaveBeenLastCalledWith('')
  })

  it('keeps upload progress rows visible through exit', () => {
    const props = {
      label: '上传参考图',
      onFiles: vi.fn(),
      onRemove: vi.fn()
    }
    const { rerender } = render(
      <FileDropZone
        {...props}
        items={[{ id: 'file-1', name: 'reference.png', progress: 42, status: 'uploading' }]}
      >
        拖放或选择图片
      </FileDropZone>
    )
    expect(screen.getByText('reference.png')).toBeVisible()
    expect(screen.getByText('42%')).toBeVisible()

    rerender(
      <FileDropZone {...props} items={[]}>
        拖放或选择图片
      </FileDropZone>
    )
    const row = screen.getByText('reference.png').closest('[data-upload-row]')
    expect(row).toHaveAttribute('data-state', 'exit')
    fireEvent.animationEnd(row!)
    expect(screen.queryByText('reference.png')).not.toBeInTheDocument()
  })

  it('runs switch pointer handlers and reports dropped files', async () => {
    const onClick = vi.fn()
    const onCheckedChange = vi.fn()
    render(
      <Switch aria-label="启用通知" checked={false} onClick={onClick} onCheckedChange={onCheckedChange} />
    )
    await userEvent.click(screen.getByRole('switch', { name: '启用通知' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onCheckedChange).toHaveBeenCalledWith(true)

    const onFiles = vi.fn()
    render(
      <FileDropZone label="上传文件" accept="image/png" onFiles={onFiles}>
        拖放或选择图片
      </FileDropZone>
    )
    const input = screen.getByLabelText('上传文件') as HTMLInputElement
    const file = new File(['png'], 'reference.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [file] } })
    expect(onFiles).toHaveBeenCalledWith([file])
  })
})
