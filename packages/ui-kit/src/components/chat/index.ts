/** 固定头部和输入区的对话面板。 */
export { ChatPanel } from './ChatPanel'
export type { ChatPanelProps } from './ChatPanel'

/** 将当前待处理交互固定在对话输入区上方。 */
export { ChatInteractionDock } from './ChatPanel'
export type { ChatInteractionDockProps } from './ChatPanel'

/** 对话中统一使用的 AI 星星标识。 */
export { ChatAssistantMark } from './ChatAssistantMark'
export type { ChatAssistantMarkProps } from './ChatAssistantMark'

/** 用户或助手的单条对话消息。 */
export { ChatMessage } from './ChatMessage'
export type { ChatMessageProps } from './ChatMessage'

/** 消息下方的紧凑操作工具条。 */
export { ChatMessageActions } from './ChatMessageActions'
export type { ChatMessageAction, ChatMessageActionsProps } from './ChatMessageActions'

/** 文件和图片的对话附件纸片。 */
export { ChatAttachment } from './ChatAttachment'
export type { ChatAttachmentProps } from './ChatAttachment'

/** 含附件、引用、模型和提交动作的对话输入区。 */
export { ChatComposer } from './ChatComposer'
export type { ChatComposerProps, ChatComposerStop, ChatModelSelectSlot } from './ChatComposer'

/** 按时间分组的对话历史与行内管理动作。 */
export { ChatHistory } from './ChatHistory'
export type { ChatHistoryGroup, ChatHistoryItem, ChatHistoryProps } from './ChatHistory'

/** 运行步骤的标题、耗时和折叠入口。 */
export { ChatRunHeader } from './ChatRunHeader'
export type { ChatRunHeaderProps } from './ChatRunHeader'

/** 一次运行从执行到收起的完整轨迹：一行标题、可折叠过程组与明细。 */
export { ChatRunTrace } from './ChatRunTrace'
export type {
  ChatRunTraceBody,
  ChatRunTraceIcon,
  ChatRunTraceProps,
  ChatRunTraceStatus,
  ChatRunTraceStep
} from './ChatRunTrace'

/** 权限、澄清等需要用户回应的提示卡。 */
export { ChatNoticeCard } from './ChatNoticeCard'
export type { ChatNoticeCardProps } from './ChatNoticeCard'

/** 带标题、摘要和操作区的结果卡。 */
export { ChatResultCard } from './ChatResultCard'
export type { ChatResultCardProps } from './ChatResultCard'
