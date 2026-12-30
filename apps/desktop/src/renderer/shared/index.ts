/** Studio 与 Pet 共用的 Live2D 挂载和 URL 解析能力。 */
export { modelUrlFromSearch, mountModel } from './live2d-stage'
export type { EmptyProps, StageResult } from './model-types'

/** Studio 与 Pet 共用的本地服务 HTTP 请求和错误归一化能力。 */
export { ApiClient, ApiError, formatIfMatch, newIdempotencyKey } from './http/client'
export type { ApiRequestOptions, FetchLike } from './http/client'

/** Studio 与 Pet 共用的本地事件流解析、重连和游标续传。 */
export {
  SSE_BACKOFF_MS,
  SseParser,
  ServerEventStream,
  buildSseRequest,
  parseServerEvent
} from './server-events'
export type { ServerEvent, ServerEventStreamOptions, SseFrame, SseStatus } from './server-events'

/** Studio 与 Pet 共用的多会话 Agent 卡片、会话控制器与运行订阅。 */
export {
  ACTIVE_RUN_REFETCH_MS,
  AgentChat,
  AgentModelSelect,
  AgentRunEventReader,
  MessageActions,
  agentChatApi,
  agentChatKeys,
  agentMessageAuthorProps,
  agentMessageDisplays,
  agentMessageText,
  agentRunRefetchInterval,
  archiveAgentSession,
  connectionDisplayName,
  connectionModels,
  createAgentSession,
  dialogueMessageDisplays,
  failureText,
  findDefaultVisionSelection,
  getAgentRun,
  getAgentRunHistory,
  getAgentSession,
  listAgentSessions,
  listProviders,
  patchAgentSession,
  projectAgentMessages,
  showAgentGreeting,
  queryKeys as agentChatQueryKeys,
  replyTextFromRunEvents,
  sanitizeAgentContent,
  sessionDraft,
  streamingAgentMessageText,
  placeRunCandidates,
  streamAgentRun,
  useAgentRun,
  useAgentSessions,
  withSignal
} from './agent-chat'
export type {
  AgentChatProps,
  AgentChatSteer,
  AgentMessageDisplay,
  AgentMessageDisplayOptions,
  AgentMessageProjection,
  AgentModelSelectProps,
  AgentModelSelection,
  AgentRunDto,
  AgentRunEventCursor,
  AgentRunEventEnvelope,
  AgentRunLiveEvent,
  AgentRunStreamItem,
  AgentRunStreamStatus,
  AgentRunTerminal,
  AgentSessionScope,
  AgentSessionViewDto,
  AgentSessionsController,
  ItemsResponse,
  MessageActionsProps,
  ProviderConnectionDto as AgentProviderConnectionDto,
  RunCandidatePlacement,
  StreamAgentRunOptions,
  UseAgentRunResult
} from './agent-chat'

/** 供应商目录、预设分类与默认模型的共享读取入口。 */
export { findDefaultTextSelection, preferredModel, presetIdForConnection } from './provider-catalog'
export type { ProviderCatalogConnection, ProviderSelection } from './provider-catalog'

/** 页面内 Live2D 探测面板，用于开发态展示模型加载结果。 */
export { ProbePanel } from './probe-panel'
export type { ProbePanelProps } from './probe-panel'

/** 个人待办、项目进度与到期提醒。 */
export { PetTasks, ProjectTasks, ReminderDelivery } from './UserTasks'

/** 当前运行的工具授权预览。 */
export { ToolReview } from './ToolReview'
