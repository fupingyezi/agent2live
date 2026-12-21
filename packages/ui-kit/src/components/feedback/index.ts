export type { EmptyProps } from '../../types'

/** 显示非负数量的紧凑徽标。 */
export { CountBadge } from './CountBadge'

/** 列表或页面无内容时的说明与操作区域。 */
export { EmptyState } from './EmptyState'

/** 可重试错误的统一状态展示。 */
export { ErrorState } from './ErrorState'

/** 页面或表单内的内联提示条。 */
export { InlineNotice } from './InlineNotice'

/** 页面内容上方的结论与去处提示。 */
export { Banner } from './Banner'
export type { BannerProps, BannerTone } from './Banner'

/** 管理顶部全局通知队列、关闭与无障碍播报。 */
export { NotificationProvider, useNotification } from './Notification'
export type {
  NotificationAction,
  NotificationContextValue,
  NotificationInput,
  NotificationProviderProps,
  NotificationTone
} from './Notification'

/** 显示确定或不确定进度的横向进度条。 */
export { ProgressBar } from './ProgressBar'

/** 等待状态的无障碍旋转指示器。 */
export { Spinner } from './Spinner'

/** 14、18、24 三档加载指示。 */
export { Loading } from './Loading'
export type { LoadingProps } from './Loading'

/** 不使用动画色块的静态结构骨架。 */
export { Skeleton } from './Skeleton'
export type { SkeletonProps } from './Skeleton'

/** 用文字和色调表达状态的胶囊标签。 */
export { StatusPill } from './StatusPill'
export type { StatusTone } from './StatusPill'

/** 用于分组内容的通用卡片表面。 */
export { SurfaceCard } from './SurfaceCard'
