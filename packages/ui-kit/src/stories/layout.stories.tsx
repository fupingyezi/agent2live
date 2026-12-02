import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Grid, Resizable, ScrollArea, Stack } from '../index'
import { StoryGrid, StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Layout/Overview',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

export const StackAndGrid: Story = {
  render: () => (
    <StoryStack>
      <StoryPanel title="Stack / 8px">
        <Stack gap={2}>
          <div>第一项</div>
          <div>第二项</div>
          <div>第三项</div>
        </Stack>
      </StoryPanel>
      <StoryPanel title="Grid / 12 columns">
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
    </StoryStack>
  )
}

export const ScrollAndResizable: Story = {
  render: () => (
    <StoryGrid columns={2}>
      <StoryPanel title="ScrollArea">
        <ScrollArea aria-label="滚动内容" style={{ height: 160 }}>
          {Array.from({ length: 20 }, (_, index) => (
            <p key={index}>列表项 {index + 1}</p>
          ))}
        </ScrollArea>
      </StoryPanel>
      <StoryPanel title="Resizable">
        <Resizable defaultSize={220} min={160} max={320}>
          <div style={{ padding: 16, background: 'var(--a2l-color-surface-subtle)' }}>可调整侧栏</div>
        </Resizable>
      </StoryPanel>
    </StoryGrid>
  )
}
