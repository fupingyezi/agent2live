import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Avatar, Badge, Card, ImageFrame, ListItem, Pill, Table, Tag, Tree } from '../index'
import { StoryGrid, StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Data/Overview',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const BadgesAvatarsAndCards: Story = {
  render: () => (
    <StoryGrid columns={3}>
      <StoryPanel title="Badge / Tag / Pill">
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
      <StoryPanel title="Avatar">
        <div style={{ display: 'flex', gap: 8 }}>
          <Avatar name="凛" size={28} stacked />
          <Avatar name="角色" size={36} stacked />
          <Avatar name="看板" size={48} />
        </div>
      </StoryPanel>
      <StoryPanel title="Card">
        <Card title="角色卡" description="选中状态" selected>
          <p>整卡可被业务层组合为链接或选择项。</p>
        </Card>
      </StoryPanel>
    </StoryGrid>
  )
}

export const ImagesListsAndTables: Story = {
  render: () => (
    <StoryStack>
      <StoryGrid columns={3}>
        {(['16:9', '1:1', '3:4'] as const).map((ratio) => (
          <ImageFrame key={ratio} ratio={ratio}>
            <div style={{ display: 'grid', height: '100%', color: 'var(--a2l-color-text-muted)', placeItems: 'center' }}>
              {ratio}
            </div>
          </ImageFrame>
        ))}
      </StoryGrid>
      <StoryPanel title="List">
        <ListItem title="图层" description="今天 14:20" selected trailing={<Tag>当前</Tag>} />
        <ListItem title="参数" description="今天 14:18" />
      </StoryPanel>
      <StoryPanel title="Table">
        <Table
          label="版本参数"
          columns={[
            { key: 'name', label: '名称' },
            { key: 'count', label: '数量', align: 'right' }
          ]}
          rows={[
            { id: 'one', name: '图层', count: 42 },
            { id: 'two', name: '参数', count: 8 }
          ]}
        />
      </StoryPanel>
    </StoryStack>
  )
}

export const TreeExpandCollapse: Story = {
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
  )
}
