import React from 'react'
import { Banner, type BannerProps } from '../Banner'

export interface InlineNoticeProps extends Omit<BannerProps, 'action'> {}

export const InlineNotice: React.FC<InlineNoticeProps> = (props) => {
  return <Banner {...props} />
}
