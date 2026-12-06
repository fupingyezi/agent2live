/** 阶段通用的多会话 Agent 卡片。 */
export { AgentChat } from './AgentChat'
export type { AgentChatProps } from './AgentChat'

/** 会话内对话模型选择器。 */
export { AgentModelSelect } from './AgentModelSelect'
export type { AgentModelSelectProps } from './AgentModelSelect'

/** 会话、草稿与模型的共享控制器。 */
export { useAgentSessions } from './useAgentSessions'
export type { AgentModelSelection, AgentSessionsController, AgentSessionScope } from './useAgentSessions'

/** 把会话消息投影成可读的对话文本。 */
export { agentMessageDisplays } from './messages'
export type { AgentMessageDisplay } from './messages'

/** 各阶段使用的 Agent surface 标识。 */
export { AGENT_SURFACES } from './surfaces'
export type { AgentStage } from './surfaces'
