import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import { Button, Dialog, Drawer, Popover, Tooltip } from '../index'
import { StoryStack } from './story-ui'

const meta = {
  title: 'Overlays/Overview',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const DialogLifecycle: Story = {
  render: () => {
    const [open, setOpen] = React.useState(false)
    return (
      <>
        <Button onClick={() => setOpen(true)}>打开弹窗</Button>
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title="本地设置"
          description="退出动画完成后才会移除。"
          footer={<Button onClick={() => setOpen(false)}>关闭</Button>}
        >
          弹窗内容
        </Dialog>
      </>
    )
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: '打开弹窗' }))
  }
}

export const DrawerLifecycle: Story = {
  render: () => {
    const [open, setOpen] = React.useState(false)
    return (
      <>
        <Button onClick={() => setOpen(true)}>打开抽屉</Button>
        <Drawer
          open={open}
          onOpenChange={setOpen}
          title="版本历史"
          footer={<Button onClick={() => setOpen(false)}>关闭</Button>}
        >
          抽屉内容
        </Drawer>
      </>
    )
  }
}

export const PopoverAndTooltip: Story = {
  render: () => (
    <StoryStack>
      <Popover
        trigger={<Button>更多操作</Button>}
        label="更多操作"
        placement="bottom-end"
      >
        <StoryStack gap={8}>
          <Button variant="quiet">项目信息</Button>
          <Button variant="quiet">版本历史</Button>
        </StoryStack>
      </Popover>
      <Tooltip label="Shift + 点击图层">
        <Button variant="secondary">悬停查看提示</Button>
      </Tooltip>
    </StoryStack>
  )
}
