import React, { forwardRef } from 'react'
import { Search } from 'lucide-react'
import { Input, type InputProps } from '../Input'

export interface SearchFieldProps extends Omit<InputProps, 'type' | 'prefix'> {
  clearLabel: string
  shortcut?: string
}

export const SearchField = forwardRef<HTMLInputElement, SearchFieldProps>(function SearchField(
  { clearLabel, shortcut, ...rest },
  ref
) {
  return (
    <Input
      {...rest}
      ref={ref}
      type="search"
      clearable
      clearLabel={clearLabel}
      prefix={<Search size={14} aria-hidden="true" />}
      suffix={shortcut ? <span>{shortcut}</span> : undefined}
    />
  )
})
