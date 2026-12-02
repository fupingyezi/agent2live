import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import { Breadcrumb, Button, Menu, Pagination, Steps, Tabs } from '../index'
import { StoryGrid, StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Navigation/Overview',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const BreadcrumbAndTabs: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <StoryPanel title="Breadcrumb">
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
      <StoryPanel title="Tabs">
        <Tabs
          label="视图"
          defaultValue="preview"
          items={[
            { id: 'preview', label: '预览', content: <p>预览内容</p> },
            { id: 'layers', label: '图层', content: <p>图层内容</p> }
          ]}
        />
      </StoryPanel>
    </StoryGrid>
  )
}

export const MenuExitAndReopen: Story = {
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
    await userEvent.click(within(canvasElement).getByRole('button', { name: '更多操作' }))
  }
}

export const PaginationAndSteps: Story = {
  render: () => (
    <StoryStack gap={24}>
      <StoryPanel title="Pagination">
        <Pagination page={4} pageCount={10} label="版本分页" onPageChange={() => undefined} />
      </StoryPanel>
      <StoryPanel title="Steps">
        <Steps
          label="制作步骤"
          items={[
            { id: 'prep', label: '立绘准备', status: 'complete' },
            { id: 'layers', label: '分层', status: 'current' },
            { id: 'rig', label: '绑定与交付', status: 'upcoming' }
          ]}
        />
      </StoryPanel>
    </StoryStack>
  )
}
