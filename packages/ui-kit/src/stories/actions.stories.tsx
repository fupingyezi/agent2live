import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, within } from 'storybook/test'
import { ArrowUpRight, Settings } from 'lucide-react'
import { Button, ButtonGroup, Icon, Link, Toggle, ToggleGroup } from '../index'
import { StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Actions',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const ButtonVariants: Story = {
  render: () => (
    <StoryPanel title="Variants">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button>主按钮</Button>
        <Button variant="secondary">次按钮</Button>
        <Button variant="quiet">文字按钮</Button>
        <Button variant="danger">危险按钮</Button>
      </div>
    </StoryPanel>
  )
}

export const ButtonStates: Story = {
  render: () => (
    <StoryPanel title="状态">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button>默认</Button>
        <Button disabled>禁用</Button>
        <Button busy busyLabel="保存中…">
          保存
        </Button>
        <Button leadingIcon={<Settings size={14} />}>带图标</Button>
      </div>
    </StoryPanel>
  )
}

export const IconInteraction: StoryObj<typeof Icon> = {
  args: {
    label: '设置',
    size: 26,
    glyphSize: 16,
    strokeWidth: 1.7,
    tone: 'current',
    pressed: false,
    disabled: false
  },
  argTypes: {
    onClick: { action: 'clicked' },
    size: {
      control: 'select',
      options: [14, 16, 18, 22, 26]
    },
    glyphSize: {
      control: 'select',
      options: [12, 14, 16, 18, 22, 26]
    },
    strokeWidth: {
      control: { type: 'range', min: 1, max: 3, step: 0.1 }
    },
    tone: {
      control: 'select',
      options: ['current', 'secondary', 'accent', 'warning', 'danger']
    },
    pressed: { control: 'boolean' },
    disabled: { control: 'boolean' }
  },
  render: (args) => (
    <StoryPanel title="仅图标">
      <Icon interactive {...args}>
        <Settings />
      </Icon>
    </StoryPanel>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const button = canvas.getByRole('button', { name: '设置' })
    const glyph = button.querySelector('svg')

    await expect(button.getBoundingClientRect().width).toBe(26)
    await expect(glyph?.getBoundingClientRect().width).toBe(16)
    await userEvent.hover(button)
    await userEvent.click(button)
  }
}

export const ButtonBusy: Story = {
  render: () => (
    <StoryPanel title="异步状态">
      <Button busy busyLabel="保存中…">
        保存
      </Button>
    </StoryPanel>
  )
}

export const LinkVariants: Story = {
  render: () => (
    <StoryPanel title="Links">
      <StoryStack gap={8}>
        <Link href="#">行内链接</Link>
        <Link href="https://example.com" external>
          独立链接
        </Link>
        <Link href="#" variant="resource" icon={<ArrowUpRight size={14} />}>
          资源链接
        </Link>
      </StoryStack>
    </StoryPanel>
  )
}

export const ToggleVariants: Story = {
  render: () => {
    const [pressed, setPressed] = React.useState(false)
    return (
      <StoryPanel title="Toggle">
        <div style={{ display: 'flex', gap: 8 }}>
          <Toggle pressed={pressed} onPressedChange={setPressed}>
            自动保存
          </Toggle>
          <Toggle pressed={pressed} onPressedChange={setPressed} iconOnly aria-label="自动保存">
            <Settings size={16} />
          </Toggle>
        </div>
      </StoryPanel>
    )
  }
}

export const ButtonGroupVariants: Story = {
  render: () => (
    <StoryStack>
      <StoryPanel title="文字动作">
        <ButtonGroup label="编辑动作" mode="text">
          <Button variant="quiet">编辑</Button>
          <Button variant="quiet">预览</Button>
          <Button variant="quiet">导出</Button>
        </ButtonGroup>
      </StoryPanel>
      <StoryPanel title="图标动作">
        <ButtonGroup label="画布工具" mode="icon">
          <Icon interactive label="选择">
            <Settings size={14} />
          </Icon>
          <Icon interactive label="移动">
            <ArrowUpRight size={14} />
          </Icon>
        </ButtonGroup>
      </StoryPanel>
    </StoryStack>
  )
}

export const ToggleGroupVariants: Story = {
  render: () => {
    const [value, setValue] = React.useState('model')
    return (
      <StoryStack>
        <StoryPanel title="三段">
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
        </StoryPanel>
        <StoryPanel title="两段">
          <ToggleGroup
            ariaLabel="模式"
            value={value === 'model' ? 'model' : 'layers'}
            onValueChange={setValue}
            options={[
              { id: 'model', label: '模型' },
              { id: 'layers', label: '图层' }
            ]}
          />
        </StoryPanel>
      </StoryStack>
    )
  }
}
