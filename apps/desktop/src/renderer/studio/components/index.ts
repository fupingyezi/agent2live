/** Studio 应用框架：主导航、实时连接状态和子页面容器。 */
export { StudioAppShell } from './StudioAppShell'

/** 页面级顶栏，由当前路由拥有页面标题、状态和操作。 */
export { StudioPageTopbar } from './StudioPageTopbar'
export type { StudioPageTopbarProps } from './StudioPageTopbar'

/** renderer 子树崩溃时的整页恢复边界。 */
export { ErrorBoundary } from './ErrorBoundary'

/** 统一展示 API 和未知错误，并提供重试及设置入口。 */
export { StudioError } from './StudioError'
export type { StudioErrorProps } from './StudioError'

/** 统一裁剪用户可见的错误消息并提供安全兜底。 */
export { failureText } from './error-model'

/** 查询未完成时维持页面结构稳定的加载状态。 */
export { StudioLoading } from './StudioLoading'
export type { StudioLoadingProps } from './StudioLoading'

/** 角色备份列表、创建、刷新与下载操作。 */
export { CharacterBackupPanel } from './CharacterBackupPanel'
export type { CharacterBackupPanelProps } from './CharacterBackupPanel'

/** 应用级导航、主内容与上下文面板框架。 */
export { AppFrame } from './AppFrame'
export type { AppFrameProps } from './AppFrame'

/** 支持折叠和当前项状态的主导航。 */
export { NavigationRail } from './NavigationRail'
export type { NavigationItem, NavigationRailProps } from './NavigationRail'

/** 角色创作工作台的三栏布局。 */
export { WorkbenchLayout } from './WorkbenchLayout'
export type { WorkbenchLayoutProps } from './WorkbenchLayout'
