import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Grid, Resizable, ScrollArea, Stack } from '../index'
import { StoryPanel } from './story-ui'

const meta = {
  title: 'Layout',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const StackSpacing: Story = {
  render: () => (
    <StoryPanel title="8px 间距">
      <Stack gap={2}>
        <div>第一项</div>
        <div>第二项</div>
        <div>第三项</div>
      </Stack>
    </StoryPanel>
  )
}

export const GridColumns: Story = {
  render: () => (
    <StoryPanel title="12 列">
      <Grid>
        {Array.from({ length: 12 }, (_, index) => (
          <div
            key={index}
            style={{
              padding: 12,
              textAlign: 'center',
              background: 'var(--a2l-color-surface-subtle)',
              borderRadius: 'var(--a2l-radius-xs)'
            }}
          >
            {index + 1}
          </div>
        ))}
      </Grid>
    </StoryPanel>
  )
}

export const ScrollAreaStates: Story = {
  render: () => (
    <StoryPanel title="滚动内容">
      <ScrollArea aria-label="滚动内容" style={{ height: 160 }}>
        {Array.from({ length: 20 }, (_, index) => (
          <p key={index}>列表项 {index + 1}</p>
        ))}
      </ScrollArea>
    </StoryPanel>
  )
}

export const ResizableStates: Story = {
  render: () => (
    <StoryPanel title="指针与键盘调整">
      <Resizable defaultSize={220} min={160} max={320}>
        <div style={{ padding: 16, background: 'var(--a2l-color-surface-subtle)' }}>可调整侧栏</div>
      </Resizable>
    </StoryPanel>
  )
}
