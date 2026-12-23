/** 运行事件的语义节点与可读时间线。 */
export { projectRunNodes } from './run-nodes'
export type { RunNode, RunNodeKind } from './run-nodes'

/** 原始 AgentRun chunk 到语义事件的规范化。 */
export { normalizeRunEvents } from './run-events'
export type { RunEvent, RunNotice } from './run-events'

/** 过程节点分组与位置切分。 */
export { groupRunNodes } from './run-timeline'
export type { RunGroup, RunSegment } from './run-timeline'

/** 与具体 UI 组件无关的密度和展示行。 */
export { buildAgentRunView } from './run-view'
export type {
  AgentRunView,
  BuildAgentRunViewInput,
  RunDensity,
  RunViewBody,
  RunViewIcon,
  RunViewRow
} from './run-view'

/** canonical runtime operation 到通用展示行的投影。 */
export { projectCanonicalOperations } from './operation-projector'

/** 运行节点共用的语义阶段和工具类别。 */
export type { RunPhase, ToolCategory } from './run-types'

/** 工具动作、类别和结果摘要。 */
export { TOOL_CATEGORY_LABELS, toolCopy, toolResultSummary } from './tool-copy'
export type { ToolCopy } from './tool-copy'

/** 过程耗时的统一格式。 */
export { formatElapsed } from './format'

/** 运行事件的显式数值进度与流重连提示。 */
export { runProgressOf, runStreamHint } from './run-progress'
