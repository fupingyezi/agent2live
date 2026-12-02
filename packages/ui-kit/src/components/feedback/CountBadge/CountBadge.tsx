import React from 'react'
import { Badge } from '../../data-display/Badge'

export interface CountBadgeProps {
  value: number
  max?: number
  className?: string
}

export const CountBadge: React.FC<CountBadgeProps> = ({ value, max = 99, className }) => {
  return <Badge value={value} max={max} {...(className === undefined ? {} : { className })} />
}
