import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import {
  Banner,
  Button,
  InlineNotice,
  Loading,
  NotificationProvider,
  ProgressBar,
  Skeleton,
  useNotification
} from '../index'
import { StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Feedback',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const BannerStates: Story = {
  render: () => (
    <StoryPanel title="四种语义">
      <StoryStack gap={8}>
        <Banner tone="info">正在同步本地数据</Banner>
        <Banner tone="success">保存完成</Banner>
        <Banner tone="warning">请确认素材来源</Banner>
        <Banner tone="danger">同步失败</Banner>
        <InlineNotice tone="warning">InlineNotice 兼容入口</InlineNotice>
      </StoryStack>
    </StoryPanel>
  )
}

interface BannerLifecycleDemoProps {
  reduced?: boolean
}

const BannerLifecycleDemo: React.FC<BannerLifecycleDemoProps> = ({ reduced = false }) => {
  const [open, setOpen] = React.useState(true)
  return (
    <StoryStack>
      <Button onClick={() => setOpen((current) => !current)}>
        {open ? '关闭 Banner' : '重新打开 Banner'}
      </Button>
      <Banner
        open={open}
        tone="success"
        title={reduced ? '减弱动效：' : '已保存：'}
        action={
          <Button variant="quiet" onClick={() => setOpen(false)}>
            关闭
          </Button>
        }
      >
        退出完成后才会移除节点。
      </Banner>
    </StoryStack>
  )
}

export const BannerLifecycle: Story = {
  render: () => <BannerLifecycleDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '关闭 Banner' }))
    await userEvent.click(canvas.getByRole('button', { name: '重新打开 Banner' }))
  }
}

export const ReducedMotionBanner: Story = {
  render: () => <BannerLifecycleDemo reduced />
}

export const ProgressStates: Story = {
  render: () => (
    <StoryPanel title="确定与不确定">
      <StoryStack gap={16}>
        <ProgressBar label="任务进度" value={42} />
        <ProgressBar label="生成中" />
      </StoryStack>
    </StoryPanel>
  )
}

export const SkeletonStates: Story = {
  render: () => (
    <StoryPanel title="静态结构">
      <StoryStack gap={16}>
        <Skeleton variant="text" />
        <Skeleton variant="block" />
        <Skeleton variant="card" />
      </StoryStack>
    </StoryPanel>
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
    <StoryStack gap={8}>
      <Button
        onClick={() =>
          notify({ tone: 'success', title: '生成完成', message: '已保存到当前版本。', durationMs: 10000 })
        }
      >
        成功通知
      </Button>
      <Button
        variant="secondary"
        onClick={() =>
          notify({ tone: 'info', title: '正在同步', message: '可以继续编辑。', durationMs: 10000 })
        }
      >
        同步通知
      </Button>
      <Button
        variant="danger"
        onClick={() =>
          notify({ tone: 'danger', title: '生成失败', message: '请检查供应商连接。', durationMs: 10000 })
        }
      >
        错误通知
      </Button>
    </StoryStack>
  )
}

export const NotificationQueue: Story = {
  render: () => (
    <NotificationProvider>
      <NotificationDemo />
    </NotificationProvider>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '成功通知' }))
    await userEvent.click(canvas.getByRole('button', { name: '同步通知' }))
    await userEvent.click(canvas.getByRole('button', { name: '错误通知' }))
  }
}
