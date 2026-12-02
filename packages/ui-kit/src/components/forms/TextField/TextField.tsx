import React, { forwardRef } from 'react'
import { Input, type InputProps } from '../Input'

export interface TextFieldProps extends InputProps {}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(props, ref) {
  return <Input ref={ref} {...props} />
})
