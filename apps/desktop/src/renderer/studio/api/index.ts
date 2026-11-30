/** Studio 本地服务请求、错误归一化和幂等键工具。 */
export { ApiClient, ApiError, formatIfMatch, newIdempotencyKey } from './client'
export type { ApiRequestOptions, FetchLike } from './client'

/** TanStack Query 缓存的统一 key 工厂与 SSE 事件失效规则。 */
export { queryKeys } from './keys'
export { invalidateForEvent } from './invalidation'

/** Studio 业务端点、文件上传、版本与生成任务操作。 */
export * from './queries'

/** 本地服务 SSE 协议解析、连接状态和断线重连流。 */
export * from './sse'

/** 统一 AgentRun 查询、durable/live SSE 帧与断线续读。 */
export {
  AgentRunEventReader,
  streamAgentRun
} from './agent-run-events'
export type {
  AgentRunEventEnvelope,
  AgentRunLiveEvent,
  AgentRunStreamItem,
  AgentRunTerminal,
  StreamAgentRunOptions
} from './agent-run-events'

/** 本地服务 DTO 在 renderer 时间与视图层中的类型。 */
export type * from './types'
