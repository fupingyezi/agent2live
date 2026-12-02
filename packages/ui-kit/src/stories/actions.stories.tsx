import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { ArrowUpRight, Settings } from 'lucide-react'
import { Button, ButtonGroup, Link, Toggle, ToggleGroup } from '../index'
import { StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Actions/Overview',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const Buttons: Story = {
  render: () => (
    <StoryStack>
      <StoryPanel title="Variants">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <Button>主按钮</Button>
          <Button variant="secondary">次按钮</Button>
          <Button variant="quiet">文字按钮</Button>
          <Button variant="danger">危险按钮</Button>
          <Button disabled>禁用</Button>
          <Button busy busyLabel="保存中…">保存</Button>
        </div>
      </StoryPanel>
      <StoryPanel title="Icons">
        <div style={{ display: 'flex', gap: 8 }}>
          <Button leadingIcon={<Settings size={14} />}>设置</Button>
          <Button iconOnly aria-label="设置"><Settings size={14} /></Button>
        </div>
      </StoryPanel>
    </StoryStack>
  )
}

export const LinksAndToggles: Story = {
  render: () => {
    const [pressed, setPressed] = React.useState(false)
    return (
      <StoryStack>
        <StoryPanel title="Links">
          <StoryStack gap={8}>
            <Link href="#">行内链接</Link>
            <Link href="https://example.com" external>独立链接</Link>
            <Link href="#" variant="resource" icon={<ArrowUpRight size={14} />}>资源链接</Link>
          </StoryStack>
        </StoryPanel>
        <StoryPanel title="Toggle">
          <Toggle pressed={pressed} onPressedChange={setPressed}>自动保存</Toggle>
          <Toggle pressed={pressed} onPressedChange={setPressed} iconOnly aria-label="自动保存">
            <Settings size={16} />
          </Toggle>
        </StoryPanel>
      </StoryStack>
    )
  }
}

export const Groups: Story = {
  render: () => {
    const [value, setValue] = React.useState('model')
    return (
      <StoryStack>
        <StoryPanel title="ButtonGroup">
          <ButtonGroup label="编辑动作">
            <Button variant="quiet">编辑</Button>
            <Button variant="quiet">预览</Button>
            <Button variant="quiet">导出</Button>
          </ButtonGroup>
        </StoryPanel>
        <StoryPanel title="ToggleGroup">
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
      </StoryStack>
    )
  }
}
