/** 管理面页面骨架：白底页头栏与右侧搜索/主动作槽位。 */
export { PageBar } from './PageBar'
export type { PageBarProps } from './PageBar'

/** 管理面整页骨架：页头 + 内容区，统一三页的外壳节奏。 */
export { ManagementPage } from './ManagementPage'
export type { ManagementPageProps } from './ManagementPage'

/** 页头分段切换控件，替代下划线式 TabList。 */
export { SegmentedTabs } from './SegmentedTabs'
export type { SegmentedTabItem, SegmentedTabsProps } from './SegmentedTabs'

/** 管理面资源卡：卡头计数徽标 + 行列表或空态。 */
export { ResourceCard } from './ResourceCard'
export type { ResourceCardProps } from './ResourceCard'

/** 管理面资源行：图标/字母标识、名称、状态签、元信息与行尾动作。 */
export { ResourceRow } from './ResourceRow'
export type { ResourceRowProps } from './ResourceRow'

/** 管理面行内基础控件：状态签、文字键、图标按钮与字母标识。 */
export { StatusChip, TextKey, RowIconButton, Monogram } from './Controls'
export type { ChipTone, StatusChipProps, TextKeyProps, RowIconButtonProps, MonogramProps } from './Controls'
