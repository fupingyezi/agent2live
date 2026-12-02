import React from 'react'
import { Tag } from '../../data-display/Tag'

export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface StatusPillProps {
  label: React.ReactNode
  tone?: StatusTone
  className?: string
}

export const StatusPill: React.FC<StatusPillProps> = ({ label, tone = 'neutral', className }) => {
  return (
    <Tag tone={tone} className={className}>
      {label}
    </Tag>
  )
}
