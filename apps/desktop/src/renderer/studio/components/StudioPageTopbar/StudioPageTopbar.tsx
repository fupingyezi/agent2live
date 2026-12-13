import React from 'react'

export interface StudioPageTopbarProps {
  title: string
  leading?: React.ReactNode
  status?: React.ReactNode
  actions?: React.ReactNode
  tone?: 'overview' | 'completion' | 'editor'
  className?: string
}

/** 页面级顶栏，由当前路由拥有并组合前导操作、页面标题、状态和操作。 */
export const StudioPageTopbar: React.FC<StudioPageTopbarProps> = ({
  title,
  leading,
  status,
  actions,
  tone = 'overview',
  className
}) => {
  return (
    <header
      className={['studio-page-topbar', className].filter(Boolean).join(' ')}
      data-testid="studio-page-topbar"
      data-tone={tone}
    >
      {leading}
      <span className="studio-page-title" data-testid="studio-page-title">
        {title}
      </span>
      {status || actions ? (
        <div className="studio-page-topbar-actions">
          {status}
          {actions}
        </div>
      ) : null}
    </header>
  )
}
