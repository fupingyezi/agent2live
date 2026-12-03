import React from 'react'

export interface StoryGridProps {
  children: React.ReactNode
  columns?: number
  gap?: number
  maxWidth?: number
  minItemWidth?: number
}

/** Storybook 场景的统一网格容器。 */
export const StoryGrid: React.FC<StoryGridProps> = ({
  children,
  columns = 3,
  gap = 16,
  maxWidth,
  minItemWidth
}) => (
  <div
    style={{
      display: 'grid',
      maxWidth: maxWidth === undefined ? undefined : `${String(maxWidth)}px`,
      marginInline: maxWidth === undefined ? undefined : 'auto',
      gridTemplateColumns:
        minItemWidth === undefined
          ? `repeat(${String(columns)}, minmax(0, 1fr))`
          : `repeat(auto-fit, minmax(min(100%, ${String(minItemWidth)}px), 1fr))`,
      gap: `${String(gap)}px`,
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
  <div style={{ display: 'flex', flexDirection: 'column', gap: `${String(gap)}px` }}>{children}</div>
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
      gap: '10px',
      background: 'var(--a2l-color-surface)',
      border: '1px solid var(--a2l-color-border)',
      borderRadius: 'var(--a2l-radius-lg)'
    }}
  >
    <strong style={{ fontSize: '12px', fontWeight: 500 }}>{title}</strong>
    {children}
  </section>
)

export interface StoryViewportFrameProps {
  width: number
  label: string
  children: React.ReactNode
}

/** Storybook 内固定容器宽度，用于检查窄栏与桌宠溢出。 */
export const StoryViewportFrame: React.FC<StoryViewportFrameProps> = ({ width, label, children }) => (
  <section
    aria-label={label}
    style={{
      width: `${String(width)}px`,
      maxWidth: '100%',
      margin: '0 auto',
      padding: '12px',
      background: 'var(--a2l-color-app-bg)',
      border: '1px solid var(--a2l-color-border)',
      borderRadius: 'var(--a2l-radius-lg)'
    }}
  >
    {children}
  </section>
)
