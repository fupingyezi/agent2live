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
import { StoryGrid, StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Forms/Overview',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const TextInputs: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <StoryPanel title="Field / Input">
        <Field label="角色名称" description="最多 100 个字符" required>
          <Input defaultValue="凛" clearable />
        </Field>
        <Field label="错误" error="名称已存在">
          <Input defaultValue="重复名称" invalid />
        </Field>
      </StoryPanel>
      <StoryPanel title="Textarea">
        <Field label="角色简介">
          <Textarea defaultValue="安静、敏锐，喜欢观察环境。" maxLength={120} showCount />
        </Field>
      </StoryPanel>
      <StoryPanel title="NumberInput">
        <NumberInput aria-label="权重" defaultValue={0.65} min={0} max={2} step={0.05} unit="x" />
      </StoryPanel>
      <StoryPanel title="Search">
        <SearchField aria-label="搜索" clearLabel="清除搜索" shortcut="⌘K" defaultValue="图层" />
      </StoryPanel>
    </StoryGrid>
  )
}

export const SelectOpenExitReopen: Story = {
  render: () => (
    <StoryPanel title="Select">
      <Select aria-label="角色" defaultValue="identity">
        <optgroup label="常用">
          <option value="identity">身份参考</option>
          <option value="style" disabled data-reason="当前模型不支持">风格参考</option>
        </optgroup>
      </Select>
    </StoryPanel>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const trigger = canvas.getByRole('combobox', { name: '角色' })
    await userEvent.click(trigger)
    await userEvent.click(canvas.getByRole('option', { name: '身份参考' }))
  }
}

export const ChoicesAndRange: Story = {
  render: () => {
    const [checked, setChecked] = React.useState(false)
    const [radio, setRadio] = React.useState('left')
    const [slider, setSlider] = React.useState(0.65)
    return (
      <StoryGrid columns={2}>
        <StoryPanel title="Checkbox / Radio">
          <Checkbox checked={checked} indeterminate={!checked} onCheckedChange={setChecked}>
            部分选择
          </Checkbox>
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
        <StoryPanel title="Switch / Slider">
          <Switch aria-label="自动保存" checked={checked} onCheckedChange={setChecked} />
          <Slider
            aria-label="不透明度"
            value={slider}
            min={0}
            max={1}
            step={0.05}
            onValueChange={setSlider}
          />
        </StoryPanel>
      </StoryGrid>
    )
  }
}

export const UploadStates: Story = {
  render: () => (
    <StoryStack>
      <StoryPanel title="Upload">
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
    </StoryStack>
  )
}
