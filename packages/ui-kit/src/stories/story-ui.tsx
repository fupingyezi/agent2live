import React from 'react'

export interface StoryGridProps {
  children: React.ReactNode
  columns?: number
}

/** Storybook 场景的统一网格容器。 */
export const StoryGrid: React.FC<StoryGridProps> = ({ children, columns = 3 }) => (
  <div
    style={{
      display: 'grid',
      gridTemplateColumns: `repeat(${String(columns)}, minmax(0, 1fr))`,
      gap: '16px',
      alignItems: 'start'
    }}
  >
    {children}
  </div>
)

export interface StoryStackProps {
  children: React.ReactNode
  gap?: number
}

/** Storybook 场景的纵向堆叠容器。 */
export const StoryStack: React.FC<StoryStackProps> = ({ children, gap = 12 }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: `${String(gap)}px` }}>
    {children}
  </div>
)

export interface StoryPanelProps {
  title: string
  children: React.ReactNode
}

/** 给小尺寸组件提供稳定阅读边界。 */
export const StoryPanel: React.FC<StoryPanelProps> = ({ title, children }) => (
  <section
    style={{
      display: 'flex',
      minWidth: 0,
      padding: '16px',
      flexDirection: 'column',
      gap: '12px',
      background: 'var(--a2l-color-surface)',
      border: '1px solid var(--a2l-color-border)',
      borderRadius: 'var(--a2l-radius-lg)'
    }}
  >
    <strong style={{ fontSize: '13px', fontWeight: 500 }}>{title}</strong>
    {children}
  </section>
)
