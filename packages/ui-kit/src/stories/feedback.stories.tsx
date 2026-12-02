import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Banner, Button, InlineNotice, Loading, NotificationProvider, ProgressBar, Skeleton, useNotification } from '../index'
import { StoryGrid, StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Feedback/Overview',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const BannersAndProgress: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <StoryPanel title="Banner">
        <StoryStack gap={8}>
          <Banner tone="info">正在同步本地数据</Banner>
          <Banner tone="success">保存完成</Banner>
          <Banner tone="warning">请确认素材来源</Banner>
          <Banner tone="danger">同步失败</Banner>
          <InlineNotice tone="warning">InlineNotice 兼容入口</InlineNotice>
        </StoryStack>
      </StoryPanel>
      <StoryPanel title="Progress / Skeleton">
        <StoryStack gap={16}>
          <ProgressBar label="任务进度" value={42} />
          <ProgressBar label="生成中" />
          <Skeleton variant="text" />
          <Skeleton variant="block" />
          <Skeleton variant="card" />
        </StoryStack>
      </StoryPanel>
    </StoryGrid>
  )
}

export const LoadingSizes: Story = {
  render: () => (
    <StoryPanel title="Loading">
      <StoryStack>
        <Loading label="小号加载" size={14} />
        <Loading label="中号加载" size={18} />
        <Loading label="大号加载" size={24} labelText="正在生成" />
      </StoryStack>
    </StoryPanel>
  )
}

interface NotificationDemoProps {}

const NotificationDemo: React.FC<NotificationDemoProps> = () => {
  const { notify } = useNotification()
  return (
    <Button
      onClick={() =>
        notify({ tone: 'success', title: '生成完成', message: '已保存到当前版本。', durationMs: 10000 })
      }
    >
      触发通知
    </Button>
  )
}

export const Notifications: Story = {
  render: () => (
    <NotificationProvider>
      <NotificationDemo />
    </NotificationProvider>
  )
}
