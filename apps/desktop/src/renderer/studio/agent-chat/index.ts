/** 阶段通用的多会话 Agent 卡片。 */
export { AgentChat } from './AgentChat'
export type { AgentChatProps } from './AgentChat'

/** 单条消息的复制、编辑后重发与重试。 */
export { MessageActions } from './MessageActions'
export type { MessageActionsProps } from './MessageActions'

/** 会话内对话模型选择器。 */
export { AgentModelSelect } from './AgentModelSelect'
export type { AgentModelSelectProps } from './AgentModelSelect'

/** 会话、草稿与模型的共享控制器。 */
export { useAgentSessions } from './useAgentSessions'
export type { AgentModelSelection, AgentSessionsController, AgentSessionScope } from './useAgentSessions'

/** 把会话消息投影成可读的对话文本；当前运行的回答交由运行面板承接。 */
export { agentMessageDisplays, projectAgentMessages } from './messages'
export type { AgentMessageDisplay, AgentMessageDisplayOptions, AgentMessageProjection } from './messages'

/** 各阶段使用的 Agent surface 标识。 */
export { AGENT_SURFACES } from './surfaces'
export type { AgentStage } from './surfaces'

/** 运行内容与助手消息共用的脱敏与截断规则。 */
export { AGENT_CONTENT_LIMIT, sanitizeAgentContent } from './content'
