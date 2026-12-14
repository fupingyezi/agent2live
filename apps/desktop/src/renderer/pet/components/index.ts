/** 任务状态面板，展示任务投影并提供头顶任务条和完成提醒开关。 */
export { AgentStatusPanel } from './AgentStatusPanel'

export type { AgentStatusPanelProps } from './AgentStatusPanel'

/** 完整对话面板，复用共享的 AgentChat 展示历史并继续对话。 */
export { ConversationPanel } from './ConversationPanel'

export type { ConversationPanelProps } from './ConversationPanel'

/** 模型加载失败时的重试与打开设置入口。 */
export { ModelErrorCard } from './ModelErrorCard'

export type { ModelErrorCardProps } from './ModelErrorCard'

/** 桌宠画布、悬浮快捷入口与运行时组合视图。 */
export { PetCanvas, PetHoverMenu, PetRuntimeView } from './Pet'

export type { PetCanvasProps, PetHoverMenuProps, PetHoverPanel, PetRuntimeViewProps } from './Pet'

/** 桌宠快捷聊天输入框。 */
export { QuickChatInput } from './QuickChatInput'

export type { QuickChatInputProps } from './QuickChatInput'

/** 桌宠流式回复气泡，内容溢出时进入完整对话。 */
export { SpeechBubble } from './SpeechBubble'

export type { SpeechBubbleProps } from './SpeechBubble'

/** 批量任务完成提醒气泡。 */
export { TaskCompleteBubble } from './TaskCompleteBubble'

export type { TaskCompleteBubbleProps } from './TaskCompleteBubble'

/** 思考状态动画。 */
export { ThinkingIcon } from './ThinkingIcon'

export type { ThinkingIconProps } from './ThinkingIcon'

/** 桌宠头顶任务状态条。 */
export { WorkingStatusBar } from './WorkingStatusBar'

export type { WorkingStatusBarProps } from './WorkingStatusBar'
