import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import { Avatar, Badge, Button, Card, ImageFrame, ListItem, Pill, Table, Tag, Tree } from '../index'
import { StoryGrid, StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Data Display',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const BadgeTagPill: Story = {
  render: () => (
    <StoryPanel title="全部语义">
      <StoryStack gap={8}>
        <div style={{ display: 'flex', gap: 8 }}>
          <Badge value={3} />
          <Badge value={120} />
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Tag tone="success">已完成</Tag>
          <Tag tone="warning">待确认</Tag>
          <Tag tone="danger">失败</Tag>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Pill tone="accent">多视角</Pill>
          <Pill>4 图层</Pill>
        </div>
      </StoryStack>
    </StoryPanel>
  )
}

export const AvatarVariants: Story = {
  render: () => (
    <StoryPanel title="尺寸与叠放">
      <div style={{ display: 'flex', gap: 8 }}>
        <Avatar name="凛" size={28} stacked />
        <Avatar name="角色" size={36} stacked />
        <Avatar name="看板" size={48} />
      </div>
    </StoryPanel>
  )
}

export const CardStates: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <Card
        title="默认角色卡"
        description="可选择的普通状态"
        actions={<Button variant="quiet">编辑</Button>}
        clickable
      >
        <p>卡片动作与整卡动作分开处理。</p>
      </Card>
      <Card title="选中角色卡" description="选中状态" selected>
        <p>整卡可被业务层组合为链接或选择项。</p>
      </Card>
    </StoryGrid>
  )
}

export const ImageStates: Story = {
  render: () => (
    <StoryGrid columns={3}>
      {(['16:9', '1:1', '3:4'] as const).map((ratio) => (
        <ImageFrame key={ratio} ratio={ratio} selected={ratio === '1:1'}>
          <div
            style={{
              display: 'grid',
              height: '100%',
              color: 'var(--a2l-color-text-muted)',
              placeItems: 'center'
            }}
          >
            {ratio}
          </div>
        </ImageFrame>
      ))}
      <ImageFrame ratio="16:9">
        <img src="/missing-story-reference.png" alt="加载失败示例" />
      </ImageFrame>
    </StoryGrid>
  )
}

export const ListVariants: Story = {
  render: () => (
    <StoryPanel title="单行、双行与选中">
      <StoryStack gap={0}>
        <ListItem title="参数" />
        <ListItem title="图层" description="今天 14:20" selected trailing={<Tag>当前</Tag>} />
        <ListItem title="版本" description="今天 14:18" trailing={<Button variant="quiet">更多</Button>} />
      </StoryStack>
    </StoryPanel>
  )
}

export const TableStates: Story = {
  render: () => (
    <StoryPanel title="数值与动作">
      <Table
        label="版本参数"
        columns={[
          { key: 'name', label: '名称' },
          { key: 'count', label: '数量', align: 'right' },
          { key: 'action', label: '动作', align: 'right' }
        ]}
        rows={[
          { id: 'one', name: '图层', count: 42, action: <Button variant="quiet">查看</Button> },
          { id: 'two', name: '参数', count: 8, action: <Button variant="quiet">编辑</Button> }
        ]}
      />
    </StoryPanel>
  )
}

export const TreeLifecycle: Story = {
  render: () => (
    <StoryPanel title="Tree">
      <Tree
        label="图层树"
        defaultExpandedIds={['character']}
        items={[
          {
            id: 'character',
            label: '角色',
            visible: true,
            locked: false,
            children: [
              { id: 'hair', label: '头发', visible: true, locked: false },
              { id: 'face', label: '面部', visible: true, locked: true }
            ]
          }
        ]}
        onToggleVisibility={() => undefined}
        onToggleLock={() => undefined}
      />
    </StoryPanel>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '收起角色' }))
    await userEvent.click(canvas.getByRole('button', { name: '展开角色' }))
  }
}

export const ReducedMotionTree: Story = {
  render: () => (
    <StoryPanel title="Tree">
      <Tree
        label="减弱动效图层树"
        defaultExpandedIds={['character']}
        items={[
          {
            id: 'character',
            label: '角色',
            visible: true,
            locked: false,
            children: [
              { id: 'hair', label: '头发', visible: true, locked: false },
              { id: 'face', label: '面部', visible: true, locked: true }
            ]
          }
        ]}
        onToggleVisibility={() => undefined}
        onToggleLock={() => undefined}
      />
    </StoryPanel>
  )
}
