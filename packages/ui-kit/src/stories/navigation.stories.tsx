import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import { Breadcrumb, Button, Menu, Pagination, Steps, TabList, Tabs } from '../index'
import { StoryPanel } from './story-ui'

const meta = {
  title: 'Navigation',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const BreadcrumbStates: Story = {
  render: () => (
    <StoryPanel title="折叠中间层级">
      <Breadcrumb
        label="当前位置"
        items={[
          { id: 'characters', label: '角色', href: '#' },
          { id: 'character', label: '凛', href: '#' },
          { id: 'live2d', label: 'Live2D', href: '#' },
          { id: 'current', label: '分层' }
        ]}
      />
    </StoryPanel>
  )
}

export const TabsStates: Story = {
  render: () => (
    <StoryPanel title="方向键切换">
      <Tabs
        label="视图"
        defaultValue="preview"
        items={[
          { id: 'preview', label: '预览', content: <p>预览内容</p> },
          { id: 'layers', label: '图层', content: <p>图层内容</p> }
        ]}
      />
    </StoryPanel>
  )
}

interface TabListDemoProps {}

const TabListDemo: React.FC<TabListDemoProps> = () => {
  const [value, setValue] = React.useState('overview')
  return (
    <StoryPanel title="独立 TabList">
      <TabList
        label="章节"
        value={value}
        onValueChange={setValue}
        items={[
          { id: 'overview', label: '概览' },
          { id: 'details', label: '详情' },
          { id: 'history', label: '历史', disabled: true }
        ]}
      />
      <p>当前：{value}</p>
    </StoryPanel>
  )
}

export const TabListStates: Story = {
  render: () => <TabListDemo />
}

export const MenuLifecycle: Story = {
  render: () => (
    <Menu
      label="更多"
      trigger={<Button>更多操作</Button>}
      groups={[
        {
          id: 'actions',
          items: [
            { id: 'info', label: '项目信息', description: '角色与当前内容', onSelect: () => undefined },
            { id: 'delete', label: '删除', tone: 'danger', onSelect: () => undefined }
          ]
        }
      ]}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '更多操作' }))
    await userEvent.click(canvas.getByRole('menuitem', { name: '项目信息' }))
    await userEvent.click(canvas.getByRole('button', { name: '更多操作' }))
  }
}

export const PaginationStates: Story = {
  render: () => (
    <StoryPanel title="省略号与当前页">
      <Pagination page={4} pageCount={10} label="版本分页" onPageChange={() => undefined} />
    </StoryPanel>
  )
}

export const StepsStates: Story = {
  render: () => (
    <StoryPanel title="只读步骤">
      <Steps
        label="制作步骤"
        items={[
          { id: 'prep', label: '立绘准备', status: 'complete' },
          { id: 'layers', label: '分层', status: 'current' },
          { id: 'rig', label: '绑定与交付', status: 'upcoming' }
        ]}
      />
    </StoryPanel>
  )
}
