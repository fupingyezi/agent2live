import React from 'react'
import { cx } from '../../internal/polymorphic'
import styles from './WorkbenchLayout.module.scss'

export interface WorkbenchLayoutProps {
  topbar?: React.ReactNode
  context?: React.ReactNode
  inspector?: React.ReactNode
  actionBar?: React.ReactNode
  contextCollapsed?: boolean
  inspectorCollapsed?: boolean
  /** 面板贴边使用整块底色；卡片模式让侧栏与操作条透出页面背景，内容按卡片浮层排布。 */
  layout?: 'panels' | 'cards'
  contextLabel?: string
  inspectorLabel?: string
  contextSize?: number | string
  inspectorSize?: number | string
  children: React.ReactNode
  className?: string
}

/** 数字按像素写入变量，字符串原样保留，让页面用 var() 绑定响应式宽度。 */
function cssSize(value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined
  return typeof value === 'number' ? `${String(value)}px` : value
}

function sizeStyle(
  contextSize: number | string | undefined,
  inspectorSize: number | string | undefined
): React.CSSProperties {
  const style: Record<string, string> = {}
  const context = cssSize(contextSize)
  const inspector = cssSize(inspectorSize)
  if (context !== undefined) style['--a2l-workbench-context-size'] = context
  if (inspector !== undefined) style['--a2l-workbench-inspector-size'] = inspector
  return style as React.CSSProperties
}

export const WorkbenchLayout: React.FC<WorkbenchLayoutProps> = ({
  topbar,
  context,
  inspector,
  actionBar,
  contextCollapsed = false,
  inspectorCollapsed = false,
  layout = 'panels',
  contextLabel = '页面上下文',
  inspectorLabel = 'Inspector',
  contextSize,
  inspectorSize,
  children,
  className
}) => {
  return (
    <div
      className={cx(styles.workbench, className)}
      style={sizeStyle(contextSize, inspectorSize)}
      data-testid="workbench-layout"
      data-layout={layout}
      data-context={contextCollapsed ? 'collapsed' : 'open'}
      data-inspector={inspectorCollapsed ? 'collapsed' : 'open'}
    >
      {topbar ? <header className={styles.workbenchTopbar}>{topbar}</header> : null}
      <div className={styles.workbenchBody}>
        {context && !contextCollapsed ? (
          <aside className={styles.workbenchContext} aria-label={contextLabel}>
            {context}
          </aside>
        ) : null}
        <main className={styles.workbenchCanvas}>{children}</main>
        {inspector && !inspectorCollapsed ? (
          <aside className={styles.workbenchInspector} aria-label={inspectorLabel}>
            {inspector}
          </aside>
        ) : null}
      </div>
      {actionBar ? (
        <div className={styles.workbenchActions} data-testid="workbench-actions">
          {actionBar}
        </div>
      ) : null}
    </div>
  )
}
