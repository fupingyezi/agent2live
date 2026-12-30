/** 阶段通用的多会话 Agent 卡片。 */
export { AgentChat } from './components'
export type { AgentChatProps, AgentChatSteer } from './components'

/** 单条消息的复制、编辑后重发与重试。 */
export { MessageActions } from './components'
export type { MessageActionsProps } from './components'

/** 会话内对话模型选择器。 */
export { AgentModelSelect } from './components'
export type { AgentModelSelectProps } from './components'

/** 会话、草稿与模型的共享控制器。 */
export { useAgentSessions } from './hooks'
export type { AgentModelSelection, AgentSessionsController, AgentSessionScope } from './hooks'

/** 运行状态查询与增量事件流订阅。 */
export { ACTIVE_RUN_REFETCH_MS, agentRunRefetchInterval, useAgentRun } from './hooks'
export type { AgentRunStreamStatus, UseAgentRunResult } from './hooks'

/** 把会话消息投影成可读的对话文本；当前运行的回答交由运行面板承接。 */
export {
  agentMessageAuthorProps,
  agentMessageDisplays,
  dialogueMessageDisplays,
  placeRunCandidates,
  projectAgentMessages,
  showAgentGreeting
} from './messages'
export type {
  AgentMessageDisplay,
  AgentMessageDisplayOptions,
  AgentMessageProjection,
  RunCandidatePlacement
} from './messages'

/** 对话型 Agent 的正文提取：完整输出、流式增量与运行事件归一到可显示的文本。 */
export { agentMessageText, replyTextFromRunEvents, streamingAgentMessageText } from './message-contract'

/** 运行内容与助手消息共用的脱敏规则。 */
export { sanitizeAgentContent } from './content'

/** Studio 与 Pet 共用的 Agent 会话和运行请求入口。 */
export {
  AgentRunEventReader,
  agentChatKeys,
  api as agentChatApi,
  archiveAgentSession,
  connectionDisplayName,
  connectionModels,
  createAgentSession,
  failureText,
  findDefaultVisionSelection,
  getAgentRun,
  getAgentRunHistory,
  getAgentSession,
  listAgentSessions,
  listProviders,
  patchAgentSession,
  queryKeys,
  sessionDraft,
  streamAgentRun,
  withSignal
} from './api'
export type {
  AgentRunDto,
  AgentRunEventCursor,
  AgentRunEventEnvelope,
  AgentRunLiveEvent,
  AgentRunStreamItem,
  AgentRunTerminal,
  AgentSessionViewDto,
  ItemsResponse,
  ProviderConnectionDto,
  StreamAgentRunOptions
} from './api'
