import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { userEvent, within } from 'storybook/test'
import { Button, ConfirmModal, Drawer, Modal, Popover, Tooltip } from '../index'
import { StoryStack } from './story-ui'

const meta = {
  title: 'Overlays',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

interface ModalLifecycleDemoProps {}

const ModalLifecycleDemo: React.FC<ModalLifecycleDemoProps> = () => {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)}>打开弹窗</Button>
      <Modal
        open={open}
        onOpenChange={setOpen}
        title="本地设置"
        description="退出动画完成后才会移除。"
        footer={<Button onClick={() => setOpen(false)}>关闭</Button>}
      >
        弹窗内容
      </Modal>
    </>
  )
}

export const ModalLifecycle: Story = {
  render: () => <ModalLifecycleDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '打开弹窗' }))
    await userEvent.click(canvas.getByRole('button', { name: '关闭' }))
    await userEvent.click(canvas.getByRole('button', { name: '打开弹窗' }))
  }
}

export const ReducedMotionModal: Story = {
  render: () => <ModalLifecycleDemo />
}

interface ConfirmModalStatesDemoProps {}

const ConfirmModalStatesDemo: React.FC<ConfirmModalStatesDemoProps> = () => {
  const [mode, setMode] = React.useState<'confirm' | 'destructive' | 'busy' | null>(null)
  return (
    <>
      <StoryStack gap={8}>
        <Button onClick={() => setMode('confirm')}>普通确认</Button>
        <Button variant="danger" onClick={() => setMode('destructive')}>
          危险确认
        </Button>
        <Button variant="secondary" onClick={() => setMode('busy')}>
          处理中
        </Button>
      </StoryStack>
      <ConfirmModal
        open={mode !== null}
        title="删除项目"
        busy={mode === 'busy'}
        destructive={mode === 'destructive'}
        confirmLabel="删除"
        onConfirm={() => setMode(null)}
        onCancel={() => setMode(null)}
      >
        此操作不可撤销。
      </ConfirmModal>
    </>
  )
}

export const ConfirmModalStates: Story = {
  render: () => <ConfirmModalStatesDemo />
}

interface DrawerLifecycleDemoProps {}

const DrawerLifecycleDemo: React.FC<DrawerLifecycleDemoProps> = () => {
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

export const DrawerLifecycle: Story = {
  render: () => <DrawerLifecycleDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '打开抽屉' }))
    await userEvent.click(canvas.getByRole('button', { name: '关闭' }))
    await userEvent.click(canvas.getByRole('button', { name: '打开抽屉' }))
  }
}

export const ReducedMotionDrawer: Story = {
  render: () => <DrawerLifecycleDemo />
}

interface PopoverLifecycleDemoProps {}

const PopoverLifecycleDemo: React.FC<PopoverLifecycleDemoProps> = () => {
  const [open, setOpen] = React.useState(false)
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={<Button>更多操作</Button>}
      label="更多操作"
      placement="bottom-end"
    >
      <StoryStack gap={8}>
        <Button variant="quiet" onClick={() => setOpen(false)}>
          项目信息
        </Button>
        <Button variant="quiet" onClick={() => setOpen(false)}>
          版本历史
        </Button>
      </StoryStack>
    </Popover>
  )
}

export const PopoverLifecycle: Story = {
  render: () => <PopoverLifecycleDemo />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '更多操作' }))
    await userEvent.click(canvas.getByRole('button', { name: '项目信息' }))
    await userEvent.click(canvas.getByRole('button', { name: '更多操作' }))
  }
}

export const ReducedMotionPopover: Story = {
  render: () => <PopoverLifecycleDemo />
}

export const TooltipStates: Story = {
  render: () => (
    <StoryStack>
      <Tooltip label="Shift + 点击图层">
        <Button variant="secondary">单行提示</Button>
      </Tooltip>
      <Tooltip label="较长的操作说明会限制最大宽度">
        <Button variant="secondary">较长提示</Button>
      </Tooltip>
    </StoryStack>
  )
}
