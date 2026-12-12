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
  Radio,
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

const textareaCss = readFileSync(
  new URL('../src/components/forms/Textarea/Textarea.module.scss', moduleUrl),
  'utf8'
)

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

  it('renders a borderless textarea that grows from two to five lines', () => {
    render(<Textarea aria-label="消息" appearance="borderless" rows={2} />)
    const textarea = screen.getByRole('textbox', { name: '消息' })
    const shell = textarea.closest('[data-control-shell]')

    expect(shell).toHaveAttribute('data-appearance', 'borderless')
    expect(shell?.className).toContain('borderless')
    expect(textarea).toHaveAttribute('rows', '2')
    expect(textareaCss).toContain('resize: none')
    expect(textareaCss).toContain('field-sizing: content')
    expect(textareaCss).toContain('min-block-size: 2lh')
    expect(textareaCss).toContain('max-block-size: 5lh')
    expect(textareaCss).toContain('line-height: 18px')
    expect(textareaCss).not.toMatch(/resize:\s*(vertical|horizontal|both)/)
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

  it('renders borderless Input and stepper-free NumberInput for custom hosts', () => {
    render(
      <>
        <Input aria-label="参数" appearance="borderless" defaultValue="宽度" />
        <NumberInput aria-label="容差" defaultValue={40} min={0} max={255} appearance="borderless" />
      </>
    )
    const input = screen.getByRole('textbox', { name: '参数' })
    expect(input.closest('[data-control-shell]')).toHaveAttribute('data-appearance', 'borderless')
    expect(inputCss).toContain('.borderless')
    expect(inputCss).toMatch(/\.borderless\s*{[^}]*border:\s*0/)

    const number = screen.getByRole('textbox', { name: '容差' })
    expect(number.closest('[data-control-shell]')).toHaveAttribute('data-appearance', 'borderless')
    expect(screen.queryByRole('button', { name: '增加数值' })).not.toBeInTheDocument()
  })

  it('renders the Radio primitive as a hidden input with selection semantics', async () => {
    const user = userEvent.setup()
    const Harness: React.FC = () => {
      const [value, setValue] = React.useState('a')
      return (
        <div role="radiogroup" aria-label="候选">
          <label>
            <Radio
              name="candidates"
              value="a"
              checked={value === 'a'}
              onCheckedChange={() => setValue('a')}
            />
            甲
          </label>
          <label>
            <Radio
              name="candidates"
              value="b"
              checked={value === 'b'}
              onCheckedChange={() => setValue('b')}
            />
            乙
          </label>
        </div>
      )
    }
    render(<Harness />)

    const first = screen.getByRole('radio', { name: '甲' })
    expect(first).toBeChecked()
    await user.click(screen.getByRole('radio', { name: '乙' }))
    expect(first).not.toBeChecked()
    expect(screen.getByRole('radio', { name: '乙' })).toBeChecked()
  })

  it('hides the Slider value readout when the host renders its own', () => {
    const { rerender } = render(<Slider aria-label="亮度" defaultValue={60} />)
    expect(screen.getByText('60.00')).toBeInTheDocument()

    rerender(<Slider aria-label="亮度" defaultValue={60} showValue={false} />)
    expect(screen.queryByText('60.00')).not.toBeInTheDocument()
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

  it('updates the trigger chevron when the listbox opens and closes', async () => {
    render(
      <Select aria-label="默认角色" defaultValue="identity">
        <option value="identity">身份参考</option>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: '默认角色' })
    const chevron = trigger.querySelector('[data-select-chevron]')

    expect(chevron).toHaveAttribute('data-state', 'closed')
    await userEvent.click(trigger)
    expect(chevron).toHaveAttribute('data-state', 'open')
    await userEvent.click(screen.getByRole('option', { name: '身份参考' }))
    expect(chevron).toHaveAttribute('data-state', 'closed')
  })

  it('renders the compact accent Select used by the chat composer', () => {
    render(
      <Select aria-label="对话模型" size="sm" tone="accent">
        <option value="flash">DeepSeek-V4.1-Flash</option>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: '对话模型' })

    expect(trigger).toHaveAttribute('data-size', 'sm')
    expect(trigger).toHaveAttribute('data-tone', 'accent')
    expect(selectCss).toContain('min-height: 26px')
    expect(selectCss).toContain('background: var(--a2l-color-accent-soft)')
  })

  it('opens a grouped Select from the keyboard and skips disabled options', async () => {
    render(
      <Select aria-label="对话模型" defaultValue="flash">
        <optgroup label="DeepSeek">
          <option value="flash">DeepSeek-V4.1-Flash</option>
          <option value="pro" disabled data-reason="当前消息需要视觉模型">
            DeepSeek-V4-Pro
          </option>
        </optgroup>
        <optgroup label="智谱 GLM">
          <option value="glm">GLM-5.4</option>
        </optgroup>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: '对话模型' })
    trigger.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: 'DeepSeek-V4.1-Flash' })).toHaveFocus()

    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: 'GLM-5.4' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: 'DeepSeek-V4.1-Flash' })).toHaveFocus()

    await userEvent.keyboard('{End}')
    expect(screen.getByRole('option', { name: 'GLM-5.4' })).toHaveFocus()
    await userEvent.keyboard('{Home}')
    expect(screen.getByRole('option', { name: 'DeepSeek-V4.1-Flash' })).toHaveFocus()
  })

  it('opens from ArrowUp on the last enabled option', async () => {
    render(
      <Select aria-label="对话模型">
        <option value="first">第一个模型</option>
        <option value="last">最后一个模型</option>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: '对话模型' })
    trigger.focus()
    await userEvent.keyboard('{ArrowUp}')

    expect(screen.getByRole('option', { name: '最后一个模型' })).toHaveFocus()
  })

  it('closes Select with Escape and restores trigger focus', async () => {
    render(
      <Select aria-label="对话模型">
        <option value="first">第一个模型</option>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: '对话模型' })
    trigger.focus()
    await userEvent.keyboard('{ArrowDown}')
    await userEvent.keyboard('{Escape}')

    expect(trigger).toHaveFocus()
    expect(screen.getByRole('listbox', { hidden: true })).toHaveAttribute('data-state', 'exit')
  })

  it('returns focus to the requested composer after pointer or keyboard selection', async () => {
    const onValueChange = vi.fn()

    const Harness: React.FC<EmptyProps> = () => {
      const inputRef = React.useRef<HTMLTextAreaElement>(null)
      return (
        <>
          <textarea ref={inputRef} aria-label="消息" />
          <Select
            aria-label="对话模型"
            defaultValue="flash"
            returnFocusRef={inputRef}
            onValueChange={onValueChange}
          >
            <option value="flash">DeepSeek-V4.1-Flash</option>
            <option value="glm">GLM-5.4</option>
          </Select>
        </>
      )
    }
    render(<Harness />)
    const trigger = screen.getByRole('combobox', { name: '对话模型' })
    const composer = screen.getByRole('textbox', { name: '消息' })

    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('option', { name: 'GLM-5.4' }))
    expect(onValueChange).toHaveBeenLastCalledWith('glm')
    expect(composer).toHaveFocus()

    await userEvent.click(trigger)
    const first = screen.getByRole('option', { name: 'DeepSeek-V4.1-Flash' })
    first.focus()
    await userEvent.keyboard('{Enter}')
    expect(onValueChange).toHaveBeenLastCalledWith('flash')
    expect(composer).toHaveFocus()
  })

  it('keeps a separate composer editable while the Select listbox is open', async () => {
    render(
      <>
        <textarea aria-label="消息" />
        <Select aria-label="对话模型">
          <option value="flash">DeepSeek-V4.1-Flash</option>
        </Select>
      </>
    )
    await userEvent.click(screen.getByRole('combobox', { name: '对话模型' }))

    expect(screen.getByRole('textbox', { name: '消息' })).toBeEnabled()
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
    const menu = listbox.closest('[data-select-menu]')

    expect(menu).toHaveAttribute('popover', 'manual')
    expect(menu?.parentElement).toBe(dialog)
    expect(selectCss).toContain('position: fixed')
    expect(selectCss).toContain('overscroll-behavior: contain')
  })

  it('can anchor the Select listbox to the surrounding composer surface', async () => {
    const panelRef = React.createRef<HTMLDivElement>()
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800)
    render(
      <div ref={panelRef}>
        <textarea aria-label="消息" />
        <Select
          aria-label="对话模型"
          menuAnchorRef={panelRef}
          placement="top"
          size="sm"
          tone="accent"
          menuMaxHeight={320}
          menuHeader={<span>对话模型 · 只列已连接的供应商</span>}
          menuFooter={<span>前往模型库管理</span>}
        >
          <option value="flash" data-badge="看图">
            DeepSeek-V4.1-Flash
          </option>
        </Select>
      </div>
    )
    vi.spyOn(panelRef.current!, 'getBoundingClientRect').mockReturnValue({
      x: 20,
      y: 300,
      left: 20,
      right: 340,
      top: 300,
      bottom: 420,
      width: 320,
      height: 120,
      toJSON: () => ({})
    })
    const trigger = screen.getByRole('combobox', { name: '对话模型' })
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 220,
      y: 380,
      left: 220,
      right: 340,
      top: 380,
      bottom: 412,
      width: 120,
      height: 32,
      toJSON: () => ({})
    })

    await userEvent.click(trigger)

    const listbox = screen.getByRole('listbox', { name: '对话模型' })
    const menu = listbox.closest('[data-select-menu]')
    expect(menu).toHaveStyle({ width: '320px' })
    expect(menu).toHaveAttribute('data-size', 'sm')
    expect(menu).toHaveAttribute('data-max-height', '320')
    expect(screen.getByText('对话模型 · 只列已连接的供应商')).toBeVisible()
    expect(screen.getByText('前往模型库管理')).toBeVisible()
    expect(screen.getByText('看图')).toBeVisible()
  })

  it('can size a Select menu from its option content', async () => {
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 40,
      y: 700,
      left: 40,
      right: 136,
      top: 700,
      bottom: 726,
      width: 96,
      height: 26,
      toJSON: () => ({})
    })
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(248)
    render(
      <Select aria-label="对话模型" menuWidth="content" size="sm" tone="accent">
        <option value="flash">DeepSeek-V4.1-Flash</option>
      </Select>
    )

    await userEvent.click(screen.getByRole('combobox', { name: '对话模型' }))

    const menu = screen.getByRole('listbox', { name: '对话模型' }).closest('[data-select-menu]')
    expect(menu).toHaveStyle({ width: '256px' })
    expect(menu).toHaveAttribute('data-menu-width', 'content')
    expect(selectCss).toMatch(/\.optionLabel\s*{[^}]*white-space:\s*nowrap/)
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
