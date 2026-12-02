import React from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Divider, Icon, Surface } from '../index'
import { Search, Settings, TriangleAlert } from 'lucide-react'
import { StoryGrid, StoryPanel, StoryStack } from './story-ui'

const meta = {
  title: 'Foundations',
  parameters: { layout: 'fullscreen' }
} satisfies Meta

export default meta

type Story = StoryObj<typeof meta>

const SWATCHES = [
  ['墨', 'var(--a2l-color-text)'],
  ['正文', 'var(--a2l-color-text-secondary)'],
  ['次要', 'var(--a2l-color-text-muted)'],
  ['主色', 'var(--a2l-color-accent)'],
  ['浅绿', 'var(--a2l-color-accent-soft)'],
  ['页底', 'var(--a2l-color-app-bg)'],
  ['灰面', 'var(--a2l-color-surface-subtle)'],
  ['工区', 'var(--a2l-color-work-area)']
] as const

export const Colors: Story = {
  render: () => (
    <StoryGrid columns={4}>
      {SWATCHES.map(([label, color]) => (
        <StoryPanel key={label} title={label}>
          <span
            style={{
              display: 'block',
              height: 56,
              background: color,
              border: '1px solid var(--a2l-color-border)'
            }}
          />
        </StoryPanel>
      ))}
    </StoryGrid>
  )
}

export const Typography: Story = {
  render: () => (
    <StoryStack gap={16}>
      {[
        ['板名', 'var(--a2l-text-display-size)'],
        ['分区', 'var(--a2l-text-title-size)'],
        ['卡头', 'var(--a2l-text-title-sm-size)'],
        ['正文', 'var(--a2l-text-body-size)'],
        ['控件', 'var(--a2l-text-label-size)'],
        ['辅助', 'var(--a2l-text-meta-size)'],
        ['元信息', 'var(--a2l-text-caption-size)'],
        ['微标', 'var(--a2l-text-micro-size)']
      ].map(([label, size]) => (
        <div key={label} style={{ fontSize: size }}>
          <span style={{ color: 'var(--a2l-color-text-muted)', fontSize: 10 }}>{label}</span> 角色与工作台
        </div>
      ))}
    </StoryStack>
  )
}

export const IconSizes: Story = {
  render: () => (
    <StoryPanel title="Icon 14 / 16 / 18 / 22 / 26">
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <Icon size={14} tone="accent">
          <Search />
        </Icon>
        <Icon size={16} tone="secondary">
          <Settings />
        </Icon>
        <Icon size={18} tone="warning">
          <TriangleAlert />
        </Icon>
        <Icon size={22}>
          <Settings />
        </Icon>
        <Icon size={26} tone="accent">
          <Search />
        </Icon>
      </div>
    </StoryPanel>
  )
}

export const DividerStates: Story = {
  render: () => (
    <StoryStack>
      <Divider />
      <div style={{ display: 'flex', height: 24, alignItems: 'stretch', gap: 12 }}>
        <span>前项</span>
        <Divider orientation="vertical" />
        <span>后项</span>
      </div>
    </StoryStack>
  )
}

export const SurfaceLevels: Story = {
  render: () => (
    <StoryGrid columns={5}>
      {(['page', 'white', 'muted', 'work-area', 'floating'] as const).map((tone) => (
        <Surface key={tone} tone={tone}>
          <div style={{ padding: 24, minHeight: 88, border: '1px solid var(--a2l-color-border)' }}>
            {tone}
          </div>
        </Surface>
      ))}
    </StoryGrid>
  )
}
