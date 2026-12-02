import React from 'react'
import { Card } from '../../data-display/Card'

export interface SurfaceCardProps {
  title?: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  asChild?: boolean
  className?: string
  children?: React.ReactNode
}

export const SurfaceCard: React.FC<SurfaceCardProps> = ({
  title,
  description,
  actions,
  asChild = false,
  className,
  children
}) => {
  return (
    <Card
      title={title}
      description={description}
      actions={actions}
      asChild={asChild}
      className={className}
    >
      {children}
    </Card>
  )
}
