import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { ArrowUpRight, Settings } from 'lucide-react'
import { Button, ButtonGroup, Link, Toggle, ToggleGroup } from '../index'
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

export const ButtonIconOnly: Story = {
  render: () => (
    <StoryPanel title="仅图标">
      <Button iconOnly aria-label="设置">
        <Settings size={14} />
      </Button>
    </StoryPanel>
  )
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
          <Button iconOnly variant="quiet" aria-label="选择">
            <Settings size={14} />
          </Button>
          <Button iconOnly variant="quiet" aria-label="移动">
            <ArrowUpRight size={14} />
          </Button>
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
