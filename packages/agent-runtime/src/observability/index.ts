/** 观测投影的输入类型：事件、调用行、审批行与定义限额。 */
export type { ObservabilityInput, ObservabilityLimits } from './types'

/** 参数与结果的脱敏摘要；完整原文只保留在 durable 事件中。 */
export { digestToolResult, sanitizeAuditValue, sanitizeToolArguments, truncateText } from './sanitize'
export type { ToolResultDigest } from './sanitize'

/** 持久事件到动作日志、回放时间线与预算快照的只读投影。 */
export { projectRun, runAuditSummaryOf } from './project'
export type { CallDetails, DecidedRecord, RunProjection } from './project'

/** 审计报告统计、异常阈值与工具/护栏聚合。 */
export {
  AUDIT_BUDGET_WARNING_RATIO,
  CONSECUTIVE_FAILURE_ALERT,
  REPEATED_TOOL_CALL_ALERT,
  TOOL_BLOCK_RATE_ALERT,
  aggregateSessionReport,
  buildAuditReport,
  countApprovals,
  detectAnomalies,
  summarizeGuardrails,
  summarizeTools
} from './report'

/** 运行监控快照与回放包组装。 */
export { buildRunMonitor, buildRunReplayBundle } from './monitor'
