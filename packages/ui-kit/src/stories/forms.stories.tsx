import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import {
  Checkbox,
  Field,
  FileDropZone,
  Input,
  NumberInput,
  RadioGroup,
  SearchField,
  Select,
  Slider,
  Switch,
  Textarea
} from '../index'
import { StoryGrid, StoryPanel } from './story-ui'

const meta = {
  title: 'Forms',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const FieldStates: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <StoryPanel title="说明">
        <Field label="角色名称" description="最多 100 个字符" required>
          <Input defaultValue="凛" />
        </Field>
      </StoryPanel>
      <StoryPanel title="错误">
        <Field label="错误" error="名称已存在">
          <Input defaultValue="重复名称" invalid />
        </Field>
      </StoryPanel>
    </StoryGrid>
  )
}

export const InputStates: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <StoryPanel title="默认与清除">
        <Input aria-label="默认输入" defaultValue="凛" clearable />
      </StoryPanel>
      <StoryPanel title="焦点与错误">
        <Input aria-label="错误输入" defaultValue="重复名称" invalid autoFocus />
      </StoryPanel>
    </StoryGrid>
  )
}

export const TextareaStates: Story = {
  render: () => (
    <StoryPanel title="计数与溢出">
      <Field label="角色简介">
        <Textarea defaultValue="安静、敏锐，喜欢观察环境。" maxLength={120} showCount />
      </Field>
    </StoryPanel>
  )
}

export const NumberInputStates: Story = {
  render: () => (
    <StoryPanel title="步进、单位与边界">
      <NumberInput aria-label="权重" defaultValue={0.65} min={0} max={2} step={0.05} unit="x" />
    </StoryPanel>
  )
}

export const SelectLifecycle: Story = {
  render: () => (
    <StoryPanel title="Select">
      <Select aria-label="角色" defaultValue="identity">
        <optgroup label="常用">
          <option value="identity">身份参考</option>
          <option value="style" disabled data-reason="当前模型不支持">
            风格参考
          </option>
        </optgroup>
      </Select>
    </StoryPanel>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const trigger = canvas.getByRole('combobox', { name: '角色' })
    await userEvent.click(trigger)
    await userEvent.click(canvas.getByRole('option', { name: '身份参考' }))
    await userEvent.click(trigger)
  }
}

interface ModelSelectLifecycleDemoProps {}

const ModelSelectLifecycleDemo: React.FC<ModelSelectLifecycleDemoProps> = () => {
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const composerRef = React.useRef<HTMLDivElement>(null)
  const [value, setValue] = React.useState('deepseek-flash')
  return (
    <div style={{ display: 'flex', height: '760px', alignItems: 'flex-end' }}>
      <div style={{ width: '100%' }}>
        <StoryPanel title="对话模型">
          <div ref={composerRef}>
            <Textarea
              ref={inputRef}
              aria-label="对话消息"
              defaultValue="这条消息带 1 张图片，只能选支持看图的模型。"
              rows={2}
              resize="none"
            />
            <Select
              aria-label="对话模型"
              placement="top"
              menuAnchorRef={composerRef}
              value={value}
              returnFocusRef={inputRef}
              onValueChange={setValue}
            >
              <optgroup label="DeepSeek">
                <option value="deepseek-flash">DeepSeek-V4.1-Flash</option>
                <option value="deepseek-pro" disabled data-reason="当前消息带图片，需要视觉模型">
                  DeepSeek-V4-Pro
                </option>
              </optgroup>
              <optgroup label="智谱 GLM">
                <option value="glm-missing" disabled data-reason="连接密钥不可用">
                  GLM-5.4
                </option>
              </optgroup>
            </Select>
          </div>
        </StoryPanel>
      </div>
    </div>
  )
}

export const ModelSelectLifecycle: Story = {
  render: () => <ModelSelectLifecycleDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const trigger = canvas.getByRole('combobox', { name: '对话模型' })
    trigger.focus()
    await userEvent.keyboard('{ArrowDown}')
  }
}

export const CheckboxAndRadioStates: Story = {
  render: () => {
    const [checked, setChecked] = React.useState(false)
    const [radio, setRadio] = React.useState('left')
    return (
      <StoryGrid columns={2}>
        <StoryPanel title="Checkbox">
          <Checkbox checked={checked} indeterminate={!checked} onCheckedChange={setChecked}>
            部分选择
          </Checkbox>
        </StoryPanel>
        <StoryPanel title="Radio">
          <RadioGroup
            ariaLabel="方向"
            value={radio}
            onValueChange={setRadio}
            options={[
              { value: 'left', label: '左' },
              { value: 'center', label: '中' },
              { value: 'right', label: '右' }
            ]}
          />
        </StoryPanel>
      </StoryGrid>
    )
  }
}

export const SwitchStates: Story = {
  render: () => {
    const [checked, setChecked] = React.useState(false)
    return (
      <StoryPanel title="关闭、开启与忙碌">
        <div style={{ display: 'flex', gap: 8 }}>
          <Switch aria-label="默认关闭" checked={false} />
          <Switch aria-label="自动保存" checked={checked} onCheckedChange={setChecked} />
          <Switch aria-label="处理中" checked busy />
        </div>
      </StoryPanel>
    )
  }
}

export const SliderStates: Story = {
  render: () => {
    const [slider, setSlider] = React.useState(0.65)
    return (
      <StoryPanel title="拖动与提交">
        <Slider aria-label="不透明度" value={slider} min={0} max={1} step={0.05} onValueChange={setSlider} />
      </StoryPanel>
    )
  }
}

export const SearchStates: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <StoryPanel title="空搜索">
        <SearchField aria-label="空搜索" clearLabel="清除搜索" shortcut="⌘K" />
      </StoryPanel>
      <StoryPanel title="有结果">
        <SearchField aria-label="搜索" clearLabel="清除搜索" shortcut="⌘K" defaultValue="图层" />
      </StoryPanel>
    </StoryGrid>
  )
}

export const FileUploadStates: Story = {
  render: () => (
    <StoryPanel title="空状态与上传进度">
      <FileDropZone
        label="上传参考图"
        items={[
          { id: 'one', name: 'reference.png', progress: 42, status: 'uploading' },
          { id: 'two', name: 'front.webp', progress: 100, status: 'complete' }
        ]}
      >
        拖入图片，或点击选择
      </FileDropZone>
    </StoryPanel>
  )
}

export const ReducedMotionSelect: Story = {
  render: () => (
    <StoryPanel title="减弱动效">
      <Select aria-label="减弱动效 Select" defaultValue="identity">
        <option value="identity">身份参考</option>
        <option value="style">风格参考</option>
      </Select>
    </StoryPanel>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('combobox', { name: '减弱动效 Select' }))
  }
}
